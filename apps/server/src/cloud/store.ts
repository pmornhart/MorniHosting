import { z } from 'zod';
import {
  CLOUD_BWLIMIT_MAX,
  CLOUD_KEEP_DEFAULT,
  CLOUD_KEEP_MAX,
  CLOUD_PROBLEMS,
  type CloudProblem,
  type CloudTarget,
} from '@mornihosting/shared';
import type { AppContext } from '../context.js';
import type { RemoteConfig } from './rclone.js';

/**
 * What the panel keeps about the clouds (setting "cloud"): the rclone remote of each cloud sealed with MH_SECRET
 * (tokens, Apple's trust token and cookies, the obscured Apple password), plus what the admin area shows.
 */

const SETTING = 'cloud';
const DETAIL_MAX_CHARS = 300;

const targetSchema = z.object({
  sealed: z.string(),
  enabled: z.boolean().default(true),
  account: z.string().nullable().default(null),
  connectedAt: z.string(),
  expiresAt: z.string().nullable().default(null),
  lastUploadAt: z.string().nullable().default(null),
  problem: z.enum(CLOUD_PROBLEMS).nullable().default(null),
  problemDetail: z.string().nullable().default(null),
  /** Days before the end of the iCloud sign-in that were already reminded of (7, 3, 1, 0). */
  reminded: z.number().int().nullable().default(null),
});
export type StoredTarget = z.infer<typeof targetSchema>;

const storedSchema = z.object({
  keep: z.number().int().min(1).max(CLOUD_KEEP_MAX).default(CLOUD_KEEP_DEFAULT),
  bwlimitMbit: z.number().int().min(0).max(CLOUD_BWLIMIT_MAX).default(0),
  onedrive: targetSchema.optional(),
  icloud: targetSchema.optional(),
});
type Stored = z.infer<typeof storedSchema>;

const remoteSchema = z.record(z.string(), z.string());

export interface CloudStore {
  readonly keep: () => number;
  readonly bwlimitMbit: () => number;
  readonly setLimits: (keep: number, bwlimitMbit: number) => void;
  readonly target: (target: CloudTarget) => StoredTarget | null;
  readonly patch: (target: CloudTarget, patch: Partial<Omit<StoredTarget, 'sealed'>>) => void;
  /** The rclone remote; null when not connected (or sealed with another MH_SECRET). */
  readonly remote: (target: CloudTarget) => RemoteConfig | null;
  /** Keeps what rclone made of the remote (refreshed token, new cookies). */
  readonly keepRemote: (target: CloudTarget, remote: RemoteConfig) => void;
  readonly connect: (
    target: CloudTarget,
    remote: RemoteConfig,
    fields: Partial<Omit<StoredTarget, 'sealed'>>,
  ) => void;
  readonly forget: (target: CloudTarget) => void;
  readonly setProblem: (target: CloudTarget, problem: CloudProblem | null, detail?: string | null) => void;
}

export function createCloudStore(ctx: AppContext): CloudStore {
  const load = (): Stored => {
    const parsed = storedSchema.safeParse(ctx.settings.getValue<unknown>(SETTING) ?? {});
    return parsed.success ? parsed.data : storedSchema.parse({});
  };
  const save = (next: Stored): void => ctx.settings.setValue(SETTING, next);
  const target = (name: CloudTarget): StoredTarget | null => load()[name] ?? null;
  const patch: CloudStore['patch'] = (name, fields) => {
    const stored = load();
    const current = stored[name];
    if (current) save({ ...stored, [name]: { ...current, ...fields } });
  };

  return {
    keep: () => load().keep,
    bwlimitMbit: () => load().bwlimitMbit,
    setLimits: (keep, bwlimitMbit) => save({ ...load(), keep, bwlimitMbit }),
    target,
    patch,
    remote: (name) => {
      const stored = target(name);
      if (!stored) return null;
      try {
        return remoteSchema.parse(JSON.parse(ctx.secrets.decrypt(stored.sealed)));
      } catch {
        return null;
      }
    },
    keepRemote: (name, remote) => {
      const stored = load();
      const current = stored[name];
      if (current)
        save({ ...stored, [name]: { ...current, sealed: ctx.secrets.encrypt(JSON.stringify(remote)) } });
    },
    connect: (name, remote, fields) => {
      const stored = load();
      const sealed = ctx.secrets.encrypt(JSON.stringify(remote));
      save({ ...stored, [name]: targetSchema.parse({ ...fields, sealed }) });
    },
    forget: (name) => {
      const { [name]: _gone, ...rest } = load();
      save(storedSchema.parse(rest));
    },
    setProblem: (name, problem, detail = null) =>
      patch(name, { problem, problemDetail: detail ? detail.slice(0, DETAIL_MAX_CHARS) : null }),
  };
}
