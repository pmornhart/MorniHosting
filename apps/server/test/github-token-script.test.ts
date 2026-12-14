import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const SCRIPT = path.resolve(import.meta.dirname, '../../../scripts/github-token.sh');
/** The fake programs must be runnable. */
const EXECUTABLE = 0o755;
const TOKEN = 'github_pat_11SCRIPTTOKEN0000000000000';
const NEWER = 'github_pat_11NEWERTOKEN00000000000000';

/** git that writes down how it was called: its arguments and the config it got through the environment. */
const FAKE_GIT = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "git version \${FAKE_GIT_VERSION:-2.39.5}"; exit 0; fi
{
  printf 'args=%s\\n' "$*"
  printf 'count=%s\\n' "\${GIT_CONFIG_COUNT:-}"
  printf 'key=%s\\n' "\${GIT_CONFIG_KEY_0:-}"
  printf 'value=%s\\n' "\${GIT_CONFIG_VALUE_0:-}"
  printf 'prompt=%s\\n' "\${GIT_TERMINAL_PROMPT:-}"
} >"$FAKE_DIR/git-call"
`;

describe('scripts/github-token.sh: the token on the machine (private repository)', () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  const file = (name: string) => path.join(root, name);
  const read = (name: string) => fs.readFileSync(file(name), 'utf8');
  const script = (...args: string[]) => run('bash', [SCRIPT, ...args], { env });
  const handOver = (content: string) => {
    fs.mkdirSync(file('volume/update'), { recursive: true });
    fs.writeFileSync(file('volume/update/github-token'), content);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-github-token-'));
    fs.mkdirSync(file('bin'));
    fs.writeFileSync(file('bin/git'), FAKE_GIT, { mode: EXECUTABLE });
    fs.writeFileSync(file('.env'), 'MH_SECRET=abc\nMH_GITHUB_TOKEN=\nTZ=Europe/Berlin\n');
    env = { PATH: `${file('bin')}:${process.env.PATH ?? ''}`, FAKE_DIR: root };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('takes a token entered in the panel into the .env and removes the file', async () => {
    handOver(`${TOKEN}\n`);
    const { stdout } = await script('take', file('volume'), file('.env'));
    expect(stdout).toContain('übernommen');
    expect(read('.env')).toBe(`MH_SECRET=abc\nMH_GITHUB_TOKEN=${TOKEN}\nTZ=Europe/Berlin\n`);
    expect(fs.existsSync(file('volume/update/github-token'))).toBe(false);
    // A newer one replaces it, the rest of the .env stays.
    handOver(NEWER);
    await script('take', file('volume'), file('.env'));
    expect(read('.env')).toBe(`MH_SECRET=abc\nMH_GITHUB_TOKEN=${NEWER}\nTZ=Europe/Berlin\n`);
  });

  it('never writes anything but a token into the .env and never follows a link', async () => {
    handOver('ghp_x\nMH_SECRET=geklaut');
    await script('take', file('volume'), file('.env'));
    handOver('github_pat_11AAAA$(touch /tmp/x)AAAAAAAAAA');
    await script('take', file('volume'), file('.env'));
    expect(read('.env')).toContain('MH_GITHUB_TOKEN=\n');
    expect(read('.env')).not.toContain('geklaut');
    fs.writeFileSync(file('secret'), `${TOKEN}\n`);
    fs.symlinkSync(file('secret'), file('volume/update/github-token'));
    await script('take', file('volume'), file('.env'));
    expect(read('.env')).toContain('MH_GITHUB_TOKEN=\n');
  });

  it('appends the token when the .env has no line for it yet', async () => {
    fs.writeFileSync(file('.env'), 'MH_SECRET=abc');
    await run('bash', [SCRIPT, 'save', file('.env')], { env: { ...env, GH_TOKEN: TOKEN } });
    expect(read('.env')).toBe(`MH_SECRET=abc\nMH_GITHUB_TOKEN=${TOKEN}\n`);
  });

  it('gives git the token through the environment, never on its command line', async () => {
    fs.writeFileSync(file('.env'), `MH_GITHUB_TOKEN=${TOKEN}\n`);
    await script('git', file('.env'), 'pull', '--ff-only');
    const call = read('git-call');
    expect(call).toContain('args=pull --ff-only');
    expect(call).not.toContain(`args=${TOKEN}`);
    expect(call.split('\n')[0]).not.toContain(TOKEN);
    expect(call).toContain('count=1');
    expect(call).toContain('key=http.https://github.com/.extraheader');
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    expect(call).toContain(`value=AUTHORIZATION: basic ${basic}`);
    expect(call).toContain('prompt=0');
  });

  it('without a token git runs as before, but never waits for a password', async () => {
    await script('git', file('.env'), 'pull');
    const call = read('git-call');
    expect(call).toContain('args=pull');
    expect(call).toContain('count=\n');
    expect(call).toContain('prompt=0');
  });
});
