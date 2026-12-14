import fs from 'node:fs';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNull, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import {
  CLOUD_FOLDER,
  CLOUD_TARGETS,
  type BackupCloudCopy,
  type CloudOnlyBackup,
  type CloudProblem,
  type CloudQuestion,
  type CloudSettings,
  type CloudSpace,
  type CloudStatus,
  type CloudTarget,
  type CloudTargetStatus,
} from '@mornihosting/shared';
import type { AlertService } from '../alerts/service.js';
import type { Actor } from '../audit/service.js';
import type { BackupService } from '../backups/service.js';
import type { AppContext } from '../context.js';
import { backups, cloudUploads, servers as serverTable } from '../db/schema.js';
import { conflict, notFound } from '../lib/errors.js';
import { MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE, MS_PER_SECOND, PERCENT, nowIso } from '../lib/units.js';
import { createCloudLogin, type LoginDone } from './login.js';
import { createRclone, rcloneError, type Rclone, type RcloneStats } from './rclone.js';
import { createCloudStore } from './store.js';

/**
 * Cloud backups: every finished backup of a server (not the safety copy before a restore) is copied to each
 * connected cloud, one upload at a time so the home line stays free for the players. A failed upload is tried again
 * later (1 min … 6 h); after the last try – or at once when the cloud wants a new sign-in or is full – the admins
 * are told by Discord/mail what to do. In the cloud the newest `keep` backups per server stay; deleting a backup
 * here leaves its cloud copy, which can be fetched back.
 */

type UploadRow = typeof cloudUploads.$inferSelect;

export interface CloudService {
  readonly status: () => CloudStatus;
  readonly updateSettings: (settings: CloudSettings, actor: Actor) => CloudStatus;
  readonly setEnabled: (target: CloudTarget, enabled: boolean, actor: Actor) => CloudStatus;
  readonly disconnect: (target: CloudTarget, actor: Actor) => void;
  readonly onedriveStart: () => Promise<string>;
  readonly onedriveFinish: (pasted: string, actor: Actor) => Promise<CloudStatus>;
  readonly icloudStart: (
    appleId: string,
    password: string | undefined,
    actor: Actor,
  ) => Promise<CloudQuestion | null>;
  readonly icloudAnswer: (answer: string, actor: Actor) => Promise<CloudQuestion | null>;
  /** Cloud copies of this server's backups, by backup id. */
  readonly copies: (serverId: string) => ReadonlyMap<number, readonly BackupCloudCopy[]>;
  /** Backups only left in the cloud. */
  readonly cloudOnly: (serverId: string) => CloudOnlyBackup[];
  readonly serverOf: (uploadId: number) => string;
  readonly retry: (uploadId: number) => void;
  /** Copies a cloud-only backup back here (in the background). */
  readonly fetchBack: (serverId: string, uploadId: number, actor: Actor) => void;
  readonly start: () => void;
  readonly stop: () => void;
  /** Reminds of the iCloud sign-in running out (also used by tests). */
  readonly watch: () => void;
  /** Runs the next upload now (also used by tests); resolves when the queue is empty. */
  readonly drain: () => Promise<void>;
}

/** After the 1st, 2nd … failed try, wait this long. */
const RETRY_MINUTES = [1, 5, 30, 120, 360] as const;
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const UPLOAD_TIMEOUT_HOURS = 12;
const DELETE_TIMEOUT_MINUTES = 2;
const SPACE_TIMEOUT_MINUTES = 1;
const SPACE_MAX_AGE_MINUTES = 10;
const PUMP_EVERY_SECONDS = 60;
const WATCH_EVERY_HOURS = 1;
/** Days before the end of the iCloud sign-in with a reminder (0 = the day itself). */
const REMIND_DAYS = [0, 1, 3, 7] as const;
const STATS_EVERY_SECONDS = '2s';
const RCLONE_RETRIES = '3';
const RCLONE_LOW_LEVEL_RETRIES = '10';
const KBIT_PER_MBIT = 1000;
const BITS_PER_BYTE = 8;
const FOLDER_MAX_CHARS = 60;
const ID_SUFFIX_CHARS = 6;
/** Characters OneDrive and iCloud do not allow in names. */
const FORBIDDEN_CHARS = '"*:<>?/\\|';
const FIRST_PRINTABLE = ' ';
const NAMES: Readonly<Record<CloudTarget, string>> = { onedrive: 'OneDrive', icloud: 'iCloud' };
const ALERT_KEY = 'cloud';
const ZIP = '.zip';

/** Words in rclone's complaint → what it means for the admin. */
const PROBLEM_WORDS: readonly (readonly [CloudProblem, readonly string[]])[] = [
  [
    'login_expired',
    [
      'invalid_grant',
      'unauthenticated',
      'unauthorized',
      'trust token',
      'reauth',
      'token expired',
      'aadsts',
      "couldn't fetch token",
      'invalidauthenticationtoken',
    ],
  ],
  ['quota', ['quota', 'insufficient storage', 'not enough space', 'out of space', 'storage full']],
  [
    'unreachable',
    [
      'no such host',
      'dial tcp',
      'i/o timeout',
      'connection refused',
      'connection reset',
      'network is unreachable',
      'tls handshake timeout',
      'context deadline exceeded',
    ],
  ],
];
const NOT_THERE = ['not found', "doesn't exist", 'does not exist'];

export function problemOf(detail: string): CloudProblem {
  const lower = detail.toLowerCase();
  return (
    PROBLEM_WORDS.find(([, words]) => words.some((word) => lower.includes(word)))?.[0] ?? 'upload_failed'
  );
}

/** A server's name as a folder name in the cloud: "Lobby" stays, "a/b: c" becomes "a-b- c". */
export function folderName(name: string, fallback: string): string {
  const safe = [...name]
    .map((char) => (FORBIDDEN_CHARS.includes(char) || char < FIRST_PRINTABLE ? '-' : char))
    .join('')
    .trim()
    .slice(0, FOLDER_MAX_CHARS);
  const trimmed = safe.endsWith('.') ? safe.slice(0, -1).trim() : safe;
  return trimmed || fallback;
}

const spaceSchema = z.object({
  total: z.number().optional(),
  used: z.number().optional(),
  free: z.number().optional(),
});

const ALERT_TEXTS = {
  login_expired: (target: CloudTarget) => ({
    title: `${NAMES[target]}: Anmeldung abgelaufen`,
    what:
      target === 'icloud'
        ? 'Backups kommen gerade nicht in iCloud an: Apple will eine neue Anmeldung (alle 30 Tage nötig).'
        : 'Backups kommen gerade nicht in OneDrive an: Microsoft nimmt die Anmeldung des Panels nicht mehr an.',
    action: `Im Panel unter Admin → Cloud-Backups bei ${NAMES[target]} neu anmelden. Danach werden die wartenden Backups von selbst hochgeladen.`,
  }),
  quota: (target: CloudTarget) => ({
    title: `${NAMES[target]} ist voll`,
    what: `Backups passen nicht mehr in ${NAMES[target]}.`,
    action: `In ${NAMES[target]} Platz schaffen oder im Panel unter Admin → Cloud-Backups weniger Backups pro Server behalten. Das Panel versucht es von selbst wieder.`,
  }),
} as const;

export function createCloudService(
  ctx: AppContext,
  backupService: BackupService,
  alerts: AlertService | null,
  rcloneOverride?: Rclone,
): CloudService {
  const { db } = ctx;
  const cacheDir = path.join(ctx.config.dataDir, 'cloud', 'cache');
  const rclone = rcloneOverride ?? createRclone(ctx.config.rcloneBin, cacheDir);
  const store = createCloudStore(ctx);
  const progress = new Map<number, number>();
  const fetching = new Set<number>();
  const fetchErrors = new Map<number, string>();
  const spaces = new Map<CloudTarget, { space: CloudSpace; at: number }>();
  const timers: NodeJS.Timeout[] = [];
  const state = {
    running: null as { target: CloudTarget; uploadId: number; controller: AbortController } | null,
    idle: Promise.resolve(),
  };

  const changed = (serverId: string | null): void => ctx.events.emit('cloud.changed', { serverId });
  const connected = (target: CloudTarget): boolean =>
    store.target(target) !== null && store.remote(target) !== null;
  const active = (): CloudTarget[] => CLOUD_TARGETS.filter((t) => connected(t) && store.target(t)?.enabled);

  /** Runs rclone on a connected cloud and keeps what rclone made of the remote (refreshed token, cookies). */
  const runOn = async (
    target: CloudTarget,
    args: readonly string[],
    options: { onStats?: (stats: RcloneStats) => void; signal?: AbortSignal; timeoutMs: number },
  ) => {
    const remote = store.remote(target);
    if (!remote) throw conflict('cloud_not_connected');
    const run = await rclone.run(args, { ...options, remote: { name: target, config: remote } });
    if (run.remote && run.remote.type === remote.type && store.target(target))
      store.keepRemote(target, run.remote);
    return run;
  };

  const refreshSpace = async (target: CloudTarget): Promise<void> => {
    spaces.set(target, { space: spaces.get(target)?.space ?? emptySpace, at: Date.now() });
    const run = await runOn(target, ['about', `${target}:`, '--json'], {
      timeoutMs: SPACE_TIMEOUT_MINUTES * MS_PER_MINUTE,
    });
    if (run.code !== 0) return;
    const parsed = spaceSchema.safeParse(JSON.parse(run.stdout || '{}'));
    if (!parsed.success) return;
    const { total, used, free } = parsed.data;
    spaces.set(target, {
      space: { totalBytes: total ?? null, usedBytes: used ?? null, freeBytes: free ?? null },
      at: Date.now(),
    });
    changed(null);
  };
  const emptySpace: CloudSpace = { totalBytes: null, usedBytes: null, freeBytes: null };
  const quietly = async (job: () => Promise<void>): Promise<void> => {
    try {
      await job();
    } catch (err) {
      ctx.log.warn({ err }, 'cloud: background step failed');
    }
  };

  const rowsOf = (target: CloudTarget, statuses: readonly UploadRow['status'][]): UploadRow[] =>
    db
      .select()
      .from(cloudUploads)
      .where(and(eq(cloudUploads.target, target), inArray(cloudUploads.status, [...statuses])))
      .all();

  const targetStatus = (target: CloudTarget): CloudTargetStatus => {
    const stored = store.target(target);
    const space = spaces.get(target);
    if (stored && (!space || Date.now() - space.at > SPACE_MAX_AGE_MINUTES * MS_PER_MINUTE))
      void quietly(() => refreshSpace(target));
    const done = rowsOf(target, ['done']);
    return {
      target,
      connected: stored !== null,
      enabled: stored?.enabled ?? false,
      account: stored?.account ?? null,
      connectedAt: stored?.connectedAt ?? null,
      expiresAt: stored?.expiresAt ?? null,
      lastUploadAt: stored?.lastUploadAt ?? null,
      problem: stored?.problem ?? null,
      problemDetail: stored?.problemDetail ?? null,
      space: stored ? (space?.space ?? null) : null,
      waiting: rowsOf(target, ['queued', 'uploading']).length,
      stored: done.length,
      storedBytes: done.reduce((sum, row) => sum + row.sizeBytes, 0),
      pendingLogin: login.pending(target),
    };
  };

  const status = (): CloudStatus => ({
    available: rclone.available(),
    folder: CLOUD_FOLDER,
    keep: store.keep(),
    bwlimitMbit: store.bwlimitMbit(),
    targets: CLOUD_TARGETS.map(targetStatus),
  });

  /** "MorniHosting/<server>": the folder the server already uses in that cloud, else from its name. */
  const folderOf = (serverId: string, target: CloudTarget): string => {
    const earlier = db
      .select({ remotePath: cloudUploads.remotePath })
      .from(cloudUploads)
      .where(and(eq(cloudUploads.serverId, serverId), eq(cloudUploads.target, target)))
      .orderBy(desc(cloudUploads.id))
      .get();
    if (earlier) return path.posix.dirname(earlier.remotePath);
    const all = db.select({ id: serverTable.id, name: serverTable.name }).from(serverTable).all();
    const own = all.find((s) => s.id === serverId);
    const name = folderName(own?.name ?? serverId, serverId);
    const twin = all.some((s) => s.id !== serverId && folderName(s.name, s.id) === name);
    return `${CLOUD_FOLDER}/${twin ? `${name} (${serverId.slice(0, ID_SUFFIX_CHARS)})` : name}`;
  };

  /** Puts a finished backup in line for the given clouds (once per cloud). */
  const enqueue = (backupId: number, targets: readonly CloudTarget[]): void => {
    const backup = db.select().from(backups).where(eq(backups.id, backupId)).get();
    if (backup?.status !== 'done' || backup.kind === 'before-restore') return;
    const known = db
      .select({ target: cloudUploads.target })
      .from(cloudUploads)
      .where(eq(cloudUploads.backupId, backupId))
      .all()
      .map((row) => row.target);
    const missing = targets.filter((target) => !known.includes(target));
    if (!missing.length) return;
    missing.forEach((target) =>
      db
        .insert(cloudUploads)
        .values({
          backupId,
          serverId: backup.serverId,
          target,
          fileName: backup.fileName,
          remotePath: `${folderOf(backup.serverId, target)}/${backup.fileName}`,
          sizeBytes: backup.sizeBytes,
          kind: backup.kind,
          backupAt: backup.createdAt,
          status: 'queued',
        })
        .run(),
    );
    changed(backup.serverId);
    pump();
  };

  /** After connecting: the newest backup of every server goes up at once, so the cloud is not empty until tonight. */
  const queueNewest = (target: CloudTarget): void => {
    const done = db
      .select({ id: backups.id, serverId: backups.serverId, kind: backups.kind })
      .from(backups)
      .where(eq(backups.status, 'done'))
      .orderBy(desc(backups.id))
      .all()
      .filter((row) => row.kind !== 'before-restore');
    const newest = done.filter(
      (row, index) => done.findIndex((other) => other.serverId === row.serverId) === index,
    );
    newest.forEach((row) => enqueue(row.id, [target]));
  };

  const alertProblem = (target: CloudTarget, problem: CloudProblem, detail: string): void => {
    if (problem !== 'login_expired' && problem !== 'quota') return;
    const text = ALERT_TEXTS[problem](target);
    alerts?.alert({
      key: `${ALERT_KEY}:${target}`,
      title: text.title,
      what: `${text.what}\n${NAMES[target]} sagt: ${detail}`,
      status: 'action',
      action: text.action,
    });
  };

  /** Keeps the newest `keep` copies of a server in a cloud; older ones are deleted there. */
  const prune = async (serverId: string, target: CloudTarget): Promise<void> => {
    const done = db
      .select()
      .from(cloudUploads)
      .where(
        and(
          eq(cloudUploads.serverId, serverId),
          eq(cloudUploads.target, target),
          eq(cloudUploads.status, 'done'),
        ),
      )
      .orderBy(desc(cloudUploads.backupAt))
      .all();
    const old = done.slice(store.keep());
    await old.reduce(async (before, row) => {
      await before;
      const run = await runOn(target, ['deletefile', `${target}:${row.remotePath}`], {
        timeoutMs: DELETE_TIMEOUT_MINUTES * MS_PER_MINUTE,
      });
      const gone =
        run.code === 0 || NOT_THERE.some((words) => rcloneError(run).toLowerCase().includes(words));
      if (gone) db.delete(cloudUploads).where(eq(cloudUploads.id, row.id)).run();
      else
        ctx.log.warn(
          { target, file: row.remotePath, error: rcloneError(run) },
          'cloud: old copy not deleted',
        );
    }, Promise.resolve());
    if (old.length) changed(serverId);
  };

  const failed = (row: UploadRow, detail: string): void => {
    const problem = problemOf(detail);
    const attempts = row.attempts + 1;
    store.setProblem(row.target, problem, detail);
    alertProblem(row.target, problem, detail);
    const finalTry = attempts >= MAX_ATTEMPTS && problem !== 'login_expired';
    const wait = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1] ?? 0;
    db.update(cloudUploads)
      .set({
        status: finalTry ? 'failed' : 'queued',
        attempts: problem === 'login_expired' ? row.attempts : attempts,
        error: detail,
        nextTryAt: finalTry ? null : new Date(Date.now() + wait * MS_PER_MINUTE).toISOString(),
      })
      .where(eq(cloudUploads.id, row.id))
      .run();
    if (finalTry && problem !== 'quota') {
      const server = db
        .select({ name: serverTable.name })
        .from(serverTable)
        .where(eq(serverTable.id, row.serverId))
        .get();
      alerts?.alert({
        key: `${ALERT_KEY}:${row.target}`,
        title: `Backup kam nicht in ${NAMES[row.target]} an`,
        what: `Das Backup ${row.fileName} von „${server?.name ?? row.serverId}“ ließ sich nach ${MAX_ATTEMPTS} Versuchen nicht hochladen.\n${NAMES[row.target]} sagt: ${detail}`,
        status: 'action',
        action:
          'Im Panel beim Server unter Backups „Erneut versuchen“ drücken. Das Backup selbst ist hier im Panel sicher.',
      });
    }
  };

  const upload = async (row: UploadRow, signal: AbortSignal): Promise<void> => {
    const file = row.backupId === null ? null : backupService.localFile(row.serverId, row.backupId);
    if (!file) {
      // Deleted here before it went up: there is nothing left to copy.
      db.delete(cloudUploads).where(eq(cloudUploads.id, row.id)).run();
      changed(row.serverId);
      return;
    }
    db.update(cloudUploads).set({ status: 'uploading' }).where(eq(cloudUploads.id, row.id)).run();
    progress.set(row.id, 0);
    changed(row.serverId);
    const limit = store.bwlimitMbit();
    const brake = limit ? ['--bwlimit', `${Math.round((limit * KBIT_PER_MBIT) / BITS_PER_BYTE)}k`] : [];
    const run = await runOn(
      row.target,
      [
        'copyto',
        file,
        `${row.target}:${row.remotePath}`,
        '--use-json-log',
        '--stats',
        STATS_EVERY_SECONDS,
        '--stats-log-level',
        'NOTICE',
        '--retries',
        RCLONE_RETRIES,
        '--low-level-retries',
        RCLONE_LOW_LEVEL_RETRIES,
        ...brake,
      ],
      {
        signal,
        timeoutMs: UPLOAD_TIMEOUT_HOURS * MS_PER_HOUR,
        onStats: (stats) => {
          if (!stats.totalBytes) return;
          progress.set(row.id, Math.min(PERCENT, Math.floor((stats.bytes / stats.totalBytes) * PERCENT)));
          changed(row.serverId);
        },
      },
    );
    progress.delete(row.id);
    if (signal.aborted) {
      db.update(cloudUploads).set({ status: 'queued' }).where(eq(cloudUploads.id, row.id)).run();
      return;
    }
    if (run.code !== 0) {
      failed(row, rcloneError(run));
      changed(row.serverId);
      return;
    }
    const at = nowIso();
    db.update(cloudUploads)
      .set({
        status: 'done',
        error: null,
        nextTryAt: null,
        uploadedAt: at,
        sizeBytes: fs.statSync(file).size,
      })
      .where(eq(cloudUploads.id, row.id))
      .run();
    const hadProblem = store.target(row.target)?.problem;
    store.patch(row.target, { lastUploadAt: at, problem: null, problemDetail: null });
    if (hadProblem)
      alerts?.resolved(
        `${ALERT_KEY}:${row.target}`,
        `${NAMES[row.target]}: Backups kommen wieder an`,
        `Das Panel lädt wieder Backups nach ${NAMES[row.target]} hoch.`,
      );
    changed(row.serverId);
    await prune(row.serverId, row.target);
  };

  /** The next due upload of a cloud that can take it; null when there is none. */
  const nextDue = (): UploadRow | null => {
    const targets = active().filter((t) => store.target(t)?.problem !== 'login_expired');
    if (!targets.length) return null;
    return (
      db
        .select()
        .from(cloudUploads)
        .where(
          and(
            inArray(cloudUploads.target, targets),
            eq(cloudUploads.status, 'queued'),
            or(isNull(cloudUploads.nextTryAt), lte(cloudUploads.nextTryAt, nowIso())),
          ),
        )
        .orderBy(asc(cloudUploads.id))
        .get() ?? null
    );
  };

  /** One upload at a time (all clouds together), so the line at home stays free for the players. */
  function pump(): void {
    if (state.running) return;
    const row = nextDue();
    if (!row) return;
    const controller = new AbortController();
    state.running = { target: row.target, uploadId: row.id, controller };
    state.idle = (async () => {
      try {
        await upload(row, controller.signal);
      } catch (err) {
        ctx.log.error({ err, uploadId: row.id }, 'cloud: upload failed');
        failed(row, err instanceof Error ? err.message : String(err));
      } finally {
        state.running = null;
      }
      pump();
    })();
  }

  const connectedNow = async (
    { target, remote, account, expiresAt }: LoginDone,
    actor: Actor,
  ): Promise<void> => {
    store.connect(target, remote, {
      enabled: store.target(target)?.enabled ?? true,
      account,
      connectedAt: nowIso(),
      expiresAt,
    });
    ctx.audit.record(actor, 'cloud.connect', null, { target });
    // Backups that waited for this sign-in go up right away.
    db.update(cloudUploads)
      .set({ nextTryAt: null })
      .where(and(eq(cloudUploads.target, target), eq(cloudUploads.status, 'queued')))
      .run();
    alerts?.resolved(
      `${ALERT_KEY}:${target}`,
      `${NAMES[target]} ist verbunden`,
      `Backups gehen wieder nach ${NAMES[target]}.`,
    );
    spaces.delete(target);
    queueNewest(target);
    changed(null);
    pump();
  };

  const pendingActor = { current: null as Actor | null };
  const login = createCloudLogin(rclone, store, async (result) => {
    if (pendingActor.current) await connectedNow(result, pendingActor.current);
  });
  /** The sign-in steps know nothing about who is signing in: the actor rides along for the audit log. */
  const asActor = async <TValue>(actor: Actor, step: () => Promise<TValue>): Promise<TValue> => {
    pendingActor.current = actor;
    try {
      return await step();
    } finally {
      pendingActor.current = null;
    }
  };

  const remind = (): void => {
    const icloud = store.target('icloud');
    if (!icloud?.expiresAt) return;
    const daysLeft = Math.ceil((new Date(icloud.expiresAt).getTime() - Date.now()) / MS_PER_DAY);
    const step = REMIND_DAYS.find((days) => daysLeft <= days);
    if (step === undefined || icloud.reminded === step) return;
    store.patch('icloud', { reminded: step });
    const when = daysLeft <= 0 ? 'heute' : `in ${daysLeft} ${daysLeft === 1 ? 'Tag' : 'Tagen'}`;
    alerts?.alert({
      key: `${ALERT_KEY}:icloud:login:${step}`,
      title: 'iCloud: bitte bald neu anmelden',
      what: `Die Anmeldung des Panels bei iCloud läuft ${when} ab (Apple verlangt das alle 30 Tage). Danach kommen keine Backups mehr in iCloud an.`,
      status: 'action',
      action:
        'Im Panel unter Admin → Cloud-Backups bei iCloud „Neu anmelden“ drücken und den Code vom iPhone eintippen. Das dauert eine Minute.',
    });
  };

  const drain = async (): Promise<void> => {
    pump();
    await state.idle;
    if (state.running || nextDue()) await drain();
  };

  return {
    status,

    updateSettings: (settings, actor) => {
      store.setLimits(settings.keep, settings.bwlimitMbit);
      ctx.audit.record(actor, 'cloud.settings', null, { ...settings });
      const pairs = db
        .selectDistinct({ serverId: cloudUploads.serverId, target: cloudUploads.target })
        .from(cloudUploads)
        .all()
        .filter((pair) => connected(pair.target));
      void quietly(async () => {
        await pairs.reduce(async (before, pair) => {
          await before;
          await prune(pair.serverId, pair.target);
        }, Promise.resolve());
      });
      changed(null);
      return status();
    },

    setEnabled: (target, enabled, actor) => {
      if (!store.target(target)) throw conflict('cloud_not_connected');
      store.patch(target, { enabled });
      ctx.audit.record(actor, 'cloud.enable', null, { target, enabled });
      if (enabled) queueNewest(target);
      if (!enabled && state.running?.target === target) state.running.controller.abort();
      changed(null);
      pump();
      return status();
    },

    disconnect: (target, actor) => {
      login.cancel(target);
      if (state.running?.target === target) state.running.controller.abort();
      db.delete(cloudUploads).where(eq(cloudUploads.target, target)).run();
      store.forget(target);
      spaces.delete(target);
      if (target === 'icloud')
        fs.rmSync(path.join(cacheDir, 'iclouddrive'), { recursive: true, force: true });
      ctx.audit.record(actor, 'cloud.disconnect', null, { target });
      changed(null);
    },

    onedriveStart: () => {
      if (!rclone.available()) throw conflict('cloud_unavailable');
      return login.onedriveStart();
    },
    onedriveFinish: async (pasted, actor) => {
      const { remote, account } = await login.onedriveFinish(pasted);
      await connectedNow({ target: 'onedrive', remote, account, expiresAt: null }, actor);
      return status();
    },
    icloudStart: (appleId, password, actor) => {
      if (!rclone.available()) throw conflict('cloud_unavailable');
      return asActor(actor, () => login.icloudStart(appleId, password));
    },
    icloudAnswer: (answer, actor) => asActor(actor, () => login.icloudAnswer(answer)),

    copies: (serverId) => {
      const rows = db.select().from(cloudUploads).where(eq(cloudUploads.serverId, serverId)).all();
      return rows.reduce((map, row) => {
        if (row.backupId === null) return map;
        const copy: BackupCloudCopy = {
          uploadId: row.id,
          target: row.target,
          status: row.status,
          progress: progress.get(row.id) ?? null,
          error: row.error,
          uploadedAt: row.uploadedAt,
        };
        map.set(row.backupId, [...(map.get(row.backupId) ?? []), copy]);
        return map;
      }, new Map<number, BackupCloudCopy[]>());
    },

    cloudOnly: (serverId) => {
      const here = new Set(
        db
          .select({ id: backups.id })
          .from(backups)
          .where(eq(backups.serverId, serverId))
          .all()
          .map((row) => row.id),
      );
      return db
        .select()
        .from(cloudUploads)
        .where(and(eq(cloudUploads.serverId, serverId), eq(cloudUploads.status, 'done')))
        .orderBy(desc(cloudUploads.backupAt))
        .all()
        .filter((row) => row.backupId === null || !here.has(row.backupId))
        .map((row) => ({
          uploadId: row.id,
          target: row.target,
          fileName: row.fileName,
          sizeBytes: row.sizeBytes,
          createdAt: row.backupAt,
          uploadedAt: row.uploadedAt,
          kind: row.kind,
          fetching: fetching.has(row.id),
          fetchError: fetchErrors.get(row.id) ?? null,
        }));
    },

    serverOf: (uploadId) => {
      const row = db.select().from(cloudUploads).where(eq(cloudUploads.id, uploadId)).get();
      if (!row) throw notFound('cloud_upload_not_found');
      return row.serverId;
    },

    retry: (uploadId) => {
      db.update(cloudUploads)
        .set({ status: 'queued', attempts: 0, nextTryAt: null, error: null })
        .where(and(eq(cloudUploads.id, uploadId), eq(cloudUploads.status, 'failed')))
        .run();
      const row = db.select().from(cloudUploads).where(eq(cloudUploads.id, uploadId)).get();
      if (row) changed(row.serverId);
      pump();
    },

    fetchBack: (serverId, uploadId, actor) => {
      const row = db
        .select()
        .from(cloudUploads)
        .where(and(eq(cloudUploads.id, uploadId), eq(cloudUploads.serverId, serverId)))
        .get();
      if (row?.status !== 'done') throw notFound('cloud_upload_not_found');
      if (row.backupId !== null && backupService.localFile(serverId, row.backupId))
        throw conflict('cloud_already_here');
      if (fetching.has(uploadId)) throw conflict('cloud_fetching');
      fetching.add(uploadId);
      fetchErrors.delete(uploadId);
      changed(serverId);
      void (async () => {
        const dir = backupService.dirOf(serverId);
        fs.mkdirSync(dir, { recursive: true });
        const taken = fs.existsSync(path.join(dir, row.fileName));
        const base = row.fileName.endsWith(ZIP) ? row.fileName.slice(0, -ZIP.length) : row.fileName;
        const name = taken ? `${base}-cloud-${row.id}${ZIP}` : row.fileName;
        const partial = path.join(dir, `.${name}.part`);
        try {
          const run = await runOn(row.target, ['copyto', `${row.target}:${row.remotePath}`, partial], {
            timeoutMs: UPLOAD_TIMEOUT_HOURS * MS_PER_HOUR,
          });
          if (run.code !== 0) throw new Error(rcloneError(run));
          fs.renameSync(partial, path.join(dir, name));
          const entry = backupService.adopt(serverId, name, row.kind, row.backupAt, actor);
          db.update(cloudUploads).set({ backupId: entry.id }).where(eq(cloudUploads.id, row.id)).run();
        } catch (err) {
          fs.rmSync(partial, { force: true });
          fetchErrors.set(uploadId, err instanceof Error ? err.message : String(err));
        } finally {
          fetching.delete(uploadId);
          changed(serverId);
        }
      })();
    },

    start: () => {
      // Uploads cut off when the panel stopped start again from the beginning.
      db.update(cloudUploads).set({ status: 'queued' }).where(eq(cloudUploads.status, 'uploading')).run();
      ctx.events.on('backup.done', ({ backupId }) => enqueue(backupId, active()));
      timers.push(setInterval(pump, PUMP_EVERY_SECONDS * MS_PER_SECOND));
      timers.push(setInterval(remind, WATCH_EVERY_HOURS * MS_PER_HOUR));
      remind();
      pump();
    },

    stop: () => {
      timers.forEach(clearInterval);
      state.running?.controller.abort();
      login.cancel('onedrive');
      login.cancel('icloud');
    },

    watch: remind,
    drain,
  };
}
