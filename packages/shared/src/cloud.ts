import { z } from 'zod';

/**
 * Cloud backups: every finished server backup is copied to OneDrive and/or iCloud Drive (rclone inside the panel's
 * container does the talking). In the cloud they lie under <CLOUD_FOLDER>/<server>/<backup>.zip – a plain ZIP of the
 * server folder, so it can be restored here or imported as a new server anywhere.
 */

export const CLOUD_TARGETS = ['onedrive', 'icloud'] as const;
export type CloudTarget = (typeof CLOUD_TARGETS)[number];

/** Top folder in the cloud. */
export const CLOUD_FOLDER = 'MorniHosting';
/** Copies kept per server and cloud (the newest ones). */
export const CLOUD_KEEP_DEFAULT = 14;
export const CLOUD_KEEP_MAX = 365;
/** Upload brake in Mbit/s; 0 = as fast as the line allows. */
export const CLOUD_BWLIMIT_MAX = 10_000;
/** Apple wants a new sign-in with a code from the iPhone after this many days. */
export const ICLOUD_LOGIN_DAYS = 30;
const PASTED_URL_MAX = 4000;
const APPLE_ID_MIN = 3;
const APPLE_ID_MAX = 254;
const PASSWORD_MAX = 256;
const ANSWER_MAX = 64;

/** What went wrong last with a cloud (texts under cloud.problem.* in the web app). */
export const CLOUD_PROBLEMS = [
  'login_expired',
  'login_failed',
  'quota',
  'upload_failed',
  'unreachable',
] as const;
export type CloudProblem = (typeof CLOUD_PROBLEMS)[number];

export interface CloudSpace {
  readonly totalBytes: number | null;
  readonly usedBytes: number | null;
  readonly freeBytes: number | null;
}

export interface CloudTargetStatus {
  readonly target: CloudTarget;
  readonly connected: boolean;
  /** New backups are uploaded (can be paused without signing out). */
  readonly enabled: boolean;
  /** Who is signed in: the OneDrive owner's name or the Apple ID. */
  readonly account: string | null;
  readonly connectedAt: string | null;
  /** iCloud: from then on Apple wants a new sign-in with a code. */
  readonly expiresAt: string | null;
  readonly lastUploadAt: string | null;
  readonly problem: CloudProblem | null;
  /** The cloud's own words for the last problem (shortened). */
  readonly problemDetail: string | null;
  readonly space: CloudSpace | null;
  /** Backups waiting or being uploaded right now. */
  readonly waiting: number;
  /** Backups lying in this cloud and their size. */
  readonly stored: number;
  readonly storedBytes: number;
  /** A sign-in was started and waits for the next step. */
  readonly pendingLogin: boolean;
}

export interface CloudStatus {
  /** rclone is in the image (false: the panel was built without it). */
  readonly available: boolean;
  readonly folder: string;
  readonly keep: number;
  readonly bwlimitMbit: number;
  readonly targets: readonly CloudTargetStatus[];
}

export const cloudSettingsSchema = z.object({
  keep: z.number().int().min(1).max(CLOUD_KEEP_MAX),
  bwlimitMbit: z.number().int().min(0).max(CLOUD_BWLIMIT_MAX),
});
export type CloudSettings = z.infer<typeof cloudSettingsSchema>;

export const cloudEnableSchema = z.object({ enabled: z.boolean() });

/** The address the browser ended up on after the Microsoft sign-in ("http://localhost:53682/?code=…"). */
export const onedriveFinishSchema = z.object({ url: z.string().trim().min(1).max(PASTED_URL_MAX) });

/** Without a password the one saved at the last sign-in is used (new sign-in after 30 days). */
export const icloudLoginSchema = z.object({
  appleId: z.string().trim().min(APPLE_ID_MIN).max(APPLE_ID_MAX),
  password: z.string().max(PASSWORD_MAX).optional(),
});

/** The code from the iPhone/SMS, "sms" for a text message instead, or the phone picked from a list. */
export const icloudAnswerSchema = z.object({ answer: z.string().trim().min(1).max(ANSWER_MAX) });

/** A question Apple asks while signing in. */
export interface CloudQuestion {
  /** code: type the code (from a device or SMS); phone: pick where the SMS goes. */
  readonly kind: 'code' | 'phone';
  /** A code by SMS can be asked for instead. */
  readonly canSms: boolean;
  /** The SMS went to this (masked) number. */
  readonly sentTo: string | null;
  readonly phones: readonly { readonly value: string; readonly label: string }[];
}

export interface OnedriveLoginStart {
  /** Opens the Microsoft sign-in. */
  readonly url: string;
}

export type CloudCopyStatus = 'queued' | 'uploading' | 'done' | 'failed';

/** Where one backup stands in one cloud. */
export interface BackupCloudCopy {
  readonly uploadId: number;
  readonly target: CloudTarget;
  readonly status: CloudCopyStatus;
  /** 0–100 while uploading. */
  readonly progress: number | null;
  readonly error: string | null;
  readonly uploadedAt: string | null;
}

/** A backup that is only left in the cloud (deleted here, e.g. by the local "keep"). */
export interface CloudOnlyBackup {
  readonly uploadId: number;
  readonly target: CloudTarget;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
  readonly uploadedAt: string | null;
  readonly kind: 'manual' | 'scheduled' | 'before-restore';
  /** Being copied back here right now. */
  readonly fetching: boolean;
  /** Why the last try to copy it back failed. */
  readonly fetchError: string | null;
}
