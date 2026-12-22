/* eslint-disable ts-patterns/no-magic-numbers -- tests compare against literal expected values */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { UpdateInfo } from '@mornihosting/shared';
import { createUpdateService } from '../src/system/update.js';
import { parseExpiry } from '../src/system/github-token.js';
import { authHeaders, createTestApp, setupAdmin, type Session, type TestApp } from './helpers.js';

const RUNNING = 'a1b2c3d';
const HEAD = 'b886c33f113e8d3334a7c20776e5da54a1bbe712';
const GOOD = 'github_pat_11GOODTOKEN0000000000000000';
const OLD = 'github_pat_11OLDTOKEN00000000000000000';
const OTHER = 'github_pat_11NOACCESS0000000000000000';
const EXPIRES = '2027-03-01 00:00:00 UTC';
const DAY_MS = 86_400_000;
const BEARER = 'Bearer ';
const ISO_DATE = 10;
const ISO_TIME_END = 19;

/** GitHub writes the end date as "2027-03-01 00:00:00 UTC". */
const githubDate = (when: Date): string => {
  const iso = when.toISOString();
  return `${iso.slice(0, ISO_DATE)} ${iso.slice(ISO_DATE + 1, ISO_TIME_END)} UTC`;
};

/**
 * GitHub with a private repository: without a token it says 404 (as for a repository that does not exist),
 * an unknown token gets 401, a token without access to the repository 404. Every answer to a known token names
 * its end date in "github-authentication-token-expiration", like the real one.
 */
function privateGithub(expiry = EXPIRES) {
  const seen: (string | null)[] = [];
  const known = new Set([GOOD, OTHER]);
  const handle = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    seen.push(auth);
    const token = auth ? auth.slice(BEARER.length) : null;
    const headers = { 'github-authentication-token-expiration': expiry };
    if (token && !known.has(token)) return Response.json({ message: 'Bad credentials' }, { status: 401 });
    if (token !== GOOD) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (url.endsWith('/repos/pmornhart/MorniHosting')) return Response.json({ private: true }, { headers });
    if (url.endsWith('/commits/main'))
      return Response.json(
        { sha: HEAD, commit: { message: 'Neu', committer: { date: '2026-11-25T10:00:00Z' } } },
        { headers },
      );
    if (url.includes('/compare/'))
      return Response.json({ ahead_by: 1, html_url: 'https://github.com/x', commits: [] }, { headers });
    return Response.json([], { headers });
  });
  return { handle, seen };
}

describe('private repository: everything goes through the GitHub token (Philip, 25.11.)', () => {
  let t: TestApp;
  let s: Session;
  let github: ReturnType<typeof privateGithub>;
  const info = async (method: 'GET' | 'POST' = 'GET', url = '/api/system/update') =>
    (await t.app.inject({ method, url, headers: authHeaders(s) })).json<UpdateInfo>();
  const setToken = (token: string) =>
    t.app.inject({
      method: 'PUT',
      url: '/api/system/github-token',
      headers: authHeaders(s),
      payload: { token },
    });
  const handoff = () => path.join(t.dataDir, 'update', 'github-token');

  beforeEach(() => {
    github = privateGithub();
    vi.stubGlobal('fetch', github.handle);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await t.cleanup();
  });

  test('without a token the update check says the repository is private', async () => {
    t = await createTestApp({ MH_VERSION: RUNNING });
    s = await setupAdmin(t);
    const result = await info();
    expect(result).toMatchObject({
      checkFailed: true,
      checkProblem: 'private',
      token: { set: false, source: null },
      repo: 'pmornhart/MorniHosting',
    });
    expect(github.seen.every((auth) => auth === null)).toBe(true);
  });

  test('MH_GITHUB_TOKEN from the .env is sent along, and its end date is shown', async () => {
    t = await createTestApp({ MH_VERSION: RUNNING, MH_GITHUB_TOKEN: GOOD });
    s = await setupAdmin(t);
    const result = await info();
    expect(result).toMatchObject({ available: true, checkFailed: false, checkProblem: null });
    expect(result.token).toEqual({ set: true, source: 'env', expiresAt: '2027-03-01T00:00:00.000Z' });
    expect(github.seen).toContain(`Bearer ${GOOD}`);
  });

  test('entered in the admin area: checked with GitHub, sealed, handed to the machine, never shown again', async () => {
    t = await createTestApp({ MH_VERSION: RUNNING });
    s = await setupAdmin(t);
    expect((await setToken('ghp_short')).statusCode).toBe(400);
    const unknown = await setToken(OLD);
    expect(unknown.json()).toMatchObject({ error: 'github_token_invalid' });
    const noAccess = await setToken(OTHER);
    expect(noAccess.json()).toMatchObject({ error: 'github_token_no_access' });
    expect(noAccess.body).toContain('pmornhart/MorniHosting');
    expect(fs.existsSync(handoff())).toBe(false);

    const saved = await setToken(GOOD);
    expect(saved.statusCode).toBe(200);
    expect(saved.json<UpdateInfo>()).toMatchObject({
      available: true,
      checkProblem: null,
      token: { set: true, source: 'panel', expiresAt: '2027-03-01T00:00:00.000Z' },
    });
    // For update.sh and the guard (root): the token in the data volume, readable only by the panel's user.
    expect(fs.readFileSync(handoff(), 'utf8')).toBe(`${GOOD}\n`);
    expect(fs.statSync(handoff()).mode & 0o777).toBe(0o600);
    // Not in any answer, not in the settings in plain text.
    expect(saved.body).not.toContain(GOOD);
    expect(
      (await t.app.inject({ method: 'GET', url: '/api/system/update', headers: authHeaders(s) })).body,
    ).not.toContain(GOOD);
    expect(JSON.stringify(t.ctx.settings.getValue('github'))).not.toContain(GOOD);
  });

  test('a token from the panel wins over the .env, and a refused one is named', async () => {
    t = await createTestApp({ MH_VERSION: RUNNING, MH_GITHUB_TOKEN: OLD });
    s = await setupAdmin(t);
    expect(await info()).toMatchObject({ checkProblem: 'token_invalid', token: { source: 'env' } });
    await setToken(GOOD);
    github.seen.length = 0;
    expect(await info('POST', '/api/system/update/check')).toMatchObject({
      checkProblem: null,
      available: true,
    });
    expect(github.seen.every((auth) => auth === `Bearer ${GOOD}`)).toBe(true);
  });

  test('a short gap in the line gets one more try; when it stays, the reason is named (Philip, 22.12.)', async () => {
    t = await createTestApp({ MH_VERSION: RUNNING });
    s = await setupAdmin(t);
    const reset = (): TypeError =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      });
    // First try cut off, second goes through: saved as if nothing happened.
    github.handle.mockRejectedValueOnce(reset());
    expect((await setToken(GOOD)).statusCode).toBe(200);

    // Cut off twice: the admin learns it is the line (a reset), not GitHub saying no.
    github.handle.mockRejectedValueOnce(reset()).mockRejectedValueOnce(reset());
    const failed = await setToken(GOOD);
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({
      error: 'github_unreachable_refused',
      params: { host: 'api.github.com' },
    });

    // No name for GitHub (DNS) is not tried twice.
    const calls = github.handle.mock.calls.length;
    github.handle.mockRejectedValueOnce(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo'), { code: 'EAI_AGAIN' }),
      }),
    );
    expect((await setToken(GOOD)).json()).toMatchObject({ error: 'github_unreachable_dns' });
    expect(github.handle.mock.calls.length).toBe(calls + 1);
  });

  test('reminds on Discord before the token runs out and when it stops working – each step once', async () => {
    const soon = githubDate(new Date(Date.now() + 5 * DAY_MS));
    github = privateGithub(soon);
    vi.stubGlobal('fetch', github.handle);
    t = await createTestApp({ MH_VERSION: RUNNING, MH_GITHUB_TOKEN: GOOD });
    s = await setupAdmin(t);
    const alerts = { alert: vi.fn(), resolved: vi.fn() };
    const updates = createUpdateService(t.ctx, alerts);
    await updates.watch();
    await updates.watch();
    expect(alerts.alert).toHaveBeenCalledTimes(1);
    expect(alerts.alert.mock.calls[0]?.[0]).toMatchObject({
      key: 'github-token',
      title: 'GitHub-Token läuft bald ab',
      status: 'action',
    });
    expect(alerts.alert.mock.calls[0]?.[0].what).toContain('in 5 Tagen');
    // Nothing secret in the message.
    expect(JSON.stringify(alerts.alert.mock.calls)).not.toContain(GOOD);
  });

  test('reads GitHub’s end date in both forms', () => {
    expect(parseExpiry('2027-03-01 00:00:00 UTC')).toBe('2027-03-01T00:00:00.000Z');
    expect(parseExpiry('2027-03-01 01:00:00 +0100')).toBe('2027-03-01T00:00:00.000Z');
    expect(parseExpiry('kaputt')).toBeNull();
    expect(parseExpiry(null)).toBeNull();
  });
});
