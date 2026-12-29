import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { codexSessionLaunch } from './native-session.js';
import { isObject, JsonLineProcess, JsonRpcClient, type JsonObject } from './process.js';

interface Login { accessToken: string; chatgptAccountId: string; expires: number }
const unavailable = () => new Error('本机 Codex 登录已改变或无法续期，请检查 ChatGPT 登录。');

function readLogin(path: string): Login | undefined {
  if (!existsSync(path)) return;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data.auth_mode !== 'chatgpt' || data.OPENAI_API_KEY) return;
    const { access_token: accessToken, account_id: chatgptAccountId } = data.tokens;
    const { exp } = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
    if (!Number.isFinite(exp) || typeof chatgptAccountId !== 'string' || !chatgptAccountId) throw unavailable();
    return { accessToken, chatgptAccountId, expires: exp * 1000 };
  } catch { throw unavailable(); }
}

// Only the native client in the original profile may rotate its refresh token.
// No thread, tools, browser login or bridge-managed OAuth HTTP requests.
async function renew(path: string, previous: string): Promise<void> {
  const home = dirname(path);
  const env = { ...process.env, CODEX_HOME: home };
  const launch = codexSessionLaunch(['--listen', 'stdio://'], env);
  const rpc = new JsonRpcClient(new JsonLineProcess(launch.command, launch.args, home, env));
  try {
    await rpc.request('initialize', { clientInfo: { name: 'bridge_login', version: '1' } }, 2500);
    rpc.notify('initialized');
    // Initialization may already have renewed an expired login. Don't rotate twice.
    await rpc.request('getAuthStatus', { includeToken: false, refreshToken: false }, 4000);
    if (readLogin(path)?.accessToken === previous) {
      await rpc.request('getAuthStatus', { includeToken: false, refreshToken: true }, 4000);
    }
  } finally {
    rpc.close();
    await rpc.transport.stop(true);
  }
}

const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');
const pending = new Map<string, Promise<void>>();
export class CodexLogin {
  private previous?: string;
  private constructor(private readonly path: string, private readonly account: string) {}

  static open(path: string): CodexLogin | undefined {
    const login = readLogin(path);
    if (login) return new CodexLogin(path, login.chatgptAccountId);
  }

  private current(): Login {
    const login = readLogin(this.path);
    if (login?.chatgptAccountId !== this.account) throw unavailable();
    return login;
  }

  private async tokens(force: boolean) {
    let login = this.current();
    if (login.expires <= Date.now() + 60000 || (force && fingerprint(login.accessToken) === this.previous)) {
      let task = pending.get(this.path);
      if (!task) {
        task = renew(this.path, login.accessToken).finally(() => pending.delete(this.path));
        pending.set(this.path, task);
      }
      await task;
      login = this.current();
    }
    if (login.expires <= Date.now() || (force && fingerprint(login.accessToken) === this.previous)) throw unavailable();
    this.previous = fingerprint(login.accessToken);
    return { accessToken: login.accessToken, chatgptAccountId: login.chatgptAccountId };
  }

  async attach(rpc: JsonRpcClient): Promise<void> {
    try {
      const result = await rpc.request('account/login/start', { type: 'chatgptAuthTokens', ...await this.tokens(false) }, 10000);
      if (result.type !== 'chatgptAuthTokens') throw unavailable();
    } catch { throw unavailable(); }
  }

  handle(rpc: JsonRpcClient, message: JsonObject): boolean {
    if (message.method !== 'account/chatgptAuthTokens/refresh' || !('id' in message)) return false;
    const params = message.params;
    const valid = isObject(params) && params.reason === 'unauthorized' &&
      (params.previousAccountId == null || params.previousAccountId === this.account);
    const result = valid ? this.tokens(true) : Promise.reject(unavailable());
    void result.then(tokens => rpc.transport.write({ id: message.id, result: tokens }),
      () => rpc.transport.write({ id: message.id, error: { code: -32000, message: 'Codex login unavailable' } }))
      .catch(() => { /* Transport already closed. */ });
    return true;
  }
}
