import { z } from 'zod';
import { CLOUD_FOLDER, ICLOUD_LOGIN_DAYS, type CloudQuestion, type CloudTarget } from '@mornihosting/shared';
import { AppError, badRequest, conflict } from '../lib/errors.js';
import { fetchJson, fetchResponse } from '../lib/http-client.js';
import { MS_PER_DAY, MS_PER_MINUTE, MS_PER_SECOND, sleep } from '../lib/units.js';
import type { CloudStore } from './store.js';
import { rcloneError, type Rclone, type RcloneRun, type RemoteConfig } from './rclone.js';

/**
 * Signing in to the clouds, both run by rclone inside the panel's container.
 *
 * OneDrive: `rclone authorize onedrive` waits on 127.0.0.1:53682 for Microsoft's answer. The browser of the admin is
 * somewhere else, so after the sign-in Microsoft sends it to http://localhost:53682/?code=… – a page that does not
 * open there. The admin copies that address into the panel, which hands it to the waiting rclone here.
 *
 * iCloud: Apple ID and password, then the code Apple shows on the iPhone (or sends by SMS). rclone's own config
 * steps run one by one (`config update --non-interactive`, `--continue`); Apple's answer is good for 30 days.
 */

export interface CloudLogin {
  readonly onedriveStart: () => Promise<string>;
  /** Hands the pasted address to rclone; resolves with the remote and the owner's name. */
  readonly onedriveFinish: (pasted: string) => Promise<{ remote: RemoteConfig; account: string | null }>;
  /** null: signed in without a code (or done); otherwise the next question. */
  readonly icloudStart: (appleId: string, password: string | undefined) => Promise<CloudQuestion | null>;
  readonly icloudAnswer: (answer: string) => Promise<CloudQuestion | null>;
  readonly pending: (target: CloudTarget) => boolean;
  readonly cancel: (target: CloudTarget) => void;
}

export interface LoginDone {
  readonly target: CloudTarget;
  readonly remote: RemoteConfig;
  readonly account: string | null;
  readonly expiresAt: string | null;
}

const ONEDRIVE_SIGN_IN = 'https://login.microsoftonline.com/';
const GRAPH_DRIVE = 'https://graph.microsoft.com/v1.0/me/drive';
const LOCAL_NAMES: readonly string[] = ['localhost', '127.0.0.1'];
const LINK_TIMEOUT_SECONDS = 10;
const TOKEN_WAIT_SECONDS = 60;
const STEP_TIMEOUT_MINUTES = 2;
const PENDING_MINUTES = 15;
/** rclone's names for Apple's questions. */
const ASK_CODE = 'config_2fa';
const ASK_SMS_CODE = 'config_2fa_sms';
const ASK_PHONE = 'config_2fa_phone';
const SENT_TO = 'sent to ';
const WRONG_PASSWORD = 'incorrect username or password';
// Apple's own reason in rclone's error text, where Go quotes the JSON body: -900007 in `\"code\" : \"-900007\"`,
// also -20101 in `"code":"-20101"`.
// https://regex101.com/?flavor=javascript&regex=code%5C%5C%3F%22%5Cs*%3A%5Cs*%5C%5C%3F%22(-%3F%5Cd%2B)&testString=%5C%22code%5C%22%20%3A%20%5C%22-900007%5C%22%2C
const APPLE_CODE = /code\\?"\s*:\s*\\?"(-?\d+)/;
/** Apple's answer to a wrong Apple ID or password. */
const APPLE_WRONG_CREDENTIALS = '-20101';
/**
 * Apple turns down the very first step of the sign-in (before the password) for some accounts and takes the same
 * request a moment later – the browser on icloud.com simply sends it again. rclone 1.76 does not, so the panel does,
 * once: many attempts in a row can get the Apple ID locked.
 */
const APPLE_REFUSED_AT_START = '-900007';
const ICLOUD_REFUSED = 'cloud_icloud_refused';
const REFUSAL_RETRY_SECONDS = 1;
/** Of an answer rclone gave that could not be read. */
const SHOWN_OUTPUT_CHARS = 200;

const tokenSchema = z.object({ access_token: z.string().min(1) });
const driveSchema = z.object({
  id: z.string().min(1),
  driveType: z.string().min(1),
  owner: z.object({ user: z.object({ displayName: z.string().optional() }).optional() }).optional(),
});
const configOutSchema = z.object({
  State: z.string(),
  Option: z
    .object({
      Name: z.string(),
      Help: z.string().default(''),
      Examples: z.array(z.object({ Value: z.string(), Help: z.string().default('') })).nullish(),
    })
    .nullable(),
  Error: z.string().default(''),
});
type ConfigOut = z.infer<typeof configOutSchema>;

const ICLOUD_QUESTIONS: Readonly<Record<string, (out: NonNullable<ConfigOut['Option']>) => CloudQuestion>> = {
  [ASK_CODE]: () => ({ kind: 'code', canSms: true, sentTo: null, phones: [] }),
  [ASK_SMS_CODE]: (option) => {
    const at = option.Help.indexOf(SENT_TO);
    return {
      kind: 'code',
      canSms: false,
      sentTo: at >= 0 ? option.Help.slice(at + SENT_TO.length) : null,
      phones: [],
    };
  },
  [ASK_PHONE]: (option) => ({
    kind: 'phone',
    canSms: false,
    sentTo: null,
    phones: (option.Examples ?? []).map((example) => ({
      value: example.Value,
      label: example.Help || example.Value,
    })),
  }),
};

/** Turns rclone's complaint about an iCloud step into a message the admin area can show. */
const icloudError = (detail: string): Error => {
  const lower = detail.toLowerCase();
  const apple = APPLE_CODE.exec(detail)?.[1];
  if (lower.includes(WRONG_PASSWORD) || apple === APPLE_WRONG_CREDENTIALS)
    return badRequest('cloud_icloud_wrong_password');
  if (apple === APPLE_REFUSED_AT_START) return badRequest(ICLOUD_REFUSED);
  if (
    lower.includes('code') &&
    (lower.includes('incorrect') || lower.includes('invalid') || lower.includes('wrong'))
  )
    return badRequest('cloud_icloud_wrong_code');
  if (apple) return badRequest('cloud_icloud_apple_error', { code: apple });
  return badRequest('cloud_login_failed', { detail });
};

/** Runs a step of the sign-in; whatever fails becomes "cloud_login_failed" with the reason. */
const loginStep = async <TValue>(step: () => Promise<TValue>): Promise<TValue> => {
  try {
    return await step();
  } catch (err) {
    throw badRequest('cloud_login_failed', { detail: err instanceof Error ? err.message : String(err) });
  }
};

/** rclone's waiting page answers once it has exchanged the code; its answer itself does not matter. */
const knock = async (url: string, timeoutMs: number): Promise<void> => {
  try {
    await fetchResponse(url, { timeoutMs });
  } catch {
    // The token (or its error) tells what happened.
  }
};

const withTimeout = async <TValue>(promise: Promise<TValue>, ms: number): Promise<TValue> => {
  const late = async (): Promise<never> => {
    await sleep(ms);
    throw new Error('timeout');
  };
  return Promise.race([promise, late()]);
};

export function createCloudLogin(
  rclone: Rclone,
  store: CloudStore,
  done: (result: LoginDone) => Promise<void>,
): CloudLogin {
  type OnedrivePending = {
    stop: () => void;
    port: number;
    state: string;
    token: Promise<string>;
    until: number;
  };
  type IcloudPending = { remote: RemoteConfig; state: string; appleId: string; until: number };
  const waiting: { onedrive: OnedrivePending | null; icloud: IcloudPending | null } = {
    onedrive: null,
    icloud: null,
  };

  const fresh = <TPending extends { until: number }>(pending: TPending | null): TPending | null =>
    pending && pending.until > Date.now() ? pending : null;

  /** The folder must be creatable: proves the sign-in works before it is kept. */
  const check = async (target: CloudTarget, remote: RemoteConfig): Promise<RemoteConfig> => {
    const run = await rclone.run(['mkdir', `${target}:${CLOUD_FOLDER}`], {
      remote: { name: target, config: remote },
      timeoutMs: STEP_TIMEOUT_MINUTES * MS_PER_MINUTE,
    });
    if (run.code !== 0) throw badRequest('cloud_check_failed', { detail: rcloneError(run) });
    return run.remote ?? remote;
  };

  const icloudStep = async (
    run: RcloneRun,
    appleId: string,
    before: RemoteConfig,
  ): Promise<CloudQuestion | null> => {
    if (run.code !== 0) throw icloudError(rcloneError(run));
    const parsed = configOutSchema.safeParse(JSON.parse(run.stdout || 'null'));
    if (!parsed.success)
      throw badRequest('cloud_login_failed', { detail: run.stdout.slice(0, SHOWN_OUTPUT_CHARS) });
    const out = parsed.data;
    const remote = run.remote ?? before;
    if (out.Error) {
      waiting.icloud = {
        remote,
        state: out.State,
        appleId,
        until: Date.now() + PENDING_MINUTES * MS_PER_MINUTE,
      };
      throw icloudError(out.Error);
    }
    if (out.State && out.Option) {
      waiting.icloud = {
        remote,
        state: out.State,
        appleId,
        until: Date.now() + PENDING_MINUTES * MS_PER_MINUTE,
      };
      const ask = ICLOUD_QUESTIONS[out.Option.Name];
      return ask ? ask(out.Option) : { kind: 'code', canSms: false, sentTo: null, phones: [] };
    }
    waiting.icloud = null;
    if (!remote.trust_token) throw badRequest('cloud_login_failed', { detail: 'no trust token' });
    const checked = await check('icloud', remote);
    const expiresAt = new Date(Date.now() + ICLOUD_LOGIN_DAYS * MS_PER_DAY).toISOString();
    await done({ target: 'icloud', remote: checked, account: appleId, expiresAt });
    return null;
  };

  return {
    onedriveStart: async () => {
      waiting.onedrive?.stop();
      waiting.onedrive = null;
      const session = await loginStep(() => rclone.authorize('onedrive'));
      // rclone's start page only forwards to Microsoft; hand out where it forwards to (it is only reachable here).
      const forward = await fetchResponse(session.link, {
        redirect: 'manual',
        timeoutMs: LINK_TIMEOUT_SECONDS * MS_PER_SECOND,
      });
      const url = forward.headers.get('location') ?? '';
      if (!url.startsWith(ONEDRIVE_SIGN_IN)) {
        session.stop();
        throw badRequest('cloud_login_failed', { detail: 'unexpected sign-in address' });
      }
      waiting.onedrive = {
        stop: session.stop,
        port: session.port,
        state: session.state,
        token: session.token,
        until: Date.now() + PENDING_MINUTES * MS_PER_MINUTE,
      };
      return url;
    },

    onedriveFinish: async (pasted) => {
      const pending = fresh(waiting.onedrive);
      if (!pending) throw conflict('cloud_login_not_started');
      const url = URL.canParse(pasted) ? new URL(pasted) : null;
      const fromMicrosoft =
        url?.protocol === 'http:' && LOCAL_NAMES.includes(url.hostname) && url.port === String(pending.port);
      if (!url || !fromMicrosoft) throw badRequest('cloud_onedrive_url_invalid');
      if (url.searchParams.get('error')) throw badRequest('cloud_onedrive_declined');
      if (!url.searchParams.get('code') || url.searchParams.get('state') !== pending.state)
        throw badRequest('cloud_onedrive_url_invalid');
      // Only the code and state go on, and only to rclone's own waiting page in this container.
      const callback = new URL(`http://127.0.0.1:${pending.port}/`);
      callback.searchParams.set('code', url.searchParams.get('code') ?? '');
      callback.searchParams.set('state', pending.state);
      await knock(callback.href, TOKEN_WAIT_SECONDS * MS_PER_SECOND);
      const tokenText = await loginStep(() => withTimeout(pending.token, TOKEN_WAIT_SECONDS * MS_PER_SECOND));
      waiting.onedrive = null;
      const token = tokenSchema.parse(JSON.parse(tokenText));
      const drive = driveSchema.parse(
        await fetchJson(GRAPH_DRIVE, { headers: { authorization: `Bearer ${token.access_token}` } }),
      );
      const remote = await check('onedrive', {
        type: 'onedrive',
        token: tokenText,
        drive_id: drive.id,
        drive_type: drive.driveType,
      });
      return { remote, account: drive.owner?.user?.displayName ?? null };
    },

    icloudStart: async (appleId, password) => {
      waiting.icloud = null;
      const saved = store.remote('icloud')?.password;
      const obscured = password ? await rclone.obscure(password) : saved;
      if (!obscured) throw badRequest('cloud_icloud_password_needed');
      const remote: RemoteConfig = { type: 'iclouddrive', apple_id: appleId, password: obscured };
      const signIn = async (): Promise<CloudQuestion | null> => {
        const run = await rclone.run(['config', 'update', 'icloud', '--non-interactive'], {
          remote: { name: 'icloud', config: remote },
          timeoutMs: STEP_TIMEOUT_MINUTES * MS_PER_MINUTE,
        });
        return icloudStep(run, appleId, remote);
      };
      try {
        return await signIn();
      } catch (err) {
        if (!(err instanceof AppError && err.code === ICLOUD_REFUSED)) throw err;
        await sleep(REFUSAL_RETRY_SECONDS * MS_PER_SECOND);
        return signIn();
      }
    },

    icloudAnswer: async (answer) => {
      const pending = fresh(waiting.icloud);
      if (!pending) throw conflict('cloud_login_not_started');
      const run = await rclone.run(
        [
          'config',
          'update',
          'icloud',
          '--continue',
          '--state',
          pending.state,
          '--result',
          answer,
          '--non-interactive',
        ],
        {
          remote: { name: 'icloud', config: pending.remote },
          timeoutMs: STEP_TIMEOUT_MINUTES * MS_PER_MINUTE,
        },
      );
      // A wrong code may be typed again: the waiting step stays until it worked or ran out.
      return icloudStep(run, pending.appleId, pending.remote);
    },

    pending: (target) => fresh(waiting[target]) !== null,

    cancel: (target) => {
      if (target === 'onedrive') waiting.onedrive?.stop();
      waiting[target] = null;
    },
  };
}
