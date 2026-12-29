import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { parseObservation, type Observation, type Watch } from './protocol.js';

const eventName = /^([a-zA-Z0-9_-]{1,100})\.json$/;
function directory(path: string, create = false): string {
  if (create && !existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('监听目录不能是链接');
  return path;
}
function read(path: string, limit: number): Buffer {
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || s.size > limit) throw new Error('监听文件不是普通文件或超过大小限制');
  return readFileSync(path);
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export class LocalWatchFiles {
  constructor(private readonly workspace: string) {}
  path(w: Watch): string {
    if (!/^[0-9a-f-]{36}$/.test(w.id)) throw new Error('非法监听编号');
    return join(this.workspace, 'bridge-watches', w.id);
  }
  private home(w: Watch, create = false): string {
    directory(join(this.workspace, 'bridge-watches'), create);
    return directory(this.path(w), create);
  }
  create(w: Watch): void {
    const root = this.home(w, true);
    if (w.mode === 'push') directory(join(root, 'inbox'), true);
  }
  digest(w: Watch): string {
    return hash(read(join(this.home(w), 'main.py'), 65536));
  }
  async check(w: Watch, signal: AbortSignal): Promise<Observation> {
    const root = this.home(w);
    if (w.mode === 'push') {
      const inbox = directory(join(root, 'inbox'));
      const file = readdirSync(inbox).filter(name => eventName.test(name)).sort()[0];
      if (!file) return {};
      const value = read(join(inbox, file), 16384);
      return { ...parseObservation(value.toString('utf8'), file.slice(0, -5)), file };
    }
    const program = read(join(root, 'main.py'), 65536);
    if (hash(program) !== w.digest) throw new Error('脚本已改变，需重新激活');
    return parseObservation(await runCheck(root, program, w, signal));
  }
  ack(w: Watch, file: string): void {
    if (eventName.test(file)) unlinkSync(join(directory(join(this.home(w), 'inbox')), file));
  }
  /** Only remove protocol-owned files. Never recurse through assistant-provided paths. */
  cleanup(w: Watch): void {
    const root = this.home(w);
    if (w.mode === 'push') {
      const inbox = directory(join(root, 'inbox'));
      for (const file of readdirSync(inbox)) if (eventName.test(file) && lstatSync(join(inbox,file)).isFile()) unlinkSync(join(inbox,file));
      rmdirSync(inbox);
    } else if (w.digest && existsSync(join(root, 'main.py')) && this.digest(w) === w.digest) unlinkSync(join(root, 'main.py'));
    rmdirSync(root);
  }
}

// Trusted local code only. Execute the verified snapshot, never a caller's command line.
// -I excludes user site, PYTHONPATH and the writable watch directory from imports.
const loader = [
  'import sys, json, io, base64',
  'x=json.load(sys.stdin)',
  'sys.stdin=io.StringIO(json.dumps(x["input"]))',
  'exec(compile(base64.b64decode(x["code"]), "main.py", "exec"), {"__name__":"__main__", "__file__":"main.py"})',
].join('\n');
// Never let the Windows executable search resolve python.exe from a watch directory.
function interpreter(win: boolean): string {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!isAbsolute(dir) || /[\\/](?:WindowsApps|bridge-watches)(?:[\\/]|$)/i.test(dir)) continue;
    const path = join(dir, win ? 'python.exe' : 'python3');
    if (existsSync(path)) return path;
  }
  throw new Error('未找到本机 Python 3');
}
function runCheck(root: string, program: Buffer, w: Watch, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const env: NodeJS.ProcessEnv = {};
    for (const k of ['SystemRoot','WINDIR','PATH','PATHEXT','LOCALAPPDATA','APPDATA','HOME','USERPROFILE','TEMP','TMP','LANG'])
      if (process.env[k]) env[k] = process.env[k];
    const child = spawn(interpreter(win), ['-I', '-B', '-X', 'utf8', '-c', loader], {
      cwd: root, env, windowsHide: true, detached: !win, shell: false, stdio: ['pipe','pipe','pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0, failure: string | undefined;
    const stop = (reason: string) => {
      if (failure) return;
      failure = reason;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        return;
      }
      if (win) {
        const killer = spawn(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
        killer.on('exit', code => { if (code) child.kill(); });
      } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); } }
    };
    const abort = () => stop('监听已取消');
    const timer = setTimeout(() => stop('检查超时'), 30000);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.on('error', () => { failure = '无法启动本机 Python'; });
    child.stdin.on('error', () => stop('无法传递监听进度'));
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 32768) stop('输出超过 32 KiB');
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (failure || code !== 0) reject(new Error(failure ?? '检查进程异常退出 ' + code));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(JSON.stringify({ code: program.toString('base64'), input: { watchId: w.id, state: w.state ?? null, createdAt: new Date(w.created).toISOString() } }));
  });
}
