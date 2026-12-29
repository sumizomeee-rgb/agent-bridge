import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexLogin } from '../src/agents/codex-login.js';
import type { JsonRpcClient } from '../src/agents/process.js';
import { readOnlyRuntime } from '../src/agents/readonly.js';

test('ordinary ChatGPT profiles attach in memory, follow renewal and reject changes of account', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bridge-login-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const path = join(home, 'auth.json');
  const write = (account: string, seq: number) => {
    const token = 'test.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 7200, seq })).toString('base64url') + '.test';
    writeFileSync(path, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, account_id: account, refresh_token: 'fake-only' } }));
    return token;
  };
  const first = write('a', 1);
  const runtime = readOnlyRuntime('codex', { CODEX_HOME: home });
  t.after(runtime.cleanup);
  assert.equal(existsSync(join(runtime.env.CODEX_HOME!, 'auth.json')), false);
  const login = runtime.login!;
  const sent: any[] = [];
  const rpc = {
    request: async (method: string, args: any) => { sent.push({ method, args }); return { type: args.type }; },
    transport: { write: (message: unknown) => sent.push(message) },
  } as unknown as JsonRpcClient;
  await login.attach(rpc);
  assert.deepEqual(sent[0], { method: 'account/login/start', args: { type: 'chatgptAuthTokens', accessToken: first, chatgptAccountId: 'a' } });
  const second = write('a', 2);
  const refresh = { id: 9, method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized', previousAccountId: 'a' } };
  assert(login.handle(rpc, refresh));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent[1], { id: 9, result: { accessToken: second, chatgptAccountId: 'a' } });
  write('b', 3);
  login.handle(rpc, refresh);
  await new Promise(resolve => setImmediate(resolve));
  assert(sent[2].error);
  await assert.rejects(login.attach(rpc));
  writeFileSync(path, JSON.stringify({ OPENAI_API_KEY: 'fixture' }));
  assert.equal(CodexLogin.open(path), undefined);
  rmSync(path);
  assert.equal(CodexLogin.open(path), undefined);
  await assert.rejects(login.attach(rpc));
});
