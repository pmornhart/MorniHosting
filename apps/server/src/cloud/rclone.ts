import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { MS_PER_MINUTE, MS_PER_SECOND, sleep } from '../lib/units.js';

/**
 * rclone does the talking to OneDrive and iCloud. Every call gets its own throw-away config file (in the container's
 * /tmp, only readable by the panel) with just the one remote; afterwards rclone's own view of it is read back
 * (`config dump`), because rclone writes refreshed tokens and new cookies into it. The real copy of a remote lives
 * sealed in the panel's settings – never in plain text on the data volume.
 */

export type RemoteConfig = Readonly<Record<string, string>>;

export interface RcloneStats {
  readonly bytes: number;
  readonly totalBytes: number;
}

export interface RunOptions {
  /** The remote the command works on (name = the part before ":" in paths). */
  readonly remote?: { readonly name: string; readonly config: RemoteConfig };
  readonly input?: string;
  readonly onStats?: (stats: RcloneStats) => void;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface RcloneRun {
  /** Exit code; null when it was stopped (timeout, signal). */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The remote as rclone left it (refreshed token, cookies); null if it could not be read back. */
  readonly remote: RemoteConfig | null;
}

export interface AuthorizeSession {
  /** rclone's own start page (http://127.0.0.1:53682/auth?state=…); it forwards to the provider's sign-in. */
  readonly link: string;
  readonly state: string;
  readonly port: number;
  /** The token rclone got (JSON text) once the code came back. */
  readonly token: Promise<string>;
  readonly stop: () => void;
}

export interface Rclone {
  readonly available: () => boolean;
  readonly run: (args: readonly string[], options?: RunOptions) => Promise<RcloneRun>;
  /** rclone's reversible "obscure" form for passwords in its config (read from stdin, never on the command line). */
  readonly obscure: (secret: string) => Promise<string>;
  /** Starts `rclone authorize <backend>`: a small web server on 127.0.0.1 waits for the sign-in's code. */
  readonly authorize: (backend: string) => Promise<AuthorizeSession>;
}

/** Only the panel may read the config files. */
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const DEFAULT_TIMEOUT_MINUTES = 5;
const KILL_GRACE_SECONDS = 5;
const AVAILABLE_CHECK_SECONDS = 10;
const RECHECK_MISSING_MINUTES = 5;
/** Kept of each output stream (enough for rclone's last error lines and a token). */
const KEEP_OUTPUT_CHARS = 64_000;
const AUTH_LINK_SECONDS = 20;
const AUTH_MAX_MINUTES = 15;
/**
 * The line rclone prints for the sign-in: "Please go to the following link: http://127.0.0.1:53682/auth?state=Y4k3".
 * https://regex101.com/?regex=http%3A%2F%2F127%5C.0%5C.0%5C.1%3A%28%5Cd%2B%29%5C%2Fauth%5C%3Fstate%3D%28%5B%5Cw-%5D%2B%29&testString=Please+go+to+the+following+link%3A+http%3A%2F%2F127.0.0.1%3A53682%2Fauth%3Fstate%3DY4k3rmyI1kQc0poZnO4hxw
 */
const AUTH_LINK = /http:\/\/127\.0\.0\.1:(\d+)\/auth\?state=([\w-]+)/;
const TOKEN_START = '--->';
const TOKEN_END = '<---End paste';
const THREE_QUOTES = '"""';

const dumpSchema = z.record(z.string(), z.record(z.string(), z.string()));
const statsLineSchema = z.object({
  stats: z.object({ bytes: z.number(), totalBytes: z.number() }),
});

/** One remote as rclone's config file; values in """…""" so ";", "#" and quotes in tokens and cookies survive. */
export function configFile(name: string, config: RemoteConfig): string {
  const lines = Object.entries(config).map(([key, value]) => {
    if (value.includes(THREE_QUOTES) || value.includes('\n') || value.includes('\r'))
      throw new Error(`rclone: unusable value for ${key}`);
    return `${key} = ${THREE_QUOTES}${value}${THREE_QUOTES}`;
  });
  return `[${name}]\n${lines.join('\n')}\n`;
}

/** The last thing rclone complained about, without timestamps (for the admin area and alerts). */
export function rcloneError(run: Pick<RcloneRun, 'stderr' | 'stdout'>): string {
  const lines = `${run.stderr}\n${run.stdout}`.split('\n').map((line) => line.trim());
  const messages = lines.flatMap((line) => {
    if (line.startsWith('{')) {
      try {
        const parsed = z.object({ level: z.string(), msg: z.string() }).parse(JSON.parse(line));
        return parsed.level === 'error' || parsed.level === 'critical' ? [parsed.msg] : [];
      } catch {
        return [];
      }
    }
    const fatal = line.indexOf('Fatal error:');
    if (fatal >= 0) return [line.slice(fatal + 'Fatal error:'.length).trim()];
    if (line.startsWith('Error:')) return [line.slice('Error:'.length).trim()];
    return line.includes(' ERROR ') ? [line.slice(line.indexOf(' ERROR ') + ' ERROR '.length).trim()] : [];
  });
  const last = messages.at(-1) ?? lines.filter(Boolean).at(-1) ?? 'rclone failed';
  return last.startsWith(':') ? last.slice(1).trim() : last;
}

const keepTail = (text: string): string => text.slice(-KEEP_OUTPUT_CHARS);

/**
 * rclone reads every RCLONE_* variable as a setting (RCLONE_VERSION=v1 even stops it from starting), and the panel's
 * own MH_* variables (MH_SECRET …) are none of its business – both stay out of its environment.
 */
const HIDDEN_ENV_PREFIXES = ['RCLONE_', 'MH_'] as const;
const ownEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      HIDDEN_ENV_PREFIXES.every((prefix) => !name.toUpperCase().startsWith(prefix)),
    ),
  );

export function createRclone(bin: string, cacheDir: string): Rclone {
  const known = { available: null as boolean | null, checkedAt: 0 };

  const tempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-rclone-'));
    fs.chmodSync(dir, PRIVATE_DIR);
    return dir;
  };

  const baseArgs = (configPath: string): string[] => {
    fs.mkdirSync(cacheDir, { recursive: true, mode: PRIVATE_DIR });
    return ['--config', configPath, '--cache-dir', cacheDir, '--ask-password=false'];
  };

  /** Starts rclone and collects its output; `onLine` sees every line of stderr as it comes. */
  const exec = (
    args: readonly string[],
    options: { input?: string; signal?: AbortSignal; timeoutMs?: number; onLine?: (line: string) => void },
  ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...ownEnv(), RCLONE_CONFIG: '' },
      });
      const out = { stdout: '', stderr: '', partial: '', finished: false };
      const stop = (): void => {
        if (out.finished) return;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_SECONDS * MS_PER_SECOND).unref();
      };
      const timer = setTimeout(stop, options.timeoutMs ?? DEFAULT_TIMEOUT_MINUTES * MS_PER_MINUTE);
      options.signal?.addEventListener('abort', stop, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        out.stdout = keepTail(out.stdout + chunk.toString('utf8'));
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        out.stderr = keepTail(out.stderr + text);
        const lines = (out.partial + text).split('\n');
        out.partial = lines.pop() ?? '';
        lines.forEach((line) => options.onLine?.(line));
      });
      child.on('error', (err) => {
        out.stderr = keepTail(`${out.stderr}\nError: ${err.message}`);
      });
      child.on('close', (code) => {
        out.finished = true;
        clearTimeout(timer);
        resolve({ code, stdout: out.stdout, stderr: out.stderr });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input ?? '');
    });

  const readBack = async (configPath: string, name: string): Promise<RemoteConfig | null> => {
    const dump = await exec([...baseArgs(configPath), 'config', 'dump'], {});
    if (dump.code !== 0) return null;
    try {
      return dumpSchema.parse(JSON.parse(dump.stdout))[name] ?? null;
    } catch {
      return null;
    }
  };

  const run: Rclone['run'] = async (args, options = {}) => {
    const dir = tempDir();
    const configPath = path.join(dir, 'rclone.conf');
    try {
      const remote = options.remote;
      fs.writeFileSync(configPath, remote ? configFile(remote.name, remote.config) : '', {
        mode: PRIVATE_FILE,
      });
      const onStats = options.onStats;
      const result = await exec([...baseArgs(configPath), ...args], {
        input: options.input,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        onLine: onStats
          ? (line) => {
              if (!line.startsWith('{')) return;
              try {
                onStats(statsLineSchema.parse(JSON.parse(line)).stats);
              } catch {
                // Not a stats line.
              }
            }
          : undefined,
      });
      const after = remote ? await readBack(configPath, remote.name) : null;
      return { ...result, remote: after };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  /** Resolves with the token text once rclone got it, or fails with rclone's complaint. */
  const tokenOf = async (
    finished: Promise<{ code: number | null; stdout: string; stderr: string }>,
    dir: string,
  ) => {
    const result = await finished;
    fs.rmSync(dir, { recursive: true, force: true });
    const start = result.stdout.indexOf(TOKEN_START);
    const end = result.stdout.indexOf(TOKEN_END);
    if (result.code !== 0 || start < 0 || end < start) throw new Error(rcloneError(result));
    return result.stdout.slice(start + TOKEN_START.length, end).trim();
  };
  /** Nobody may wait for the token (sign-in given up): an unhandled rejection must not end the panel. */
  const quietly = async (promise: Promise<unknown>): Promise<void> => {
    try {
      await promise;
    } catch {
      // Reported to whoever awaits it.
    }
  };

  const authorize: Rclone['authorize'] = async (backend) => {
    const dir = tempDir();
    const configPath = path.join(dir, 'rclone.conf');
    fs.writeFileSync(configPath, '', { mode: PRIVATE_FILE });
    const controller = new AbortController();
    const link = { resolve: (match: RegExpExecArray): void => void match };
    const found = new Promise<RegExpExecArray>((resolve) => {
      link.resolve = resolve;
    });
    const finished = exec([...baseArgs(configPath), 'authorize', backend, '--auth-no-open-browser'], {
      signal: controller.signal,
      timeoutMs: AUTH_MAX_MINUTES * MS_PER_MINUTE,
      onLine: (line) => {
        const match = AUTH_LINK.exec(line);
        if (match) link.resolve(match);
      },
    });
    const token = tokenOf(finished, dir);
    void quietly(token);
    const ended = async (): Promise<string> => rcloneError(await finished);
    const late = async (): Promise<string> => {
      await sleep(AUTH_LINK_SECONDS * MS_PER_SECOND);
      return 'rclone did not start the sign-in';
    };
    const first = await Promise.race([found, ended(), late()]);
    if (typeof first === 'string') {
      controller.abort();
      throw new Error(first);
    }
    return {
      link: first[0],
      port: Number(first[1]),
      state: first[2] ?? '',
      token,
      stop: () => controller.abort(),
    };
  };

  return {
    available: () => {
      const recheck =
        known.available === false && Date.now() - known.checkedAt > RECHECK_MISSING_MINUTES * MS_PER_MINUTE;
      if (known.available === null || recheck) {
        const probe = spawnSync(bin, ['version'], {
          env: ownEnv(),
          timeout: AVAILABLE_CHECK_SECONDS * MS_PER_SECOND,
        });
        known.available = probe.status === 0;
        known.checkedAt = Date.now();
      }
      return known.available;
    },
    run,
    obscure: async (secret) => {
      const result = await run(['obscure', '-'], { input: secret });
      if (result.code !== 0) throw new Error(rcloneError(result));
      return result.stdout.trim();
    },
    authorize,
  };
}
