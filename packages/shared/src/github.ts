import { z } from 'zod';

/**
 * The repository is private: everything that fetches code from GitHub (update check, update.sh, install.sh,
 * the one-line commands for the Proxmox host and the NetBird server) sends a GitHub token along.
 */

/** Where the panel's code lives on GitHub, unless MH_UPDATE_REPO says otherwise. */
const DEFAULT_REPO = 'pmornhart/MorniHosting';
const DEFAULT_BRANCH = 'main';

// A GitHub token: classic "ghp_…" or fine-grained "github_pat_…" – letters, digits and "_" only, so it can go
// into the .env and an HTTP header as it is. "github_pat_11ABCDEFG0abcdefghij" matches; "ghp_abc" (too short),
// "ghp_abc def" and "ghp_x$(id)" do not.
// https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9_%5D%7B20%2C255%7D%24&testString=github_pat_11ABCDEFG0abcdefghij%0Aghp_abc%0Aghp_abc%20def
export const GITHUB_TOKEN_PATTERN = /^[A-Za-z0-9_]{20,255}$/;

export const githubTokenSchema = z.object({
  token: z.string().trim().regex(GITHUB_TOKEN_PATTERN),
});

/** Days before the token runs out from which the panel warns (Discord and the update card). */
export const TOKEN_WARN_DAYS = 14;

/** The GitHub token of the panel: whether one is set, where it comes from and when it runs out. */
export interface GithubTokenState {
  readonly set: boolean;
  /** "panel": entered in the admin area; "env": MH_GITHUB_TOKEN in the .env. */
  readonly source: 'panel' | 'env' | null;
  /** When GitHub stops accepting it (from GitHub's answer), null when it never runs out or is unknown. */
  readonly expiresAt: string | null;
}

/** Why GitHub could not be asked: private repository without token, token refused, or it cannot see the repository. */
export type GithubProblem = 'private' | 'token_invalid' | 'token_no_access';

interface ScriptCommandOptions {
  readonly repo?: string;
  readonly branch?: string;
  /** Run it with sudo (for a NetBird server where you are not root; such scripts need no further files). */
  readonly sudo?: boolean;
}

/**
 * One line to paste into a shell: asks for the GitHub token without showing it, fetches the script from the
 * private repository and runs it from a file. The token goes to curl through a config file descriptor, so it
 * is never on a command line, and the script finds it as GH_TOKEN if it needs more files.
 */
export function scriptCommand(file: string, options: ScriptCommandOptions = {}): string {
  const repo = options.repo ?? DEFAULT_REPO;
  const branch = options.branch ?? DEFAULT_BRANCH;
  const url = `https://api.github.com/repos/${repo}/contents/${file}?ref=${branch}`;
  return [
    `read -rsp 'GitHub-Token: ' GH_TOKEN && echo && export GH_TOKEN`,
    `f="$(mktemp)"`,
    `curl -fsSL -K <([ -z "$GH_TOKEN" ] || printf 'header = "Authorization: Bearer %s"\\n' "$GH_TOKEN") -H 'Accept: application/vnd.github.raw+json' -o "$f" '${url}'`,
    `${options.sudo ? 'sudo ' : ''}bash "$f"`,
  ].join(' && ');
}
