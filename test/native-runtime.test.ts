import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeAppServerPath, ensureNativeAppServer, codexSessionLaunch } from '../src/agents/native-session.js';

test('runtime selection follows verified releases without changing an existing launch or explicit override', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bridge-runtime-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { USERPROFILE: home, BRIDGE_SESSION_SOURCE: 'mcp' };
  const add = (version: string, verified = true) => {
    const dir = join(home, '.codex', 'bridge', 'runtime', version);
    mkdirSync(join(dir, 'bin'), { recursive: true });
    if (verified) writeFileSync(join(dir, 'verified-package.sha256'), 'a'.repeat(64));
    const exe = join(dir, 'bin', process.platform === 'win32' ? 'codex-app-server.exe' : 'codex-app-server');
    writeFileSync(exe, '');
    return exe;
  };
  const previous = add('0.99.0');
  add('0.101.0', false);
  add('0.102.0-beta');
  add('.stage-123');
  await ensureNativeAppServer(env);
  const launch = codexSessionLaunch([], env);
  assert.equal(nativeAppServerPath(home), previous);
  const current = add('0.100.0');
  assert.equal(nativeAppServerPath(home), current);
  assert.deepEqual(launch.args, ['--session-source', 'app-server']);
  assert.equal(launch.command.command, codexSessionLaunch([], { ...env, BRIDGE_CODEX_APP_SERVER: previous }).command.command);
  assert.notEqual(launch.command.command, codexSessionLaunch([], env).command.command);
  rmSync(current);
  assert.equal(nativeAppServerPath(home), previous);
});
