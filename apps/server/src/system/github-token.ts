import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { GithubTokenState } from '@mornihosting/shared';
import type { AppContext } from '../context.js';

/**
 * The GitHub token for the private repository. It comes from MH_GITHUB_TOKEN in the .env or from the admin
 * area; one entered in the admin area wins. That one is kept sealed in the settings and also dropped into the
 * data volume (update/github-token, only readable by the panel's user), where the guard and update.sh (root
 * on the machine) pick it up within a minute, move it into the .env and delete the file – so `git pull`
 * uses it too. The token is never handed out again.
 */

const SETTING = 'github';
/** Picked up by scripts/github-token.sh take. */
const HANDOFF = 'github-token';
/** Only the panel's user may read the token file (root can anyway). */
const OWNER_ONLY = 0o600;
const RANDOM_BYTES = 6;
/** GitHub names the end of a token in this header of every answer: "2026-12-25 00:00:00 UTC". */
export const EXPIRY_HEADER = 'github-authentication-token-expiration';

const storedSchema = z.object({
  sealed: z.string(),
  expiresAt: z.string().nullable().optional(),
});
type Stored = z.infer<typeof storedSchema>;

export interface GithubToken {
  /** The token to send along, or null (then GitHub is asked without, which works for a public repository). */
  readonly get: () => string | null;
  readonly state: () => GithubTokenState;
  /** Keeps a token entered in the admin area and hands it to the machine for update.sh. */
  readonly save: (token: string, expiresAt: string | null) => void;
  /** Remembers when GitHub says the token runs out (from any answer). */
  readonly noteExpiry: (header: string | null) => void;
}

/** "2026-12-25 00:00:00 UTC" or "… +0100" as ISO time; anything unreadable is null. */
export function parseExpiry(header: string | null): string | null {
  if (!header) return null;
  const when = new Date(header.trim());
  return Number.isNaN(when.getTime()) ? null : when.toISOString();
}

export function createGithubToken(ctx: AppContext): GithubToken {
  const memory = { envExpiry: null as string | null };
  const stored = (): Stored | null => {
    const parsed = storedSchema.safeParse(ctx.settings.getValue<unknown>(SETTING));
    return parsed.success ? parsed.data : null;
  };
  const fromPanel = (): string | null => {
    const saved = stored();
    if (!saved) return null;
    try {
      return ctx.secrets.decrypt(saved.sealed);
    } catch {
      // Sealed with another MH_SECRET (moved machine): the one from the .env still works.
      return null;
    }
  };

  /** Writes the token for the host side next to update/request.json: temporary file first, then renamed. */
  const handOver = (token: string): void => {
    const dir = path.join(ctx.config.dataDir, 'update');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${HANDOFF}-${randomBytes(RANDOM_BYTES).toString('hex')}`);
    fs.writeFileSync(tmp, `${token}\n`, { mode: OWNER_ONLY });
    fs.renameSync(tmp, path.join(dir, HANDOFF));
  };

  return {
    get: () => fromPanel() ?? ctx.config.githubToken,
    state: () => {
      const panel = fromPanel();
      if (panel) return { set: true, source: 'panel', expiresAt: stored()?.expiresAt ?? null };
      if (ctx.config.githubToken) return { set: true, source: 'env', expiresAt: memory.envExpiry };
      return { set: false, source: null, expiresAt: null };
    },
    save: (token, expiresAt) => {
      ctx.settings.setValue(SETTING, { sealed: ctx.secrets.encrypt(token), expiresAt });
      handOver(token);
    },
    noteExpiry: (header) => {
      const expiresAt = parseExpiry(header);
      const saved = stored();
      if (saved && fromPanel()) {
        if (saved.expiresAt !== expiresAt) ctx.settings.setValue(SETTING, { ...saved, expiresAt });
        return;
      }
      memory.envExpiry = expiresAt;
    },
  };
}
