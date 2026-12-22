/* eslint-disable ts-patterns/no-magic-numbers -- tests compare against literal expected values */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  AlertEvent,
  BackupEntry,
  CloudOnlyBackup,
  CloudQuestion,
  CloudStatus,
  ServerSummary,
} from '@mornihosting/shared';
import { folderName, problemOf } from '../src/cloud/service.js';
import { configFile, rcloneError } from '../src/cloud/rclone.js';
import {
  authHeaders,
  createTestApp,
  login,
  setupAdmin,
  waitFor,
  type Session,
  type TestApp,
} from './helpers.js';

const FAKE_RCLONE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-rclone.mjs');
const GRAPH_DRIVE = 'https://graph.microsoft.com/v1.0/me/drive';
const realFetch = globalThis.fetch;

const paper = {
  name: 'Survival: Insel',
  edition: 'java',
  software: 'paper',
  version: '1.21.4',
  memoryMb: 2048,
  port: 25565,
  eula: true,
};

describe('cloud helpers', () => {
  test.each([
    ['Lobby', 'Lobby'],
    ['Survival: Insel', 'Survival- Insel'],
    ['a/b\\c?', 'a-b-c-'],
    ['Ende.', 'Ende'],
    ['   ', 'srv1'],
  ])('folder for %j', (name, folder) => {
    expect(folderName(name, 'srv1')).toBe(folder);
  });

  test.each([
    [
      'couldn\'t fetch token: oauth2: "invalid_grant" "AADSTS70000: The provided grant has expired"',
      'login_expired',
    ],
    ['trust token expired, please reauth', 'login_expired'],
    ['quotaLimitReached: Insufficient Storage', 'quota'],
    ['Post "https://graph.microsoft.com": dial tcp: lookup graph.microsoft.com: no such host', 'unreachable'],
    ['something odd', 'upload_failed'],
  ])('problem of %j', (detail, problem) => {
    expect(problemOf(detail)).toBe(problem);
  });

  test('config values survive ";", "#" and quotes; line breaks are refused', () => {
    expect(configFile('icloud', { cookies: 'a=b; Path=/ #x "y"' })).toBe(
      '[icloud]\ncookies = """a=b; Path=/ #x "y""""\n',
    );
    expect(() => configFile('x', { token: 'a\nb' })).toThrow();
  });

  test('rclone error lines without timestamps', () => {
    expect(rcloneError({ stdout: '', stderr: '2026/12/14 15:00:00 ERROR : quota full\n' })).toBe(
      'quota full',
    );
    expect(rcloneError({ stdout: '', stderr: '{"level":"error","msg":"no such host"}\n' })).toBe(
      'no such host',
    );
    expect(rcloneError({ stdout: '', stderr: 'x\n2026/12/14 NOTICE: Fatal error: bad things\n' })).toBe(
      'bad things',
    );
  });
});

describe('cloud backups: OneDrive and iCloud (Philip, 14.12.)', () => {
  let t: TestApp;
  let s: Session;
  let root: string;
  let id: string;
  const alerts: AlertEvent[] = [];
  const call = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    session = s,
  ) => t.app.inject({ method, url, headers: authHeaders(session), ...(payload ? { payload } : {}) });
  const status = async (): Promise<CloudStatus> => (await call('GET', '/api/cloud')).json<CloudStatus>();
  const target = async (name: 'onedrive' | 'icloud') =>
    (await status()).targets.find((x) => x.target === name);
  const backupsOf = async (): Promise<BackupEntry[]> =>
    (await call('GET', `/api/servers/${id}/backups`)).json<{ backups: BackupEntry[] }>().backups;
  const backupNow = async (): Promise<BackupEntry> => {
    const started = (await call('POST', `/api/servers/${id}/backups`)).json<BackupEntry>();
    await waitFor(async () => (await backupsOf()).find((b) => b.id === started.id)?.status === 'done');
    await t.cloud.drain();
    const done = (await backupsOf()).find((b) => b.id === started.id);
    if (!done) throw new Error('backup vanished');
    return done;
  };
  const inCloud = (remote: string): string[] => {
    const dir = path.join(root, remote, 'MorniHosting', 'Survival- Insel');
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };
  const connectOnedrive = async (): Promise<void> => {
    const start = await call('POST', '/api/cloud/onedrive/login');
    const signIn = new URL(start.json<{ url: string }>().url);
    // After the Microsoft sign-in the browser lands on rclone's address – which does not open on the admin's PC.
    const landed = new URL(signIn.searchParams.get('redirect_uri') ?? '');
    landed.searchParams.set('code', 'good-code');
    landed.searchParams.set('state', signIn.searchParams.get('state') ?? '');
    const finish = await call('POST', '/api/cloud/onedrive/finish', { url: landed.href });
    expect(finish.statusCode).toBe(200);
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-cloud-'));
    vi.stubEnv('FAKE_RCLONE_ROOT', root);
    // Must not reach rclone (the real one would not even start with RCLONE_VERSION set).
    vi.stubEnv('RCLONE_VERSION', 'v1.76.0');
    vi.stubEnv('MH_LEAK_CHECK', 'geheim');
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === GRAPH_DRIVE) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer at-1');
        return Response.json({
          id: 'drive-1',
          driveType: 'personal',
          owner: { user: { displayName: 'Philip M.' } },
        });
      }
      return realFetch(input, init);
    });
    t = await createTestApp({ MH_RCLONE: FAKE_RCLONE });
    s = await setupAdmin(t);
    alerts.length = 0;
    t.ctx.events.on('alert', (alert) => alerts.push(alert));
    id = (await call('POST', '/api/servers', paper)).json<ServerSummary>().id;
  });

  afterEach(async () => {
    await t.cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('OneDrive: sign in by pasting the address, every new backup goes up, the token stays fresh', async () => {
    expect((await status()).available).toBe(true);
    expect((await target('onedrive'))?.connected).toBe(false);

    const start = await call('POST', '/api/cloud/onedrive/login');
    expect(start.json<{ url: string }>().url.startsWith('https://login.microsoftonline.com/')).toBe(true);
    // Something else pasted (another port, another page): refused, the sign-in keeps waiting.
    const wrong = await call('POST', '/api/cloud/onedrive/finish', {
      url: 'http://localhost:1/?code=x&state=y',
    });
    expect(wrong.json<{ error: string }>().error).toBe('cloud_onedrive_url_invalid');
    expect((await call('POST', '/api/cloud/onedrive/finish', { url: 'kein link' })).statusCode).toBe(400);

    await connectOnedrive();
    const onedrive = await target('onedrive');
    expect(onedrive).toMatchObject({ connected: true, enabled: true, account: 'Philip M.', problem: null });
    expect(fs.existsSync(path.join(root, 'onedrive', 'MorniHosting'))).toBe(true);

    const backup = await backupNow();
    expect(inCloud('onedrive')).toEqual([backup.fileName]);
    expect(backup.cloud).toEqual([expect.objectContaining({ target: 'onedrive', status: 'done' })]);
    expect((await target('onedrive'))?.stored).toBe(1);
    await waitFor(async () => (await target('onedrive'))?.space?.freeBytes === 4_000_000_000);

    // rclone refreshed the token while uploading: the panel keeps the new one, sealed (never in plain text).
    const raw = JSON.stringify(t.ctx.settings.getValue('cloud'));
    expect(raw).not.toContain('at-1');
    const sealed = t.ctx.settings.getValue<{ onedrive: { sealed: string } }>('cloud')?.onedrive.sealed ?? '';
    expect(t.ctx.secrets.decrypt(sealed)).toContain('at-1-r');
  });

  test('keeps the newest copies per server in the cloud; deleted here, it can be fetched back', async () => {
    await connectOnedrive();
    expect((await call('PUT', '/api/cloud/settings', { keep: 2, bwlimitMbit: 20 })).statusCode).toBe(200);
    const first = await backupNow();
    const second = await backupNow();
    const third = await backupNow();
    expect(inCloud('onedrive')).toEqual([second.fileName, third.fileName].sort());
    expect(fs.readFileSync(path.join(root, 'calls.log'), 'utf8')).toContain('--bwlimit 2500k');

    expect((await call('DELETE', `/api/servers/${id}/backups/${second.id}`)).statusCode).toBe(204);
    const only = (await call('GET', `/api/servers/${id}/backups/cloud`)).json<{
      backups: CloudOnlyBackup[];
    }>();
    expect(only.backups.map((b) => b.fileName)).toEqual([second.fileName]);
    expect(first.fileName).not.toBe(second.fileName);

    const fetch = await call('POST', `/api/servers/${id}/backups/cloud/${only.backups[0]?.uploadId}/fetch`);
    expect(fetch.statusCode).toBe(202);
    await waitFor(async () => (await backupsOf()).some((b) => b.fileName === second.fileName));
    const back = (await backupsOf()).find((b) => b.fileName === second.fileName);
    expect(back).toMatchObject({ status: 'done', kind: 'manual' });
    expect(back?.cloud).toEqual([expect.objectContaining({ status: 'done' })]);
    expect(
      (await call('GET', `/api/servers/${id}/backups/cloud`)).json<{ backups: unknown[] }>().backups,
    ).toEqual([]);
    // The fetched copy restores like any other backup.
    expect((await call('POST', `/api/servers/${id}/backups/${back?.id}/restore`)).statusCode).toBe(204);
  });

  test('full or signed out: the admins are told what to do, waiting backups go up after the new sign-in', async () => {
    await connectOnedrive();
    fs.writeFileSync(path.join(root, 'fail-onedrive'), 'quotaLimitReached: Insufficient Storage');
    const full = await backupNow();
    expect(full.cloud?.[0]).toMatchObject({
      status: 'queued',
      error: 'quotaLimitReached: Insufficient Storage',
    });
    expect(await target('onedrive')).toMatchObject({ problem: 'quota', waiting: 1 });
    expect(alerts.find((a) => a.key === 'cloud:onedrive')).toMatchObject({
      kind: 'cloud-backup',
      status: 'action',
      title: 'OneDrive ist voll',
    });

    fs.writeFileSync(path.join(root, 'fail-onedrive'), 'couldn\'t fetch token: oauth2: "invalid_grant"');
    await t.cloud.drain();
    await call('POST', `/api/cloud/uploads/${full.cloud?.[0]?.uploadId}/retry`);
    const db = t.ctx.db;
    const { cloudUploads } = await import('../src/db/schema.js');
    db.update(cloudUploads).set({ nextTryAt: null }).run();
    await t.cloud.drain();
    expect(await target('onedrive')).toMatchObject({ problem: 'login_expired', waiting: 1 });

    // A new sign-in clears it: the waiting backup goes up on its own.
    fs.rmSync(path.join(root, 'fail-onedrive'));
    await connectOnedrive();
    await t.cloud.drain();
    expect(inCloud('onedrive')).toEqual([full.fileName]);
    expect(await target('onedrive')).toMatchObject({ problem: null, waiting: 0, stored: 1 });
    expect(alerts.at(-1)).toMatchObject({ key: 'cloud:onedrive', status: 'ok' });
  });

  test('iCloud: Apple ID, password and the code from the iPhone; reminded before the 30 days run out', async () => {
    const wrong = await call('POST', '/api/cloud/icloud/login', {
      appleId: 'philip@icloud.com',
      password: 'falsch',
    });
    expect(wrong.json<{ error: string }>().error).toBe('cloud_icloud_wrong_password');
    const noPassword = await call('POST', '/api/cloud/icloud/login', { appleId: 'philip@icloud.com' });
    expect(noPassword.json<{ error: string }>().error).toBe('cloud_icloud_password_needed');

    await call('POST', '/api/cloud/icloud/login', {
      appleId: 'philip@icloud.com',
      password: 'richtig-geheim',
    });
    const sms = await call('POST', '/api/cloud/icloud/answer', { answer: 'sms' });
    expect(sms.json<{ question: CloudQuestion }>().question).toMatchObject({
      kind: 'code',
      sentTo: '•••• •• 42',
    });
    const typo = await call('POST', '/api/cloud/icloud/answer', { answer: '000000' });
    expect(typo.json<{ error: string }>().error).toBe('cloud_icloud_wrong_code');
    // The wrong code can be typed again.
    const good = await call('POST', '/api/cloud/icloud/answer', { answer: '654321' });
    expect(good.json<{ question: null }>().question).toBeNull();

    const icloud = await target('icloud');
    expect(icloud).toMatchObject({ connected: true, account: 'philip@icloud.com' });
    const days = (new Date(icloud?.expiresAt ?? 0).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
    const sealed = t.ctx.settings.getValue<{ icloud: { sealed: string } }>('cloud')?.icloud.sealed ?? '';
    expect(JSON.stringify(t.ctx.settings.getValue('cloud'))).not.toContain('trust-1');
    expect(JSON.parse(t.ctx.secrets.decrypt(sealed))).toMatchObject({ trust_token: 'trust-1' });

    // Both clouds connected: one backup, two copies.
    await connectOnedrive();
    const backup = await backupNow();
    expect(inCloud('icloud')).toEqual([backup.fileName]);
    expect(inCloud('onedrive')).toEqual([backup.fileName]);

    // Two days left: one reminder (not again on the next check), with what to do.
    const { createCloudStore } = await import('../src/cloud/store.js');
    createCloudStore(t.ctx).patch('icloud', {
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    });
    t.cloud.watch();
    t.cloud.watch();
    const reminders = alerts.filter((a) => a.key.startsWith('cloud:icloud:login'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.what).toContain('in 2 Tagen');

    // A new sign-in without typing the password again (it was kept sealed).
    const again = await call('POST', '/api/cloud/icloud/login', { appleId: 'philip@icloud.com' });
    expect(again.json<{ question: CloudQuestion }>().question).toMatchObject({ kind: 'code' });
    await call('POST', '/api/cloud/icloud/answer', { answer: '123456' });
    expect((await target('icloud'))?.connectedAt).not.toBeNull();
  });

  test('iCloud: Apple turns the first step down once (-900007) – sent again once, then a clear message', async () => {
    const refusals = path.join(root, 'apple-refuses');
    const signIn = async () =>
      call('POST', '/api/cloud/icloud/login', { appleId: 'philip@icloud.com', password: 'richtig-geheim' });

    // Like the browser on icloud.com: the second try goes through.
    fs.writeFileSync(refusals, '1 -900007');
    const once = await signIn();
    expect(once.json<{ question: CloudQuestion }>().question).toMatchObject({ kind: 'code' });
    expect(fs.readFileSync(refusals, 'utf8')).toBe('0 -900007');

    // Turned down twice: one retry only (many attempts can lock the Apple ID), and a message instead of Apple's JSON.
    fs.writeFileSync(refusals, '3 -900007');
    const twice = await signIn();
    expect(twice.statusCode).toBe(400);
    expect(twice.json<{ error: string }>().error).toBe('cloud_icloud_refused');
    expect(fs.readFileSync(refusals, 'utf8')).toBe('1 -900007');

    // Apple's code for a wrong password, and any other code, never as raw JSON.
    fs.writeFileSync(refusals, '1 -20101');
    expect((await signIn()).json<{ error: string }>().error).toBe('cloud_icloud_wrong_password');
    fs.writeFileSync(refusals, '1 -20209');
    expect((await signIn()).json<{ error: string; params: { code: string } }>()).toMatchObject({
      error: 'cloud_icloud_apple_error',
      params: { code: '-20209' },
    });
  });

  test('pausing, signing out, and only admins may change it', async () => {
    await connectOnedrive();
    await call('PUT', '/api/cloud/onedrive', { enabled: false });
    const paused = await backupNow();
    expect(paused.cloud).toEqual([]);
    expect(inCloud('onedrive')).toEqual([]);

    // Switched on again: the newest backup goes up at once.
    await call('PUT', '/api/cloud/onedrive', { enabled: true });
    await t.cloud.drain();
    expect(inCloud('onedrive')).toEqual([paused.fileName]);

    expect((await call('DELETE', '/api/cloud/onedrive')).statusCode).toBe(204);
    expect(await target('onedrive')).toMatchObject({ connected: false, stored: 0 });
    // The files stay in OneDrive; the panel only forgets them.
    expect(inCloud('onedrive')).toEqual([paused.fileName]);

    await call('POST', '/api/users', { username: 'gast', password: 'gastgast1234', isAdmin: false });
    const guest = await login(t, 'gast', 'gastgast1234');
    expect((await call('GET', '/api/cloud', undefined, guest)).statusCode).toBe(403);
    expect((await call('POST', '/api/cloud/onedrive/login', undefined, guest)).statusCode).toBe(403);
    expect((await call('GET', `/api/servers/${id}/backups/cloud`, undefined, guest)).statusCode).toBe(403);
  });
});
