#!/usr/bin/env node
/**
 * A stand-in for rclone in tests: OneDrive and iCloud are folders under $FAKE_RCLONE_ROOT/<remote>/. It speaks the
 * parts of rclone the panel uses, with the same output: `authorize` (a waiting page on 127.0.0.1, the token between
 * "--->" and "<---End paste"), `config update --non-interactive/--continue` (iCloud with a code from the iPhone),
 * `config dump`, `copyto` (JSON stats lines; OneDrive refreshes its token like the real one), `deletefile`, `mkdir`,
 * `about --json`, `obscure -`. A file "$FAKE_RCLONE_ROOT/fail-<remote>" makes uploads to that remote fail with its text.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = process.env.FAKE_RCLONE_ROOT ?? '/tmp/fake-rclone';
const APPLE_PASSWORD = 'richtig-geheim';
const APPLE_CODE = '123456';
const SMS_CODE = '654321';
const ONEDRIVE_CODE = 'good-code';
const QUOTES = '"""';

// Like the real one, rclone would take RCLONE_* variables as settings; the panel's MH_* secrets must not reach it.
const leaked = Object.keys(process.env).filter(
  (name) => (name.startsWith('RCLONE_') && name !== 'RCLONE_CONFIG') || name.startsWith('MH_'),
);
if (leaked.length) {
  process.stderr.write(`CRITICAL: environment leaked into rclone: ${leaked.join(', ')}\n`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const flags = new Map();
const words = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg.startsWith('--')) {
    const [name, inline] = arg.slice(2).split('=');
    const takesValue = [
      'config',
      'cache-dir',
      'state',
      'result',
      'stats',
      'stats-log-level',
      'retries',
      'low-level-retries',
      'bwlimit',
    ].includes(name);
    flags.set(name, inline ?? (takesValue ? argv[(i += 1)] : 'true'));
  } else words.push(arg);
}
const configPath = flags.get('config');

const readConfig = () => {
  const sections = {};
  let current = null;
  const text = configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  for (const line of text.split('\n')) {
    if (line.startsWith('[') && line.endsWith(']')) {
      current = line.slice(1, -1);
      sections[current] = {};
    } else if (current && line.includes(' = ')) {
      const at = line.indexOf(' = ');
      let value = line.slice(at + 3);
      if (value.startsWith(QUOTES) && value.endsWith(QUOTES)) value = value.slice(3, -3);
      sections[current][line.slice(0, at)] = value;
    }
  }
  return sections;
};
const writeConfig = (sections) => {
  const text = Object.entries(sections)
    .map(
      ([name, values]) =>
        `[${name}]\n${Object.entries(values)
          .map(([k, v]) => `${k} = ${QUOTES}${v}${QUOTES}`)
          .join('\n')}\n`,
    )
    .join('\n');
  fs.writeFileSync(configPath, text);
};
const fail = (message) => {
  process.stderr.write(`2026/12/14 15:00:00 ERROR : ${message}\nError: ${message}\n`);
  process.exit(1);
};
const where = (spec) => {
  const colon = spec.indexOf(':');
  if (colon < 0) return { local: spec };
  const remote = spec.slice(0, colon);
  return { remote, file: path.join(ROOT, remote, spec.slice(colon + 1)) };
};
const out = (value) => process.stdout.write(`${JSON.stringify(value, null, '\t')}\n`);
const reveal = (obscured) => Buffer.from(obscured.replace(/^obs:/, ''), 'base64').toString('utf8');

const [command, ...rest] = words;

if (command === 'version') {
  process.stdout.write('rclone v1.76.0-fake\n');
} else if (command === 'obscure') {
  process.stdout.write(`obs:${Buffer.from(fs.readFileSync(0, 'utf8')).toString('base64')}\n`);
} else if (command === 'config' && rest[0] === 'dump') {
  process.stdout.write(`${JSON.stringify(readConfig())}\n`);
} else if (command === 'config' && rest[0] === 'update') {
  const name = rest[1];
  const sections = readConfig();
  const remote = sections[name];
  const state = flags.get('continue') ? flags.get('state') : '';
  const result = flags.get('result') ?? '';
  const done = () => {
    remote.trust_token = 'trust-1';
    remote.cookies = 'X-APPLE-WEBAUTH-TOKEN=abc; Path=/; HttpOnly';
    delete remote._auth_session;
    writeConfig(sections);
    out({ State: '', Option: null, Error: '', Result: '' });
  };
  if (state === '') {
    // "<times> <code>" in apple-refuses: Apple turns down the first step that many times, as rclone 1.76 prints it.
    const refusals = path.join(ROOT, 'apple-refuses');
    const [times, code] = fs.existsSync(refusals)
      ? fs.readFileSync(refusals, 'utf8').trim().split(' ')
      : ['0'];
    if (Number(times) > 0) {
      fs.writeFileSync(refusals, `${Number(times) - 1} ${code}`);
      fail(
        `authSRPInit: HTTP error 400 (400 ) returned body: "{\\n  \\"iteration\\" : 0,\\n  \\"serviceErrors\\" : [ {\\n    \\"code\\" : \\"${code}\\",\\n    \\"suppressDismissal\\" : false\\n  } ]\\n}"`,
      );
    }
    if (reveal(remote.password) !== APPLE_PASSWORD)
      fail('authSRPComplete: sign in failed: incorrect username or password');
    remote._auth_session = '{"scnt":"x"}';
    writeConfig(sections);
    out({
      State: '2fa_do',
      Option: {
        Name: 'config_2fa',
        Help: "Two-factor authentication: enter your 2FA code or type 'sms' for a text message",
      },
      Error: '',
      Result: '',
    });
  } else if (state === '2fa_do' && result === 'sms') {
    out({
      State: '2fa_sms_1_sms',
      Option: { Name: 'config_2fa_sms', Help: 'Enter the verification code sent to •••• •• 42' },
      Error: '',
      Result: '',
    });
  } else if (
    (state === '2fa_do' && result === APPLE_CODE) ||
    (state === '2fa_sms_1_sms' && result === SMS_CODE)
  ) {
    done();
  } else {
    fail('validate2FACode: incorrect verification code');
  }
} else if (command === 'mkdir') {
  const target = where(rest[0]);
  const remote = readConfig()[target.remote];
  if (!remote) fail(`didn't find section in config file ("${target.remote}")`);
  fs.mkdirSync(target.file, { recursive: true });
} else if (command === 'about') {
  out({ total: 5_000_000_000, used: 1_000_000_000, free: 4_000_000_000 });
} else if (command === 'deletefile') {
  const target = where(rest[0]);
  if (!fs.existsSync(target.file)) fail('object not found');
  fs.rmSync(target.file);
} else if (command === 'copyto') {
  const from = where(rest[0]);
  const to = where(rest[1]);
  const remoteName = to.remote ?? from.remote;
  const failFile = path.join(ROOT, `fail-${remoteName}`);
  if (fs.existsSync(failFile)) fail(fs.readFileSync(failFile, 'utf8').trim());
  const source = from.local ?? from.file;
  if (!fs.existsSync(source)) fail('object not found');
  const size = fs.statSync(source).size;
  process.stderr.write(
    `${JSON.stringify({ level: 'notice', msg: 'stats', stats: { bytes: Math.floor(size / 2), totalBytes: size } })}\n`,
  );
  const target = to.local ?? to.file;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  process.stderr.write(
    `${JSON.stringify({ level: 'notice', msg: 'stats', stats: { bytes: size, totalBytes: size } })}\n`,
  );
  fs.appendFileSync(path.join(ROOT, 'calls.log'), `${argv.join(' ')}\n`);
  const sections = readConfig();
  const remote = sections[remoteName];
  if (remote?.type === 'onedrive') {
    const token = JSON.parse(remote.token);
    token.access_token = `${token.access_token}-r`;
    remote.token = JSON.stringify(token);
    writeConfig(sections);
  }
} else if (command === 'authorize') {
  const state = 'fakeState123';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const port = server.address().port;
    if (url.pathname === '/auth') {
      const redirect = `http://localhost:${port}/`;
      res.writeHead(307, {
        location: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=fake&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&state=${state}`,
      });
      res.end();
      return;
    }
    res.end('done');
    server.close();
    if (url.searchParams.get('state') !== state)
      fail("config failed to refresh token: Error: Auth state doesn't match");
    if (url.searchParams.get('code') !== ONEDRIVE_CODE)
      fail('config failed to refresh token: oauth2: "invalid_grant"');
    process.stdout.write(
      `Paste the following into your remote machine --->\n${JSON.stringify({ access_token: 'at-1', token_type: 'Bearer', refresh_token: 'rt-1', expiry: '2026-12-14T16:00:00Z' })}\n<---End paste\n`,
    );
    process.exit(0);
  });
  server.listen(0, '127.0.0.1', () => {
    process.stderr.write(
      `2026/12/14 15:00:00 NOTICE: Please go to the following link: http://127.0.0.1:${server.address().port}/auth?state=${state}\n`,
    );
    process.stderr.write('2026/12/14 15:00:00 NOTICE: Waiting for code...\n');
  });
} else {
  fail(`unknown command ${command}`);
}
