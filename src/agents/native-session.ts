import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { AgentCommand, SessionVisibility } from '../types.js';

export function nativeAppServerPath(userHome = homedir()): string {
  const root = join(userHome, '.codex', 'bridge', 'runtime');
  const binary = process.platform === 'win32' ? 'codex-app-server.exe' : 'codex-app-server';
  // The installer publishes immutable verified directories by atomic rename.
  const versions = existsSync(root) ? readdirSync(root).filter(name => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })) : [];
  const active = versions.find(name => existsSync(join(root, name, 'verified-package.sha256')) &&
    existsSync(join(root, name, 'bin', binary)));
  return join(root, active ?? 'uninstalled', 'bin', binary);
}

const installations = new Map<string, Promise<void>>();
const managedCodexCommands = new WeakSet<AgentCommand>();

/** Launch provenance stays local to the process; serialized dispatch data cannot grant it. */
export function isManagedCodexLaunch(command: AgentCommand): boolean {
  return managedCodexCommands.has(command);
}

function installRuntime(user: string): Promise<void> {
  const pending = installations.get(user);
  if (pending) return pending;
  const script = fileURLToPath(new URL('../../../scripts/install-native-session-runtime.ps1', import.meta.url));
  const installation = new Promise<void>((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-UserDirectory', user],
      { windowsHide: true, timeout: 750_000, maxBuffer: 8192 }, error => {
        if (error) reject(new Error('Codex app-server 安装或更新失败。', { cause: error }));
        else resolve();
      });
  }).finally(() => installations.delete(user));
  installations.set(user, installation);
  return installation;
}

export function startNativeRuntimeUpdates(log: (message: string) => void): void {
  if (process.platform !== 'win32' || process.env.BRIDGE_CODEX_APP_SERVER) return;
  const user = process.env.USERPROFILE ?? process.env.HOME ?? homedir();
  const check = async () => {
    const before = nativeAppServerPath(user);
    await installRuntime(user);
    const after = nativeAppServerPath(user);
    if (before !== after) log('CODEX_RUNTIME_UPDATED ' + after);
  };
  const update = () => void check().catch(error => log('CODEX_RUNTIME_UPDATE_FAILED ' + String(error.cause ?? error).slice(0, 500)));
  update();
  setInterval(update, 24 * 60 * 60 * 1000).unref();
}

export async function ensureNativeAppServer(env: NodeJS.ProcessEnv): Promise<void> {
  const user = env.USERPROFILE ?? env.HOME ?? homedir(), path = env.BRIDGE_CODEX_APP_SERVER ?? nativeAppServerPath(user);
  if (existsSync(path)) return;
  if (env.BRIDGE_CODEX_APP_SERVER || process.platform !== 'win32') throw new Error('登记的原生会话运行时不存在。');
  await installRuntime(user);
}

export function codexSessionLaunch(args: string[], env: NodeJS.ProcessEnv): { command: AgentCommand; args: string[] } {
  const source = env.BRIDGE_SESSION_SOURCE;
  if (source && !['mcp', 'cli'].includes(source)) throw new Error('Invalid Codex session source.');
  const executable = env.BRIDGE_CODEX_APP_SERVER ?? nativeAppServerPath(env.USERPROFILE ?? env.HOME);
  if (!existsSync(executable)) throw new Error('Managed Codex app-server is missing.');
  const sourceArgs = source ? ['--session-source', source === 'mcp' ? 'app-server' : 'cli'] : [];
  const command: AgentCommand = { command: realpathSync(executable), args: [] };
  managedCodexCommands.add(command);
  return { command, args: [...sourceArgs, ...args] };
}

export function nativeSessionEnvironment(env: NodeJS.ProcessEnv, visibility: SessionVisibility): void {
  env.BRIDGE_SESSION_SOURCE = visibility === 'hidden' ? 'mcp' : 'cli';
  env.CLAUDE_CODE_ENTRYPOINT = visibility === 'hidden' ? 'sdk-cli' : 'local-agent';
}

/** Resolve shared transcript links before an isolated configuration is retired. */
export function canonicalizeCodexHistory(env: NodeJS.ProcessEnv, nativeId?: string): void {
  const root = env.CODEX_SQLITE_HOME;
  if (!root || !nativeId || !existsSync(root)) return;
  for (const name of readdirSync(root).filter(n => /^state_\d+\.sqlite$/.test(n))) {
    const db = new DatabaseSync(join(root, name));
    try {
      db.exec('PRAGMA busy_timeout=5000');
      const row = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(nativeId);
      if (!row || typeof row.rollout_path !== 'string' || !existsSync(row.rollout_path)) continue;
      const path = realpathSync(row.rollout_path);
      if (path !== row.rollout_path) db.prepare('UPDATE threads SET rollout_path=? WHERE id=? AND rollout_path=?').run(path, nativeId, row.rollout_path);
    } finally { db.close(); }
  }
}
