import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { AgentCommand, SessionVisibility } from '../types.js';

export const nativeSessionRuntimeVersion = '0.169.0';
export function nativeAppServerPath(userHome = homedir()): string {
  return join(userHome, '.codex', 'bridge', 'runtime', nativeSessionRuntimeVersion, 'bin', process.platform === 'win32' ? 'codex-app-server.exe' : 'codex-app-server');
}

const installations = new Map<string, Promise<void>>();
const managedCodexCommands = new WeakSet<AgentCommand>();

/** Launch provenance stays local to the process; serialized dispatch data cannot grant it. */
export function isManagedCodexLaunch(command: AgentCommand): boolean {
  return managedCodexCommands.has(command);
}
export async function ensureNativeAppServer(env: NodeJS.ProcessEnv): Promise<void> {
  const user = env.USERPROFILE ?? env.HOME ?? homedir(), path = env.BRIDGE_CODEX_APP_SERVER ?? nativeAppServerPath(user);
  if (existsSync(path)) return;
  if (env.BRIDGE_CODEX_APP_SERVER || process.platform !== 'win32') throw new Error('登记的原生会话运行时不存在。');
  let installation = installations.get(path);
  if (!installation) {
    installation = new Promise<void>((accept, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('../../../scripts/install-native-session-runtime.ps1', import.meta.url)), '-UserDirectory', user, '-Version', nativeSessionRuntimeVersion],
      { windowsHide: true, timeout: 240_000, maxBuffer: 8192 }, (error) => error ? reject(new Error('原生会话运行时安装失败；未回退会暴露会话的旧入口。', { cause: error })) : accept()));
    installations.set(path, installation);
  }
  try { await installation; } finally { installations.delete(path); }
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
