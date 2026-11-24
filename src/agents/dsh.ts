import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { parseDocument } from 'yaml';
import { selectedEffort, validateAgentEffort } from '../effort.js';
import { join } from 'node:path';
import type { AgentCommand, AgentResult, AgentTurn, SessionVisibility, WorkerAdapter } from '../types.js';
import { abortError, deferred, isObject, JsonLineProcess, processStopFailure, retireCompletedTurn, safeError } from './process.js';

type ProcessFactory = (command: AgentCommand, args: string[], cwd: string, env: NodeJS.ProcessEnv) => JsonLineProcess;
const exec = promisify(execFile);

export function dshSessionOverlay(home: string): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, 'session.json');
  writeFileSync(path, JSON.stringify([{ id: 'session-persistence-jsonl', config: { root: join(home, 'sessions') } }]));
  return path;
}

export class DshAdapter implements WorkerAdapter {
  private readonly active = new Map<string, { process: JsonLineProcess; completed: boolean }>();
  private closed = false;

  constructor(private readonly command: AgentCommand, private readonly env: NodeJS.ProcessEnv,
    private readonly factory: ProcessFactory, private readonly sessionHome?: (id: string) => string,
    private readonly visibility: SessionVisibility = 'hidden') {}

  async run(turn: AgentTurn<'dsh'>): Promise<AgentResult> {
    const { id, cwd, nativeId } = turn.conversation;
    if (this.closed || turn.signal.aborted) throw abortError();
    if (this.active.has(id)) throw new Error('DSH 助手仍在执行或收尾。');
    if (turn.imagePaths.length || turn.input?.some(item => item.type === 'localImage')) throw new Error('DSH headless 派工仅支持文字输入。');
    const effort = selectedEffort(turn);
    const args: string[] = [];
    if (this.sessionHome && this.visibility === 'hidden') args.push('--patch', dshSessionOverlay(this.sessionHome(id)));
    const selection = effort ? await this.effortSelection(args, cwd, effort, turn.signal) : null;
    if (this.closed || turn.signal.aborted) throw abortError();
    if (this.active.has(id)) throw new Error('DSH 助手仍在执行或收尾。');
    const overlay = selection ? join(tmpdir(), 'bridge-dsh-effort-' + randomUUID() + '.json') : null;
    const removeOverlay = () => { if (overlay) { try { rmSync(overlay, { force: true }); } catch {} } };
    if (overlay) {
      writeFileSync(overlay, JSON.stringify([{ id: 'agent-default-model', config: selection }]), { flag: 'wx', mode: 0o600 });
      args.push('--patch', overlay);
    }
    args.push('--permission-mode', 'danger-full-access', '--approval-policy', 'never', '--json');
    if (nativeId) args.push('--session-id', nativeId);
    let process: JsonLineProcess;
    try { process = this.factory(this.command, args, cwd, this.env); }
    catch (error) { removeOverlay(); throw error; }
    const state = { process, completed: false };
    this.active.set(id, state);
    const release = () => { if (this.active.get(id) === state) this.active.delete(id); };
    const final = deferred<AgentResult>();
    const stop = () => { final.reject(abortError()); };
    const reject = (message: unknown) => {
      const secret = this.env.BRIDGE_DSH_API_KEY;
      const detail = typeof message === 'string' && secret ? message.replaceAll(secret, '[redacted]') : message;
      final.reject(new Error(safeError(detail, 'DSH 执行失败。')));
    };
    let session: string | undefined;
    turn.signal.addEventListener('abort', stop, { once: true });
    const onMessage = process.onMessage(event => {
      const at = new Date().toISOString();
      if (event.type === 'session' && typeof event.sessionId === 'string') {
        if (session || nativeId && event.sessionId !== nativeId) throw new Error('DSH 回报的会话身份不匹配。');
        session = event.sessionId; turn.onNativeId?.(session);
      } else if (event.type === 'status' && event.phase === 'turn_start') {
        if (effort) turn.onEffortConfiguration?.({ value: effort, source: 'session-settings' });
        turn.onReady?.();
      } else if (event.type === 'thinking' || event.type === 'text') {
        turn.onActivity?.({ at, type: event.type === 'thinking' ? 'reasoning' : 'message' });
      } else if (event.type === 'tool_call' && typeof event.callId === 'string' && typeof event.tool === 'string') {
        turn.onActivity?.({ at, type: 'tool-started', itemId: event.callId, toolName: event.tool });
      } else if (event.type === 'tool_result' && typeof event.callId === 'string') {
        turn.onActivity?.({ at, type: 'tool-completed', itemId: event.callId, status: event.status === 'error' ? 'failed' : 'completed' });
      } else if (event.type === 'error') {
        reject(event.message);
      } else if (event.type === 'final') {
        if (!session || event.sessionId !== session || typeof event.text !== 'string') throw new Error('DSH 结果缺少匹配的会话身份或正文。');
        if (!isObject(event.reason) || event.reason.kind !== 'completed') {
          const failure = isObject(event.reason) && isObject(event.reason.error) ? event.reason.error : {};
          reject(typeof failure.code === 'string' && typeof failure.message === 'string'
            ? failure.code + ': ' + failure.message : 'DSH 没有返回已完成的终态。');
          return;
        }
        final.resolve({ nativeId: session, text: event.text });
      }
    });
    const onFailure = process.onFailure(error => final.reject(error));
    try {
      const text = turn.input?.length ? turn.input.map(item => item.type === 'text' ? item.text : '').join('\n') : turn.text;
      process.child.stdin.end(text, 'utf8');
      const result = await final.promise;
      state.completed = true;
      retireCompletedTurn(process, result, release, turn.onRetirementFailure);
      return result;
    } catch (error) {
      try {
        if (!turn.signal.aborted && final.settled) {
          try { await process.stop(true); }
          catch { await process.stop(); }
        } else await process.stop();
        release();
      } catch (cleanup) { throw processStopFailure(cleanup); }
      throw error;
    } finally {
      onMessage(); onFailure(); turn.signal.removeEventListener('abort', stop); removeOverlay();
    }
  }

  private async effortSelection(args: string[], cwd: string, effort: string, signal: AbortSignal) {
    validateAgentEffort('dsh', effort);
    try {
      const { stdout } = await exec(this.command.command, [...this.command.args, ...args, '--dump-config'], {
        cwd, env: { ...process.env, ...this.env }, windowsHide: true, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 15_000, signal,
      });
      const document = parseDocument(stdout, { logLevel: 'silent' });
      if (document.errors.length) throw new Error('invalid DSH configuration');
      const rows: unknown = document.toJS();
      const row = Array.isArray(rows) ? rows.find(value => isObject(value) && value.id === 'agent-default-model') : null;
      const config = isObject(row) && isObject(row.config) ? row.config : null;
      if (!config || typeof config.provider !== 'string' || typeof config.model !== 'string' || !config.provider || !config.model) throw new Error('invalid DSH model selection');
      return { ...config, reasoningEffort: effort };
    } catch {
      if (signal.aborted) throw abortError();
      throw new Error('无法读取 DSH 的有效模型配置，本轮未提交推理强度。');
    }
  }

  async interrupt(id: string): Promise<void> {
    const state = this.active.get(id);
    if (!state) return;
    if (state.completed) await state.process.retireCompleted();
    else await state.process.stop();
    if (this.active.get(id) === state) this.active.delete(id);
  }

  async confirmStopped(id: string): Promise<boolean> {
    return this.active.get(id)?.process.confirmStopped() ?? true;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.active.keys()].map(id => this.interrupt(id)));
  }
}
