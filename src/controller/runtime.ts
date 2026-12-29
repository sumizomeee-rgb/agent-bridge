import { NumberedChoices } from '../numbered-choices.js';
import { pruneWorkerPluginCatalogCaches } from './cache-retention.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { WorkerAgentName, WorkerTurn, WorkerAdapter, AgentAdapter, AgentName, AgentTurn, BridgeConfig, Conversation } from '../types.js';
import { isWorkerAgent, workerImageInput } from '../types.js';
import { rebindTaskOrigin, type TaskContextFile, type TaskOrigin, type TaskRegistry, type TaskTerminalStatus } from '../tasks.js';
import { ControllerStore } from './store.js';
import { parseWorkerDefaultCommand, workerChoice, workerChoiceText, workerDefaultUsage, workerTargetId, type WorkerChoice } from './worker-selection.js';
import { isModelId } from '../config.js';
import { resolveDefaultModel, validateEffort } from '../effort.js';
import type { NativeSessionRef } from '../native-sessions.js';
import type { WorkCounts, WorkerOverview } from '../overview.js';
import { observeActivity } from '../agents/activity.js';
import { completedResultFromError, stopEvidenceFromError, isObject, type AgentRetirementFailure } from '../agents/process.js';
import { WatchScheduler } from './watches/scheduler.js';
import { watchNames } from './watches/protocol.js';
import { DeliveryPreparationError, ScheduledMessageDeferredError, executionErrorEvidence } from '../delivery-errors.js';
import { completedRetirementFailure } from '../agents/retirement.js';
import { sessionVisibility } from '../agents/worker-session.js';
import { stoppedExecutionFailure as hasStoppedExecutionFailure } from '../agents/interrupted-execution.js';
import type { ControllerJob, ControllerRuntimeCallbacks, ControllerSchedule, ControllerSupplement, ControllerWorker } from './runtime-types.js';
import { HandoffResultError, SessionHandoffs } from './handoff.js';
import { controllerDocuments } from './documents.js';
import { workspaceOutputGuidance } from '../workspace-layout.js';
import { harnessText } from '../harness.js';
import { controllerWorkerReport, mentionsPolicyDenial } from './worker-report.js';
import { ExecutorMessenger, type MessagePeer } from './executor-messenger.js';
import { projectRoot } from '../config.js';
import { windowsBootTime } from '../host-status.js';
import type { ExecutionTargetBinding } from '../remote/types.js';

const workerInstruction = harnessText('worker.execution');
const tools = new Set([...watchNames, 'bridge_start_worker', 'bridge_continue_worker', 'bridge_cancel_worker', 'bridge_schedule_worker', 'bridge_schedule_controller', 'bridge_schedule_message', 'bridge_list_schedules', 'bridge_cancel_schedule', 'bridge_update_schedule', 'bridge_list_workers', 'bridge_list_targets', 'bridge_handoff_worker', 'bridge_request_restart', 'bridge_check_capabilities', 'bridge_list_native_sessions', 'bridge_read_native_session', 'bridge_adopt_native_session']);
function pathKey(value: string): string { const result = resolve(value); return process.platform === 'win32' ? result.toLowerCase() : result; }
function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > limit || value.includes('\0')) throw new Error(`${label}为空或超过限制`);
  return value.trim();
}
function listText(value: string, characters: number, bytes = Number.MAX_SAFE_INTEGER): string {
  const candidate = value.slice(0, characters).replace(/[\uD800-\uDBFF]$/, '');
  const buffer = Buffer.from(candidate, 'utf8');
  return buffer.length <= bytes ? candidate : buffer.subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');
}
function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (value == null) value = {};
  if (typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('工具参数必须是对象');
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !allowed.includes(key))) throw new Error('工具参数包含未知字段');
  return result;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
interface ActiveWorker { job: ControllerJob; abort: AbortController; done: Promise<void>; supplements: Promise<void>; ready: boolean; executing: boolean; closing: boolean; recovering?: boolean; cancelReason?: string }
function stopUnconfirmed(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AgentProcessStopError'
    || error.name === 'RemoteDispatchUncertain'
    || (error as Error & { processStillRunning?: boolean }).processStillRunning === true);
}

/** 仅恢复有原生成功回执、且唯一错误是正常退出超时的旧误分类。 */
function completedRetirement(job: ControllerJob): boolean {
  return completedRetirementFailure({ result: job.nativeResult, stopEvidence: job.stopEvidence, executionError: job.executionError, cleanupError: job.cleanupError, cancelled: !!job.cancelReason });
}

/** Only a recorded CLI failure with observed exit is resumable; lost acknowledgements stay uncertain. */
function stoppedExecutionFailure(job: ControllerJob): boolean {
  return job.origin.purpose !== 'workspace-context' && hasStoppedExecutionFailure(job);
}
function latestWorkerJob(jobs: ControllerJob[]): ControllerJob | undefined {
  const last = jobs.at(-1);
  return last?.status === 'cancelled' && last.result === '前轮中断；旧队列未自动重放，请按最新进度重新续接。'
    ? jobs.findLast(job => job.interrupted) ?? last : last;
}
function interruptedReport(job: ControllerJob): string {
  let reason = job.executionError ?? '未取得最终结果';
  try { const evidence = JSON.parse(reason); if (typeof evidence.message === 'string') reason = evidence.message; } catch {}
  const next = /\b413\b|Payload Too Large/i.test(reason)
    ? harnessText('worker.interrupted_payload_too_large')
    : harnessText('worker.interrupted_continue');
  return `本轮执行失败，CLI 退出已确认：${listText(reason, 1024)}\n未取得最终结果，已发生的操作仍需核对；旧任务及排队指令不会自动重放。\n${next}`;
}

/** The controller only dispatches; this service owns child processes and their durable routing. */
export class ControllerRuntime {
  readonly store: ControllerStore;
  private readonly active = new Map<string, ActiveWorker>();
  private readonly preparations = new Map<string, { agent: AgentName; abort: AbortController; done: Promise<unknown> }>();
  private readonly dispatches = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
  private readonly unconfirmedStops = new Set<string>();
  private readonly pendingRemoteResults = new Set<string>();
  private readonly remoteResultChecks = new Set<string>();
  private readonly recoveredLocalStops = new Set<string>();
  private readonly feedbackPublications = new Map<string, Promise<void>>();
  private readonly messageDeliveries = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling: Promise<void> | undefined;
  private started = false;
  private starting: Promise<void> | undefined;
  private closed = false;
  private stopping = false;
  private draining = false;
  private readonly numberedWorkers = new NumberedChoices<{ choice: WorkerChoice; label: string }>();
  private lastWorkCounts: string | undefined;
  private readonly watches: WatchScheduler;
  private readonly messenger: ExecutorMessenger;
  private messagePoll?: Promise<void>;
  private nextMessagePoll = 0;
  private isDraining(): boolean { return this.draining || this.callbacks.isDraining?.() === true; }
  beginDrain(): void { this.draining = true; }
  isIdle(): boolean { return this.messageDeliveries.size === 0 && this.active.size === 0 && this.preparations.size === 0 && this.dispatches.size === 0 && [...this.unconfirmedStops].every(id => this.recoveredLocalStops.has(id)) && !this.polling && !this.starting; }

  constructor(private readonly config: BridgeConfig, private readonly adapters: Record<AgentName, AgentAdapter>,
    private readonly registry: TaskRegistry, private readonly callbacks: ControllerRuntimeCallbacks = {}) {
    this.store = new ControllerStore(config.dataDir);
    this.watches = new WatchScheduler(config.contextWorkspace ?? config.workspace, this.store, () => this.now(),
      origin => config.allowedUserIds.includes(origin.userId), error => this.error(error));
    this.messenger = new ExecutorMessenger(config.controllerId!, this.store, registry, binding => this.callbacks.targetCatalog!.adapterFor(binding) as MessagePeer,
      (worker, message, userId) => this.callbacks.onExecutorMessage?.(worker, message, userId) ?? false, userId => config.allowedUserIds.includes(userId),
      async () => {
        const directory = this.callbacks.executorDirectory?.(), userId = config.ownerUserId;
        if (!directory || !userId || !this.callbacks.targetCatalog) return null;
        const catalog = this.callbacks.targetCatalog, workspace = config.contextWorkspace ?? config.workspace;
        const targets: ExecutionTargetBinding[] = [];
        for (const target of await catalog.listTargets(workspace)) {
          try {
            await catalog.authorizeNativeAccess?.(workspace, userId, target.id);
            const agent = target.engines[0]; if (agent) targets.push(await catalog.resolveTarget(workspace, target.id, agent));
          } catch { /* Only targets available to this owner enter their local directory. */ }
        }
        return { directoryId: directory.id, recipients: directory.recipients, userId, targets };
      }, callbacks.createExecutorMessages);
  }
  async pauseConversation(conversationId: string): Promise<void> {
    if (this.closed || this.stopping) throw new Error('主控执行服务已关闭');
    // Synchronous durable boundary: poll has no await between this guard and a due claim.
    this.store.pauseConversation(conversationId);
  }
  resumeConversation(conversationId: string): void {
    if (this.closed) return;
    this.store.resumeConversation(conversationId);
    for (const worker of this.store.workers(conversationId)) this.kick(worker.id);
  }
  isWorkerStopped(workerId: string): boolean {
    const worker = this.store.getWorker(workerId);
    const plans = this.store.schedules().filter(plan => plan.worker?.id === workerId);
    if (plans.some(plan => ['pending', 'dispatching', 'running', 'uncertain'].includes(plan.status))) return false;
    const knownStopped = worker ? worker.ownership !== 'user' && !worker.handoffPending && !worker.blocked
      : plans.length > 0 && plans.every(plan => ['cancelled', 'failed'].includes(plan.status));
    return knownStopped
      && !this.active.has(workerId) && !this.unconfirmedStops.has(workerId)
      && !this.store.jobs(workerId).some(job => ['queued', 'running', 'uncertain'].includes(job.status))
      && !this.store.supplements().some(value => value.workerId === workerId && ['pending', 'steering', 'uncertain'].includes(value.status));
  }
  pruneWorkerCaches() {
    return pruneWorkerPluginCatalogCaches(this.config.dataDir, this.store.workers(), this.store.jobs(), id => this.isWorkerStopped(id), this.now());
  }
  async rebindConversation(source: Conversation, target: Conversation): Promise<void> {
    rebindTaskOrigin({ conversationId: source.id, userId: source.userId, agent: source.agent, nativeId: source.nativeId,
      channelId: 'validation', originMessageId: 'validation', cwd: source.cwd }, source, target);
    // Two local journals cannot share a transaction. The manager's committing journal retries both idempotently.
    this.store.pauseConversation(target.id);
    this.store.rebindConversation(source, target);
    this.registry.rebindConversation(source, target);
    for (const state of this.active.values()) if (state.job.origin.conversationId === source.id) state.job.origin = rebindTaskOrigin(state.job.origin, source, target);
    await this.count(source.id); await this.count(target.id);
  }
  /** Read-only evidence preparation uses a disposable execution session, never the new controller native ID. */
  async prepareAgentSwitch(source: Conversation, target: Conversation, channelId: string, prompt: string, signal: AbortSignal): Promise<{ contextSeed: string }> {
    if (this.closed || this.stopping || this.isDraining()) throw new Error('桥正在关闭或重启，不能准备 Agent 切换。');
    signal.throwIfAborted();
    if (source.agent === 'external' || target.agent === 'external') throw new Error('外部主控不支持原生 Agent 切换摘要。');
    const targetAgent = target.agent;
    if (source.id === target.id || source.userId !== target.userId || pathKey(source.cwd) !== pathKey(target.cwd)
      || source.agent === target.agent && canonical([source.preset, source.model]) === canonical([target.preset, target.model]) || target.nativeId) throw new Error('Agent 切换准备的源或目标会话无效。');
    const handoffs = new SessionHandoffs(this.config.dataDir);
    const manifest = handoffs.get(target, channelId);
    if (!manifest || manifest.source.id !== source.id || manifest.source.agent !== source.agent || manifest.source.nativeId !== source.nativeId
      || manifest.mode !== 'agent-switch') throw new Error('缺少冻结的 Agent 切换证据，不能猜测源会话。');
    const fingerprint = canonical({ source: { id: source.id, agent: source.agent, nativeId: source.nativeId }, target: { id: target.id, agent: target.agent, model: target.model ?? null, effort: target.effort ?? null, preset: target.preset ?? null }, channelId, snapshotHash: manifest.snapshotHash });
    handoffs.prompt(target, channelId);
    const key = `agent-switch-context:${target.id}`;
    const cached = this.store.getCall(key, fingerprint) as { contextSeed: string } | undefined;
    if (this.preparations.has(target.id)) throw new Error('此 Agent 切换摘要已在准备中。');
    await this.pauseConversation(source.id);
    if (cached) return cached;
    if (this.preparations.has(target.id)) throw new Error('此 Agent 切换摘要已在准备中。');
    const abort = new AbortController();
    const linked = AbortSignal.any([signal, abort.signal]);
    const workerId = randomUUID();
    const adapter = target.preset ? this.callbacks.targetCatalog!.adapterFor({
      ...await this.resolveTarget(target.cwd, 'local', targetAgent), preset: target.preset, sessionVisibility: 'hidden',
    }) : this.adapters[targetAgent];
    const execute = async (): Promise<{ contextSeed: string }> => {
      let launched = false;
      const interrupt = () => { if (launched) void adapter.interrupt(workerId).catch(error => this.error(error)); };
      linked.addEventListener('abort', interrupt, { once: true });
      try {
        const cwd = this.config.contextWorkspace ?? this.config.workspace;
        const model = target.model ?? this.config.defaultModels?.[targetAgent] ?? (await adapter.getModelInfo?.(cwd))?.defaultModel;
        if (!model || model === 'default' || !isModelId(model)) throw new Error('无法确定目标 Agent 的摘要模型；未借用源 Agent 模型。');
        const conversation: Conversation = { ...target, id: workerId, nativeId: null, model, actualModel: null, actualEffort: null,
          cwd, title: 'Agent 切换上下文摘要' };
        if (target.effort) await validateEffort(adapter, conversation, target.effort);
        linked.throwIfAborted();
        const handoffPrompt = handoffs.prompt(target, channelId);
        if (!handoffPrompt) throw new Error('Agent 切换快照不存在。');
        launched = true;
        const result = await adapter.run({ conversation, text: prompt === handoffPrompt ? handoffPrompt
          : handoffPrompt + `\n\n本次切换说明（不是执行新任务的授权）：${text(prompt, '切换说明', 128 * 1024)}`,
          imagePaths: [], readOnly: true, ...(target.effort ? { effort: target.effort } : {}), signal: linked, onProgress: () => {}, dispatchId: `agent-switch-summary:${target.id}` });
        linked.throwIfAborted();
        const contextSeed = handoffs.finish(target, channelId, result.text);
        this.store.saveCall(key, fingerprint, { contextSeed });
        return { contextSeed };
      } catch (error) {
        try { handoffs.fail(target, channelId, error instanceof Error ? error.message : String(error)); } catch (failure) { this.error(failure); }
        this.resumeConversation(source.id);
        throw error;
      } finally { linked.removeEventListener('abort', interrupt); }
    };
    const done = Promise.resolve().then(execute);
    this.preparations.set(target.id, { agent: targetAgent, abort, done });
    try { return await done; } finally { this.preparations.delete(target.id); }
  }
  private adapter(worker: ControllerWorker): WorkerAdapter {
    if (worker.target && this.callbacks.targetCatalog) return this.callbacks.targetCatalog.adapterFor(worker.target);
    if (worker.target?.preset) throw new Error('预设执行目标服务未配置，拒绝改为普通配置执行');
    if (worker.target?.transport === 'ssh') throw new Error('远端执行目标服务未配置，拒绝改为本机执行');
    if (worker.agent === 'dsh') throw new Error('DSH 只在已登记的远端执行。');
    return this.adapters[worker.agent];
  }
  private retirementPending(workerId: string): boolean {
    return this.store.jobs(workerId).some(job => ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false);
  }
  private localExitConfirmed(job: ControllerJob): boolean {
    const pid = job.stopEvidence?.pid ?? job.nativeResult?.stopEvidence?.pid;
    if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  private async validateWorkerSelection(worker: ControllerWorker, execution: NonNullable<ControllerJob['execution']> = { model: worker.model, effort: worker.effort, ...(worker.modelPolicy ? { modelPolicy: worker.modelPolicy } : {}) }): Promise<void> {
    if (worker.agent === 'dsh' && !worker.target?.preset && execution.model) throw new Error('普通 DSH 使用目标机 profile 的默认模型。');
    if (worker.target?.preset) {
      const adapter = this.adapter(worker);
      if (!adapter.preparePreset) throw new Error('当前执行器未支持预设快照，未派发。');
      await adapter.preparePreset(worker.id, worker.nativeId);
    }
    if (!execution.effort) return;
    const target: Conversation<WorkerAgentName> = { id: worker.id, userId: worker.origin.userId, agent: worker.agent,
      nativeId: worker.nativeId, model: execution.model, effort: execution.effort, cwd: worker.cwd,
      title: worker.title, createdAt: worker.createdAt, updatedAt: worker.updatedAt };
    await validateEffort(this.adapter(worker), target, execution.effort);
  }
  private assertBridgeOwnership(worker: ControllerWorker): void {
    if (worker.supersededBy) throw new Error('此原生会话已转交其他直属 Agent，旧登记仅保留历史');
    if (worker.adoption?.status === 'pending') throw new Error('此原生会话接管状态尚未确认');
    if (worker.ownership === 'user') throw new Error('此子 Agent 已交接给用户，桥不能再续接、派发或取消');
    if (worker.handoffPending) throw new Error('此子 Agent 的交接状态尚未确认，拒绝自动续接或再次交接');
  }
  private nativeAgent(value: unknown): AgentName {
    if (value !== 'codex' && value !== 'claude') throw new Error('agent 必须是 codex 或 claude'); return value;
  }
  private nativeRef(args: Record<string, unknown>): NativeSessionRef {
    if (args.profile !== undefined && args.profile !== 'default') throw new Error('未登记的原生 profile');
    return { agent: this.nativeAgent(args.agent), profile: 'default', nativeId: text(args.nativeId, 'nativeId', 256) };
  }
  private async authorizeNativeAccess(origin: TaskOrigin, targetId: string): Promise<void> {
    if (this.callbacks.targetCatalog?.authorizeNativeAccess) await this.callbacks.targetCatalog.authorizeNativeAccess(this.config.contextWorkspace ?? this.config.workspace, origin.userId, targetId);
    else if (origin.userId !== this.config.allowedUserIds[0]) throw new Error('当前用户未获此电脑原生历史访问权限');
  }
  private selectedWorkerModel(value: unknown, inherited: string | null): string | null {
    if (value === undefined || value === 'default') return inherited;
    const model = text(value, '模型', 200); if (!isModelId(model)) throw new Error('模型标识无效'); return model;
  }
  private async defaultWorkerModel(turn: AgentTurn, agent: WorkerAgentName): Promise<string | null> {
    if (agent === 'dsh') return null;
    const inherited = agent === turn.conversation.agent ? turn.conversation.model ?? turn.conversation.actualModel : null;
    const model = inherited ?? this.config.defaultModels?.[agent]
      ?? (await this.adapters[agent].getModelInfo?.(turn.conversation.cwd))?.defaultModel;
    if (!model || model === 'default' || !isModelId(model)) throw new Error('无法确定桥的助手默认模型，本次未派发；请明确 model 或配置 defaultModels。');
    return model;
  }
  private selectedWorkerEffort(value: unknown, agent: WorkerAgentName, inherited: string | null): string | null {
    if (value === undefined) return inherited;
    if (value === 'default') return null;
    const effort = text(value, '思考强度', 32);
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) throw new Error(`${agent} 强度标识无效。`); return effort;
  }
  private adoptionResult(worker: ControllerWorker): Record<string, unknown> {
    return { workerId: worker.id, status: 'idle', ownership: 'bridge', adopted: true, nativeId: worker.nativeId,
      target: worker.target ?? null, agent: worker.agent, cwd: worker.cwd, model: worker.model, effort: worker.effort, title: worker.title };
  }
  private async completeAdoption(workerId: string): Promise<unknown> {
    const worker = this.store.getWorker(workerId); if (!worker?.adoption || !worker.target) throw new Error('会话接管登记不存在');
    if (worker.adoption.status === 'adopted') this.assertBridgeOwnership(worker);
    const catalog = this.callbacks.targetCatalog;
    if (!catalog?.adoptNativeSession) throw new Error('原生会话接管服务未配置');
    await this.authorizeNativeAccess(worker.origin, worker.target.id);
    const currentBinding = await this.resolveTarget(worker.origin.cwd, worker.target.id, worker.agent);
    const route = (binding: ExecutionTargetBinding) => canonical({ ...binding, cwd: undefined, preset: undefined, sessionVisibility: undefined });
    if (route(currentBinding) !== route(worker.target)) throw new Error('接管期间电脑登记已改变，不能使用旧连接自动恢复；需先核对原接管结果');
    let receipt;
    try {
      receipt = await catalog.adoptNativeSession(worker.target, worker.origin.userId, {
        ref: worker.adoption.ref, workerId, adoptionId: worker.adoption.id, expectedRevision: worker.adoption.expectedRevision,
      });
    } catch (error) {
      if (error instanceof Error && (error as Error & { adoptionRejected?: boolean }).adoptionRejected === true) {
        this.store.transaction(() => {
          const current = this.store.getWorker(workerId); if (!current || current.adoption?.status !== 'pending') return;
          for (const id of current.adoption.previousWorkers) {
            const prior = this.store.getWorker(id); if (!prior || prior.supersededBy) continue;
            prior.handoffPending = false; prior.updatedAt = this.timestamp(); this.store.saveWorker(prior);
          }
          this.store.removeUnclaimedWorker(workerId);
          if (current.adoption.callKey) this.store.updateCall(current.adoption.callKey, { workerId, status: 'rejected', adopted: false, reason: error.message });
        });
      }
      throw error;
    }
    if (receipt.status !== 'adopted' || receipt.workerId !== workerId || receipt.userId !== worker.origin.userId
      || receipt.adoptionId !== worker.adoption.id || receipt.nativeId !== worker.nativeId || receipt.ref.agent !== worker.agent
      || receipt.ref.profile !== worker.adoption.ref.profile || pathKey(receipt.cwd) !== pathKey(worker.cwd)) throw new Error('原生接管回执与已登记身份不一致');
    return this.store.transaction(() => {
      const current = this.store.getWorker(workerId)!; if (!current.adoption) throw new Error('接管登记发生变化');
      if (current.adoption.status === 'adopted') return this.adoptionResult(current);
      for (const id of current.adoption.previousWorkers) {
        const prior = this.store.getWorker(id); if (!prior) continue;
        if (this.active.has(id) || this.store.jobs(id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))) throw new Error('原持有者静止状态变化，接管结果需要核对');
        prior.supersededBy = current.id; prior.ownership = 'user'; prior.handoffPending = false; prior.wakeAllowed = false;
        prior.updatedAt = this.timestamp(); this.store.saveWorker(prior);
      }
      current.blocked = false; current.adoption.status = 'adopted'; current.updatedAt = this.timestamp(); this.store.saveWorker(current);
      const result = this.adoptionResult(current); if (current.adoption.callKey) this.store.updateCall(current.adoption.callKey, result);
      return result;
    });
  }
  getGlobalWorkCounts(): WorkCounts {
    const jobs = this.store.jobs().filter(job => this.config.allowedUserIds.includes(job.origin.userId));
    return { running: new Set(jobs.filter(job => job.status === 'running').map(job => job.workerId)).size,
      queued: jobs.filter(job => job.status === 'queued').length };
  }
  queryWorkerOverview(conversation: Conversation, scope: 'current' | 'all' = 'current'): WorkerOverview[] {
    const supplementCounts = new Map<string, number>();
    for (const value of this.store.supplements()) if (['pending', 'steering', 'uncertain'].includes(value.status))
      supplementCounts.set(value.workerId, (supplementCounts.get(value.workerId) ?? 0) + 1);
    return this.store.workers(scope === 'current' ? conversation.id : undefined).filter(worker => worker.origin.userId === conversation.userId
      && worker.origin.channelId && (scope === 'all' || worker.origin.conversationId === conversation.id)).map(worker => {
      const jobs = this.store.jobs(worker.id); const active = jobs.find(job => job.status === 'running');
      const latest = worker.blocked ? jobs.findLast(job => job.status === 'uncertain') ?? jobs.at(-1)
        : jobs.findLast(job => ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false) ?? latestWorkerJob(jobs);
      const nextQueued = jobs.find(job => job.status === 'queued');
      const currentJob = active ?? nextQueued ?? latest;
      const queued = jobs.filter(job => job.status === 'queued').length;
      const status = worker.handoffPending || worker.adoption?.status === 'pending' ? 'handoff-pending'
        : worker.ownership === 'user' || worker.supersededBy ? 'handed-off' : worker.blocked ? 'uncertain'
        : active ? 'running' : queued ? 'queued' : jobs.some(job => ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false) && latest?.status === 'completed' ? 'retiring' : latest?.status ?? 'idle';
      return { workerId: worker.id, conversationId: worker.origin.conversationId,
        ...(worker.origin.conversationId === conversation.id ? { conversationTitle: conversation.title } : {}),
        targetId: worker.target?.id ?? 'local', targetLabel: worker.target?.label ?? '本机', agent: worker.agent, title: !active && nextQueued ? listText(nextQueued.prompt, 120) : worker.title,
        ...(worker.target?.preset ? { presetId: worker.target.preset.id } : {}),
        model: worker.actualModel, effort: worker.actualEffort ?? null, requestedEffort: worker.effort,
        effortConfiguration: worker.effortConfiguration ?? null, effortMetadata: worker.effortMetadata ?? null, nativeId: worker.nativeId,
        resultKnown: !!latest?.nativeResult, processStopped: latest?.processStopped,
        blocked: worker.blocked === true, ownership: worker.ownership ?? 'bridge',
        ...(worker.archivedAt ? { archivedAt: worker.archivedAt, archiveReason: worker.archiveReason } : {}),
        ...(worker.handoffPending || worker.adoption?.status === 'pending' ? { statusReason: '交接或接管回执尚未确认' }
          : worker.supersededBy ? { statusReason: `已转交直属助手 ${worker.supersededBy}` }
          : !active && nextQueued && this.retirementPending(worker.id) ? { statusReason: '上一轮已完成，CLI 收尾未确认；后续指令尚未执行' }
          : latest?.cancelReason ? { statusReason: latest.cancelReason }
          : latest?.interrupted ? { statusReason: latest.result ?? '本轮执行失败，退出已确认；主控可核对后续接。' } : {}),
        lastResultPreview: latest?.result == null ? null : listText(latest.result, 180),
        unresolvedSupplements: supplementCounts.get(worker.id) ?? 0,
        status, running: !!active, queued, startedAt: currentJob?.startedAt ?? null,
        endedAt: currentJob && ['completed', 'failed', 'cancelled'].includes(currentJob.status) ? currentJob.updatedAt : null };
    });
  }
  private async workCountsChanged(): Promise<void> {
    const counts = this.getGlobalWorkCounts(); const signature = JSON.stringify(counts);
    if (signature === this.lastWorkCounts) return;
    this.lastWorkCounts = signature;
    try { await this.callbacks.onWorkCountsChanged?.(counts); } catch (error) { this.lastWorkCounts = undefined; this.error(error); }
  }
  private async resolveTarget(workspace: string, targetId: string, agent: WorkerAgentName, cwd?: string): Promise<ExecutionTargetBinding> {
    if (this.callbacks.targetCatalog) return this.callbacks.targetCatalog.resolveTarget(this.config.contextWorkspace ?? this.config.workspace, targetId, agent, cwd ?? (targetId === 'local' ? workspace : undefined));
    if (agent === 'dsh') throw new Error('桥电脑未登记 DSH。');
    if (targetId !== 'local') throw new Error('远端执行目标服务未配置');
    const directory = cwd ?? workspace;
    if (!isAbsolute(directory) || /[\r\n]/.test(directory) || !statSync(directory).isDirectory()) throw new Error('工作目录必须是本机已有目录的绝对路径');
    return { id: 'local', label: '本机', transport: 'local', agent, agentCommand: this.config.commands[agent], cwd: directory };
  }
  private now(): number { return this.callbacks.now?.() ?? Date.now(); }
  private timestamp(): string { return new Date(this.now()).toISOString(); }
  private error(error: unknown): void { this.callbacks.onError?.(error); }
  private origin(turn: AgentTurn): TaskOrigin {
    if (!turn.taskContextPath || !isAbsolute(turn.taskContextPath)) throw new Error('主控缺少可信任务上下文');
    if (statSync(turn.taskContextPath).size > 96 * 1024) throw new Error('主控任务上下文过大');
    const context = JSON.parse(readFileSync(turn.taskContextPath, 'utf8').replace(/^\uFEFF/, '')) as TaskContextFile;
    const origin = this.registry.getContextOrigin(context);
    const conversation = turn.conversation;
    if (origin.conversationId !== conversation.id || origin.userId !== conversation.userId || origin.agent !== conversation.agent
      || pathKey(origin.cwd) !== pathKey(conversation.cwd) || (origin.nativeId && conversation.nativeId && origin.nativeId !== conversation.nativeId)) {
      throw new Error('主控任务上下文与会话不匹配');
    }
    return turn.groupContext ? { ...origin, groupContext: { ...turn.groupContext } } : origin;
  }
  // The per-Bot store owns workers by parent identity; delivery channels are not owners.
  private workerScope(worker: ControllerWorker, origin: TaskOrigin): boolean {
    return worker.origin.userId === origin.userId && worker.origin.conversationId === origin.conversationId;
  }
  private ownedWorker(origin: TaskOrigin, workerId: unknown): ControllerWorker {
    const id = text(workerId, 'workerId', 256);
    const worker = this.store.getWorker(id);
    if (!worker || !this.workerScope(worker, origin)) throw new Error('子 Agent 不属于当前用户和父会话');
    return worker;
  }
  private canArchiveOldWorker(worker: ControllerWorker, origin: TaskOrigin): boolean {
    if (origin.groupContext || worker.origin.userId !== origin.userId || worker.blocked !== true
      || worker.ownership === 'user' || worker.supersededBy || worker.handoffPending
      || worker.adoption?.status === 'pending' || this.active.has(worker.id) || this.retirementPending(worker.id)) return false;
    const jobs = this.store.jobs(worker.id);
    return jobs.some(job => job.status === 'uncertain') && !jobs.some(job => job.status === 'queued' || job.status === 'running');
  }
  private scheduleScope(value: ControllerSchedule, origin: TaskOrigin): boolean {
    return value.origin.userId === origin.userId && value.origin.channelId === origin.channelId
      && (!!this.callbacks.currentScheduleConversation || value.origin.conversationId === origin.conversationId && pathKey(value.origin.cwd) === pathKey(origin.cwd));
  }
  private dueAt(args: Record<string, unknown>): string {
    if ((args.afterSeconds === undefined) === (args.dueAt === undefined)) throw new Error('必须且只能指定 afterSeconds 或带时区的 dueAt');
    const now = this.now(); let due: number;
    if (args.dueAt !== undefined) {
      const value = text(args.dueAt, '预约时间', 128);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error('dueAt 必须是带明确时区的 ISO 时间');
      due = Date.parse(value);
    } else {
      if (typeof args.afterSeconds !== 'number' || !Number.isFinite(args.afterSeconds)) throw new Error('afterSeconds 必须是有限数字');
      due = now + args.afterSeconds * 1000;
    }
    if (!Number.isFinite(due) || due - now < 1000 || due - now > 30 * 86400_000) throw new Error('预约时间必须在 1 秒至 30 天内');
    return new Date(due).toISOString();
  }
  private scheduleView(value: ControllerSchedule, details = false): unknown {
    const job = value.job ? this.store.getJob(value.job.id) : null;
    return { scheduleId: value.id, kind: value.kind, title: value.title, dueAt: value.dueAt, status: value.status,
      createdAt: value.createdAt, updatedAt: value.updatedAt, error: value.error ?? null,
      ...(value.worker ? { workerId: value.worker.id, jobId: value.job!.id, agent: value.worker.agent, model: value.worker.model,
        effort: value.worker.effort, targetId: value.worker.target?.id ?? 'local', cwd: value.worker.cwd, executionStatus: job?.status ?? 'not-started' } : {}),
      ...(value.message ? { targetId: value.message.target.id, delivery: 'direct', invokesModel: false } : {}),
      textPreview: listText(value.text, details ? 4096 : 256), textPreviewTruncated: value.text.length > (details ? 4096 : 256) };
  }
  private images(turn: AgentTurn, agent: WorkerAgentName, value: unknown, worker?: ControllerWorker): string[] {
    const acceptsImages = workerImageInput[agent];
    const candidates = value === undefined ? (acceptsImages ? turn.imagePaths : []) : value;
    if (!Array.isArray(candidates) || candidates.length > 32) throw new Error('图片路径必须是至多 32 项的数组');
    if (candidates.length === 0) return [];
    if (!acceptsImages) throw new Error('此助手执行入口只接收文字，未发送图片。');
    const current = [...turn.imagePaths, ...(turn.input ?? []).flatMap(input => input.type === 'localImage' ? [input.path] : [])];
    const allowed = new Set([...current, ...(worker?.imagePaths ?? [])].map(pathKey));
    return [...new Set(candidates.map(value => {
      const path = text(value, '图片路径', 8192);
      if (!isAbsolute(path) || /[\r\n]/.test(path) || !allowed.has(pathKey(path))) throw new Error('只能转交当前附件或此子 Agent 已收到的图片');
      return path;
    }))];
  }
  async start(): Promise<void> {
    if (this.closed || this.stopping) throw new Error('主控执行服务已关闭');
    if (this.starting) return this.starting;
    if (this.started) return;
    const recovery = this.recoverStartup(); this.starting = recovery;
    try { await recovery; } finally { this.starting = undefined; }
  }
  private async recoverStartup(): Promise<void> {
    for (const value of this.store.schedules()) {
      if (value.kind === 'message' && value.status === 'dispatching') {
        value.status = this.callbacks.scheduledMessageDelivered?.(value.id) ? 'completed' : 'uncertain';
        if (value.status === 'uncertain') value.error = '桥在发送期间重启，送达未确认；未自动重发。';
        value.updatedAt = this.timestamp(); this.store.saveSchedule(value);
      } else if (value.taskId && value.kind !== 'message') this.registry.migrateScheduleTask(value.taskId, value.kind);
    }
    for (const worker of this.store.workers().filter(value => value.adoption?.status === 'pending' && this.config.allowedUserIds.includes(value.origin.userId))) {
      try { await this.completeAdoption(worker.id); } catch (error) { this.error(error); }
    }
    if (this.stopping || this.closed) return;
    await this.workCountsChanged();
    for (const supplement of this.store.supplements()) {
      if (!this.config.allowedUserIds.includes(supplement.origin.userId)) continue;
      if (supplement.feedbackPending) this.publishSupplementFailure(supplement);
      if (supplement.status === 'pending' || supplement.status === 'steering') this.setSupplement(supplement,
        supplement.status === 'steering' ? 'uncertain' : 'not_delivered', '桥在补充期间重启；未自动重发。');
    }
    // 保留原报告和历史错误凭据；修正旧的收尾误分类，不新增主控回合或重放任务。
    for (const job of this.store.jobs().filter(job => job.status === 'uncertain' && job.origin.purpose !== 'workspace-context' && completedRetirement(job))) {
      const worker = this.store.getWorker(job.workerId);
      if (!worker || worker.archivedAt || worker.ownership === 'user' || worker.supersededBy || worker.handoffPending
        || !this.config.allowedUserIds.includes(job.origin.userId) || worker.nativeId !== job.nativeResult!.nativeId) continue;
      this.store.setJob(job.id, 'completed', { result: job.nativeResult!.text });
      if (!this.store.jobs(worker.id).some(value => value.status === 'uncertain')) { worker.blocked = false; this.store.saveWorker(worker); }
    }
    // Remote dispatches retain their original identity; local jobs reconcile only with durable exit proof.
    for (const job of this.store.jobs().filter(job => job.status === 'running')) {
      if (!this.config.allowedUserIds.includes(job.origin.userId)) continue;
      const worker = this.store.getWorker(job.workerId)!;
      let repair = false;
      try {
        repair = job.origin.purpose === 'workspace-context' && new SessionHandoffs(this.config.dataDir).get(
          { id: job.origin.conversationId, userId: job.origin.userId, cwd: job.origin.cwd }, job.origin.channelId)?.repairJobId === job.id;
      } catch (error) {
        await this.finish(worker, job, 'uncertain', '交接登记无法验证；未恢复执行：' + (error instanceof Error ? error.message : String(error)));
        continue;
      }
      if (repair) await this.finish(worker, job, 'uncertain', '桥在唯一一次摘要修复期间重启；结果未知，未自动重做。');
      else if (worker.target?.transport === 'ssh' && worker.ownership !== 'user' && !worker.handoffPending) this.launchJob(worker.id, job, true);
      else await this.finish(worker, job, 'uncertain', '桥在执行期间重启；该轮结果未知，未自动重做。请检查已发生的操作。');
    }
    // Completing the two SQLite journals cannot share a transaction. Reconcile a saved terminal
    // result before pumping queues so a crash between commits cannot leave a permanent count.
    for (const job of this.store.jobs().filter(job => !['queued', 'running'].includes(job.status) && job.taskId)) {
      if (!this.config.allowedUserIds.includes(job.origin.userId)) continue;
      const task = this.registry.getTask(job.taskId!);
      const missingReconciliation = job.remoteDispatchReconciled && job.status !== 'uncertain'
        && task?.status === 'failed' && !this.registry.completionById(job.taskId!);
      if (task && (['registered', 'running'].includes(task.status) || missingReconciliation)) {
        await this.finish(this.store.getWorker(job.workerId)!, job, job.status, job.result ?? '子任务已结束，但没有保存结果正文。');
      }
    }
    for (const worker of this.store.workers()) {
      if (!this.config.allowedUserIds.includes(worker.origin.userId)) continue;
      const uncertain = this.store.jobs(worker.id).filter(job => job.status === 'uncertain');
      if (!worker.blocked && uncertain.length) { worker.blocked = true; this.store.saveWorker(worker); }
      if (uncertain.some(job => this.remoteResultPending(worker, job))) this.pendingRemoteResults.add(worker.id);
      // Rebuild observation from durable jobs; a restart must not discard pending exit checks.
      if (worker.ownership !== 'user' && !worker.handoffPending
        && (this.retirementPending(worker.id) || uncertain.some(job => job.processStopped !== true))) {
        this.unconfirmedStops.add(worker.id);
        if (worker.target?.transport !== 'ssh' && !this.retirementPending(worker.id)) this.recoveredLocalStops.add(worker.id);
      }
    }
    for (const worker of this.store.workers()) this.reconcileInterruptedWorker(worker.id);
    if (this.stopping || this.closed) return;
    this.started = true;
    await this.poll();
    for (const worker of this.store.workers()) this.kick(worker.id);
    this.schedule();
  }
  private schedule(): void {
    if (this.stopping || this.closed) return;
    this.timer = setTimeout(() => {
      this.polling = this.poll().catch(error => this.error(error)).finally(() => { this.polling = undefined; this.schedule(); });
    }, this.callbacks.pollIntervalMs ?? 1000);
    this.timer.unref();
  }
  /** One compact, machine-grouped discovery call; registration is not live model availability. */
  async workerChoices(filter: { targetId?: string; agent?: WorkerAgentName; query?: string; includePresets?: boolean; refresh?: boolean; details?: boolean } = {}) {
    const workspace = this.config.contextWorkspace ?? this.config.workspace;
    const targets = this.callbacks.targetCatalog ? await this.callbacks.targetCatalog.listTargets(workspace, filter.refresh !== false)
      : [{ id: 'local', label: '桥电脑', transport: 'local' as const, engines: ['codex', 'claude'] as AgentName[], availability: 'local' as const }];
    if (filter.targetId && !targets.some(target => target.id === filter.targetId)) throw new Error('所选电脑未登记，请查看电脑清单。');
    const presets = filter.includePresets === false ? [] : await this.callbacks.targetCatalog?.listPresets?.(workspace, filter) ?? [];
    const computers = targets.filter(target => !filter.targetId || target.id === filter.targetId).map(target => ({
      targetId: target.id, label: target.label, availability: target.availability, defaultAssistant: this.store.workerDefault(target.id),
      assistants: [
        ...target.engines.filter(agent => !filter.agent || agent === filter.agent).map(agent => ({ kind: 'ordinary' as const, agent, modelRequired: agent !== 'dsh' })),
        ...presets.filter(preset => preset.targetId === target.id && (filter.details || preset.enabled)).map(preset => ({
          kind: 'preset' as const, presetId: preset.id, label: preset.aliases[0], agent: preset.agent, model: preset.model,
          ...(filter.details ? { aliases: preset.aliases, enabled: preset.enabled, ...(preset.reason ? { reason: preset.reason } : {}) } : {}),
        })),
      ],
    }));
    return { computers, note: '电脑与助手是登记清单，不代表实时在线或模型调用已验证。default 使用该电脑保存的选择；远端未设置时拒绝。普通 Codex、Claude 明确指定模型，普通 DSH 使用目标机配置；详情与实时检查按需查询。' };
  }
  async workerDefaultCommand(argument: string): Promise<string> {
    if (this.closed || this.stopping || this.isDraining()) throw new Error('桥正在关闭或重启，暂不能修改默认助手。');
    const command = parseWorkerDefaultCommand(argument);
    const view = await this.workerChoices({ targetId: command.targetId });
    if (command.index !== undefined) {
      const candidates = await this.numberedWorkerCandidates(view.computers[0]!);
      const chosen = this.numberedWorkers.select(command.targetId!, command.index, candidates).choice;
      if (chosen.kind === 'follow' && command.effort !== undefined) throw new Error('跟随主控不单独指定强度。');
      command.choice = chosen.kind === 'follow' ? chosen : { ...chosen, ...(command.effort !== undefined ? { effort: command.effort } : {}) };
    }
    if ('choice' in command) {
      const target = view.computers[0]!;
      const choice = command.choice!;
      if (choice?.kind === 'ordinary' && !target.assistants.some(item => item.kind === 'ordinary' && item.agent === choice.agent)) throw new Error('该电脑未登记所选普通引擎，默认设置未改变。');
      if (choice?.kind === 'preset' && !target.assistants.some(item => item.kind === 'preset' && item.presetId === choice.presetId)) throw new Error('预设未启用或不属于所选电脑，默认设置未改变。');
      this.store.setWorkerDefault(command.targetId!, choice);
      const saved = this.store.workerDefault(command.targetId!);
      if (!saved) return `已清除${target.label} [${target.targetId}]默认助手：未设置。`;
      if (saved.kind === 'follow') return `已设置${target.label} [${target.targetId}]默认助手：跟随当前主控的后端、模型和强度。`;
      const agentName = (agent: WorkerAgentName) => agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : 'DSH';
      const effort = saved.effort ? ` · 强度 ${saved.effort}` : '';
      if (saved.kind === 'ordinary') return `已设置${target.label} [${target.targetId}]默认普通助手：${agentName(saved.agent)} · ${saved.model ?? 'CLI 默认模型'}${effort}。`;
      const preset = target.assistants.filter(item => item.kind === 'preset').find(item => item.presetId === saved.presetId)!;
      return `已设置${target.label} [${target.targetId}]默认助手：${preset.label ?? saved.presetId}（${agentName(preset.agent)} · ${preset.model}${effort}）。`;
    }
    if (command.targetId && !('choice' in command)) {
      const computer = view.computers[0]!;
      const candidates = await this.numberedWorkerCandidates(computer);
      const result = [`${computer.label} [${computer.targetId}] · 默认：${workerChoiceText(computer.defaultAssistant)}`,
        ...candidates.map((item, i) => `${i + 1}. ${item.label}`),
        `/default agentworker ${computer.targetId} 序号 [强度] 设置；编号绑定本次清单，变化或重启后须重新查看。`,
        '普通模型来自该电脑CLI目录；目录读取失败的引擎不编入序号，可继续使用原来的名称写法。'];
      this.numberedWorkers.remember(command.targetId, candidates);
      return result.join('\n');
    }
    const lines = view.computers.map(computer => [
      `${computer.label} [${computer.targetId}] · 默认：${workerChoiceText(computer.defaultAssistant)}`,
      `普通助手：${computer.assistants.filter(item => item.kind === 'ordinary').map(item => item.agent).join('、') || '无'}（明确选择模型与强度）`,
      ...computer.assistants.filter(item => item.kind === 'preset').map(item => `预设：${item.label} [${item.presetId}] · ${item.agent} · ${item.model}`),
    ].join('\n'));
    return ['各电脑默认助手与登记候选', ...lines, workerDefaultUsage].join('\n\n');
  }
  private async numberedWorkerCandidates(computer: Awaited<ReturnType<ControllerRuntime['workerChoices']>>['computers'][number]) {
    const workspace = this.config.contextWorkspace ?? this.config.workspace;
    const candidates: Array<{ choice: WorkerChoice; label: string }> = [];
    if (computer.targetId === 'local') candidates.push({ choice: { kind: 'follow' }, label: '跟随当前主控' });
    for (const item of computer.assistants) if (item.kind === 'preset') {
      candidates.push({ choice: { kind: 'preset', presetId: item.presetId, effort: null },
        label: `预设 ${item.label ?? item.presetId} · ${item.agent} · ${item.model} [${item.presetId}]` });
    }
    const ordinary = await Promise.all(computer.assistants.filter(item => item.kind === 'ordinary').map(async item => {
      if (item.agent === 'dsh') return [{ choice: workerChoice({ kind: 'ordinary', agent: 'dsh' }), label: '普通 dsh · CLI 默认模型' }];
      try {
        const binding = await this.callbacks.targetCatalog?.resolveTarget(workspace, computer.targetId, item.agent);
        const adapter = binding ? this.callbacks.targetCatalog!.adapterFor(binding) : this.adapters[item.agent];
        const info = await adapter.getModelInfo?.(binding?.cwd ?? workspace);
        const ids = [...new Set((info?.models ?? []).map(model => model.id).filter(isModelId))];
        return ids.map(model => ({ choice: { kind: 'ordinary' as const, agent: item.agent, model, effort: null }, label: `普通 ${item.agent} · ${model}` }));
      } catch { return []; }
    }));
    return [...candidates, ...ordinary.flat()];
  }
  private normalizeWorkerArgs(input: Record<string, unknown>): Record<string, unknown> {
    const { assistant, ...args } = input;
    const targetId = workerTargetId(args.targetId ?? 'local');
    if (assistant !== undefined && ['agent', 'model', 'presetId'].some(key => args[key] !== undefined)) throw new Error('assistant 与旧版 agent/model/presetId 参数不能混用。');
    if (assistant === undefined && args.presetId !== undefined) return args; // Cached old tools may infer the machine from an explicit preset.
    if (assistant === undefined && (args.agent !== undefined || args.model !== undefined)) {
      if (args.agent === 'dsh') {
        workerChoice({ kind: 'ordinary', agent: args.agent, model: args.model, effort: args.effort });
        return { ...args, agent: 'dsh', model: undefined, effort: args.effort ?? 'default' };
      }
      if (targetId !== 'local' && (args.agent === undefined || typeof args.model !== 'string' || args.model === 'default'))
        throw new Error('远端普通助手必须明确指定 agent 和 model；或使用 assistant.kind=default 选择该电脑已设置的默认。');
      return targetId === 'local' ? args : { ...args, effort: args.effort ?? 'default' };
    }
    let choice: WorkerChoice | null;
    if (assistant === undefined || isObject(assistant) && assistant.kind === 'default') {
      if (assistant !== undefined && Object.keys(assistant as object).some(key => key !== 'kind')) throw new Error('default 助手不能混入普通或预设选择字段。');
      choice = this.store.workerDefault(targetId);
      if (!choice) throw new Error(`电脑 ${targetId} 尚未设置默认助手，未派发；请从 bridge_list_targets 的该电脑清单明确选择 ordinary 或 preset。`);
    } else choice = workerChoice(assistant);
    if (choice.kind === 'follow') {
      if (targetId !== 'local') throw new Error('远端不支持隐式跟随主控。');
      return { ...args, targetId };
    }
    if (isObject(assistant) && assistant.effort !== undefined && args.effort !== undefined) throw new Error('effort 只能指定一次。');
    const effort = args.effort ?? choice.effort ?? 'default';
    return choice.kind === 'preset' ? { ...args, targetId, presetId: choice.presetId, effort }
      : { ...args, targetId, agent: choice.agent, model: choice.model ?? undefined, effort };
  }
  /** No model or worker is needed for owner-maintained Markdown. */
  private async initializeDocuments(turn: AgentTurn): Promise<unknown> {
    const origin = { ...this.origin(turn), purpose: 'workspace-context' as const };
    await this.start();
    if (turn.signal.aborted || this.closed || this.stopping) throw new Error('工作区载入已取消');
    const previous = this.store.getWorkspaceInitialization(origin.conversationId);
    if (previous !== undefined) return previous;
    const created = this.registry.createContext(origin);
    try {
      const context = JSON.parse(readFileSync(created.contextPath, 'utf8')) as TaskContextFile;
      const hex = createHash('sha256').update('workspace-documents:' + origin.conversationId).digest('hex');
      const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
      const documents = controllerDocuments(this.config.contextWorkspace ?? this.config.workspace, { agent: turn.conversation.agent });
      const task = this.registry.register(context, documents.kind === 'workspace' ? '工作区文件载入' : '主控协议载入', id);
      const result = documents.errors.length ? '工作区文件未完整载入：\n' + documents.errors.join('\n')
        : documents.kind === 'workspace' ? '桥已直接载入 README.md 和 MEMORY.md 完整原文，无需初始化助手。\n' + documents.files.join('\n')
        : '桥已提供外部主控协议和工具目录；客户端使用自己的 README。';
      const receipt = { kind: 'workspace-documents', taskId: task.taskId, status: documents.errors.length ? 'failed' : 'completed' };
      this.store.saveWorkspaceInitialization(origin.conversationId, receipt);
      this.registry.acceptObservedResult(task.taskId, documents.errors.length ? 'failed' : 'completed', result);
      await this.notify(task.taskId);
      return receipt;
    } finally { this.registry.closeContext(created.contextId); }
  }
  /** Only historical continuation needs a trusted, silent reading worker. */
  async initializeWorkspace(turn: AgentTurn): Promise<unknown> {
    const handoffs = new SessionHandoffs(this.config.dataDir);
    if (!handoffs.get(turn.conversation, this.origin(turn).channelId)) return this.initializeDocuments(turn);
    return this.coalescedDispatch(turn, 'bridge_start_worker', { title: '工作区上下文', cwd: this.config.contextWorkspace ?? this.config.workspace, prompt: handoffs.prompt(turn.conversation, this.origin(turn).channelId), imagePaths: [] }, undefined, true);
  }
  async invoke(turn: AgentTurn, name: string, input: unknown, callId?: string): Promise<unknown> {
    return this.coalescedDispatch(turn, name, input, callId);
  }
  private coalescedDispatch(turn: AgentTurn, name: string, input: unknown, callId?: string, workspaceInitialization = false): Promise<unknown> {
    const origin = this.origin(turn);
    const key = workspaceInitialization ? `workspace-context:${origin.conversationId}` : callId ? `${origin.conversationId}:${callId}` : null;
    if (!key) return this.dispatch(turn, name, input, callId, workspaceInitialization);
    const fingerprint = createHash('sha256').update(canonical({ name, input })).digest('hex');
    const previous = this.dispatches.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.reject(new Error('重复工具调用的参数发生变化，拒绝再次派发'));
      return previous.promise;
    }
    const promise = this.dispatch(turn, name, input, callId, workspaceInitialization).finally(() => {
      if (this.dispatches.get(key)?.promise === promise) this.dispatches.delete(key);
    });
    this.dispatches.set(key, { fingerprint, promise });
    return promise;
  }
  private async dispatch(turn: AgentTurn, name: string, input: unknown, callId?: string, workspaceInitialization = false): Promise<unknown> {
    if (this.closed || this.stopping) throw new Error('主控执行服务正在关闭');
    if (!tools.has(name) && name !== 'bridge_reply_executor_message') throw new Error('未知桥调度工具');
    if (this.isDraining() && ['bridge_register_watch', 'bridge_start_worker', 'bridge_continue_worker', 'bridge_schedule_worker', 'bridge_schedule_controller', 'bridge_schedule_message', 'bridge_update_schedule', 'bridge_adopt_native_session'].includes(name)) throw new Error('桥正在安全重启，已暂停新派发；请在恢复后继续。');
    const contextOrigin = this.origin(turn);
    await this.start();
    this.origin(turn);
    if (turn.signal.aborted || this.closed || this.stopping) throw new Error('主控会话已停止或执行服务正在关闭');
    const origin: TaskOrigin = workspaceInitialization ? { ...contextOrigin, purpose: 'workspace-context' } : contextOrigin;
    if (name === 'bridge_reply_executor_message') {
      const args = object(input, ['messageId', 'text']);
      return this.messenger.reply(origin.userId, text(args.messageId, '消息 ID', 100), text(args.text, '答复正文', 64 * 1024));
    }
    const key = workspaceInitialization || callId === undefined ? null : `${origin.conversationId}:${text(callId, '工具调用编号', 512)}`;
    const fingerprint = createHash('sha256').update(canonical({ name, input })).digest('hex');
    if (workspaceInitialization) {
      const previous = this.store.getWorkspaceInitialization(origin.conversationId);
      if (previous !== undefined) { if (!this.started) await this.start(); return previous; }
      if (this.callbacks.targetCatalog) {
        try { await this.callbacks.targetCatalog.listTargets(this.config.contextWorkspace ?? this.config.workspace, true); }
        catch (error) { this.error(new Error(`工作区执行目标登记刷新失败，未改变执行目标或回退本机：${error instanceof Error ? error.message : String(error)}`, { cause: error })); }
      }
    } else if (key) {
      const previous = this.store.getCall(key, fingerprint);
      if (previous !== undefined) {
        if (name === 'bridge_adopt_native_session' && previous && typeof previous === 'object'
          && 'status' in previous && (previous.status === 'adopting' || previous.status === 'idle') && 'workerId' in previous && typeof previous.workerId === 'string') {
          const worker = this.store.getWorker(previous.workerId);
          if (!worker?.adoption) throw new Error('此前接管登记已失效，需重新查询会话');
          if (!this.workerScope(worker, origin)) throw new Error('此前接管不属于当前父会话');
          return this.completeAdoption(previous.workerId);
        }
        return previous;
      }
    }
    if (watchNames.includes(name)) {
      return this.store.transaction(() => {
        const result = this.watches.invoke(name, input, origin);
        if (key) this.store.saveCall(key, fingerprint, result);
        return result;
      });
    }
    if (name === 'bridge_list_native_sessions' || name === 'bridge_read_native_session') {
      const args = object(input, name === 'bridge_list_native_sessions'
        ? ['targetId', 'agent', 'cwd', 'cursor', 'limit', 'query'] : ['targetId', 'agent', 'nativeId', 'profile', 'limit']);
      const agent = this.nativeAgent(args.agent); const targetId = args.targetId === undefined ? 'local' : text(args.targetId, 'targetId', 256);
      const catalog = this.callbacks.targetCatalog;
      if (!catalog?.listNativeSessions || !catalog.readNativeSession) throw new Error('桥尚未配置原生会话管理服务');
      await this.authorizeNativeAccess(origin, targetId);
      const binding = await this.resolveTarget(origin.cwd, targetId, agent);
      const limit = args.limit === undefined ? name === 'bridge_list_native_sessions' ? 12 : 4 : args.limit;
      if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 20) throw new Error('limit 必须是 1–20 的整数');
      if (name === 'bridge_list_native_sessions') return { targetId, ...(await catalog.listNativeSessions(binding, origin.userId, {
        limit: Number(limit), ...(args.cwd === undefined ? {} : { cwd: text(args.cwd, 'cwd', 8192) }),
        ...(args.cursor === undefined ? {} : { cursor: text(args.cursor, 'cursor', 2048) }),
        ...(args.query === undefined ? {} : { query: text(args.query, 'query', 256) }),
      })) };
      return { targetId, ...(await catalog.readNativeSession(binding, origin.userId, this.nativeRef(args), { limit: Number(limit) })) };
    }
    if (name === 'bridge_adopt_native_session') {
      const args = object(input, ['targetId', 'agent', 'nativeId', 'profile', 'expectedRevision', 'title']);
      const ref = this.nativeRef(args); const targetId = args.targetId === undefined ? 'local' : text(args.targetId, 'targetId', 256);
      const expectedRevision = text(args.expectedRevision, 'expectedRevision', 256);
      const catalog = this.callbacks.targetCatalog;
      if (!catalog?.readNativeSession || !catalog.adoptNativeSession) throw new Error('桥尚未配置原生会话管理服务');
      await this.authorizeNativeAccess(origin, targetId);
      const binding = await this.resolveTarget(origin.cwd, targetId, ref.agent);
      if (targetId === 'local' && ref.agent === origin.agent && ref.nativeId === origin.nativeId) throw new Error('主控不能把自己登记为执行子 Agent');
      const pending = this.store.workers().find(worker => worker.agent === ref.agent && (worker.target?.id ?? 'local') === targetId
        && worker.nativeId === ref.nativeId && worker.origin.userId === origin.userId && worker.adoption?.status === 'pending');
      if (pending) {
        if (!this.workerScope(pending, origin)) throw new Error('此会话正在其他父会话中接管，请先核对该次接管结果');
        if (pending.adoption!.expectedRevision !== expectedRevision) throw new Error('待确认接管的版本与请求不一致，请先查询原接管结果');
        const result = await this.completeAdoption(pending.id); if (key) this.store.saveCall(key, fingerprint, result); return result;
      }
      const candidate = await catalog.readNativeSession(binding, origin.userId, ref, { limit: 1 });
      if (candidate.nativeId !== ref.nativeId || candidate.ref.agent !== ref.agent || candidate.ref.profile !== ref.profile) throw new Error('原生会话身份与请求不一致');
      if (candidate.revision !== expectedRevision) throw new Error('会话在检查后发生变化，请重新核实状态');
      if (candidate.health !== 'healthy') throw new Error(`原生会话尚不能接管：${candidate.reason ?? candidate.health}`);
      const previous = this.store.workers().filter(worker => worker.agent === ref.agent && (worker.target?.id ?? 'local') === targetId
        && worker.nativeId === ref.nativeId && !worker.supersededBy);
      for (const worker of previous) {
        if (worker.origin.userId !== origin.userId) throw new Error('此会话由其他用户持有，不能接管');
        if (worker.blocked || worker.handoffPending || worker.adoption?.status === 'pending' || this.active.has(worker.id)
          || this.store.jobs(worker.id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))) throw new Error('原会话仍忙碌或停止状态未确认，不能接管');
      }
      const existing = previous.find(worker => this.workerScope(worker, origin) && worker.ownership !== 'user');
      if (existing) {
        const result = this.adoptionResult(existing); if (key) this.store.saveCall(key, fingerprint, result); return result;
      }
      if (previous.some(worker => worker.target?.preset || worker.target?.sessionVisibility) && !candidate.execution) throw new Error('目标未返回原助手配置，不能接回成普通助手；请先更新执行器。');
      const worker: ControllerWorker = { id: randomUUID(), origin, agent: ref.agent, nativeId: ref.nativeId,
        cwd: candidate.cwd, title: args.title === undefined ? candidate.title : text(args.title, 'title', 1024),
        model: candidate.execution ? candidate.execution.model : candidate.model, actualModel: candidate.actualModel ?? candidate.model,
        effort: candidate.execution ? candidate.execution.effort : candidate.effort, actualEffort: candidate.effort,
        ...(candidate.execution?.modelPolicy ? { modelPolicy: candidate.execution.modelPolicy } : {}),
        target: { ...binding, cwd: candidate.cwd, ...(candidate.execution?.preset ? { preset: candidate.execution.preset } : {}),
          ...(candidate.execution?.sessionVisibility ? { sessionVisibility: candidate.execution.sessionVisibility } : {}) }, ownership: 'bridge', imagePaths: [], wakeAllowed: true, blocked: true,
        createdAt: this.timestamp(), updatedAt: this.timestamp(), adoption: { id: randomUUID(), ref, expectedRevision,
          status: 'pending', previousWorkers: previous.map(value => value.id), ...(key ? { callKey: key } : {}) } };
      this.store.transaction(() => {
        for (const prior of previous) {
          const current = this.store.getWorker(prior.id)!;
          if (current.handoffPending || current.blocked || this.active.has(prior.id) || this.store.jobs(prior.id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))) throw new Error('原持有者在交接准备期间开始了工作');
          current.handoffPending = true; this.store.saveWorker(current);
        }
        this.store.addWorker(worker);
        if (key) this.store.saveCall(key, fingerprint, { workerId: worker.id, status: 'adopting', nativeId: ref.nativeId, targetId });
      });
      return this.completeAdoption(worker.id);
    }
    if (name === 'bridge_check_capabilities') {
      const args = object(input, ['targetId', 'agent', 'capabilityId', 'refresh']);
      if (args.agent !== undefined && args.agent !== 'codex' && args.agent !== 'claude') throw new Error('agent 必须是 codex 或 claude');
      if (args.refresh !== undefined && typeof args.refresh !== 'boolean') throw new Error('refresh 必须是布尔值');
      if (!this.callbacks.onCheckCapabilities) throw new Error('桥尚未配置能力体检服务');
      // Read-only probes must reflect current readiness, never a historical call journal.
      return this.callbacks.onCheckCapabilities(this.config.contextWorkspace ?? this.config.workspace, {
        ...(args.targetId === undefined ? {} : { targetId: text(args.targetId, 'targetId', 256) }),
        ...(args.agent === undefined ? {} : { agent: args.agent }),
        ...(args.capabilityId === undefined ? {} : { capabilityId: text(args.capabilityId, 'capabilityId', 256) }),
        ...(args.refresh === undefined ? {} : { refresh: args.refresh }),
      });
    }
    if (name === 'bridge_list_targets') {
      const args = object(input, ['refresh', 'targetId', 'agent', 'query', 'includePresets', 'details']);
      if (args.refresh !== undefined && typeof args.refresh !== 'boolean') throw new Error('refresh 必须是布尔值');
      if (args.agent !== undefined && !isWorkerAgent(args.agent)) throw new Error('agent 无效');
      if (args.includePresets !== undefined && typeof args.includePresets !== 'boolean') throw new Error('includePresets 必须是布尔值');
      if (args.details !== undefined && typeof args.details !== 'boolean') throw new Error('details 必须是布尔值');
      const view = await this.workerChoices({ ...(args.targetId === undefined ? {} : { targetId: workerTargetId(args.targetId) }),
        ...(args.agent === undefined ? {} : { agent: args.agent as WorkerAgentName }), ...(args.query === undefined ? {} : { query: text(args.query, '预设查询', 200) }),
        includePresets: args.includePresets !== false, refresh: args.refresh !== false, details: args.details === true });
      if (key) this.store.saveCall(key, fingerprint, view);
      return view;
    }
    if (name === 'bridge_handoff_worker') {
      const args = object(input, ['workerId']);
      const worker = this.ownedWorker(origin, args.workerId);
      this.assertBridgeOwnership(worker);
      if (worker.blocked || this.active.has(worker.id) || this.retirementPending(worker.id) || this.store.jobs(worker.id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))
        || this.store.supplements().some(value => value.workerId === worker.id && ['pending', 'steering'].includes(value.status))) {
        throw new Error('只能交接已确认空闲的子 Agent；活动、排队或未知任务需要先处理');
      }
      if (!worker.nativeId) throw new Error('子 Agent 尚未建立真实原生会话，不能交接');
      if (worker.agent === 'dsh') throw new Error('DSH 目前支持桥内续聊。');
      if (!this.callbacks.targetCatalog) throw new Error('桥尚未配置会话交接服务');
      const binding = worker.target ?? await this.resolveTarget(worker.cwd, 'local', worker.agent, worker.cwd);
      const initial = { workerId: worker.id, target: binding, nativeId: worker.nativeId, status: 'handing-off' };
      this.store.transaction(() => {
        const current = this.store.getWorker(worker.id)!;
        this.assertBridgeOwnership(current);
        if (current.blocked || this.active.has(worker.id) || this.retirementPending(worker.id) || this.store.jobs(worker.id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))
          || current.nativeId !== worker.nativeId) throw new Error('子 Agent 状态在交接准备期间发生变化，未执行交接');
        Object.assign(worker, current); worker.handoffPending = true;
        this.store.saveWorker(worker); if (key) this.store.saveCall(key, fingerprint, initial);
      });
      try {
        const proof = await this.callbacks.targetCatalog.handoff(binding, worker.nativeId, worker.cwd, worker.agent);
        if (proof.stopped !== true || proof.targetId !== binding.id || proof.nativeId !== worker.nativeId
          || proof.cwd !== worker.cwd || proof.agent !== worker.agent || !proof.resumeCommand) throw new Error('交接服务没有返回匹配的真实目标与原生会话证明');
        const result = { workerId: worker.id, ownership: 'user', status: 'handed-off', target: binding, ...proof };
        this.store.transaction(() => { worker.target = binding; worker.ownership = 'user'; worker.handoffPending = false; worker.updatedAt = this.timestamp(); this.store.saveWorker(worker); if (key) this.store.updateCall(key, result); });
        return result;
      } catch (error) {
        worker.blocked = true; this.store.saveWorker(worker);
        if (key) this.store.updateCall(key, { ...initial, status: 'uncertain', reason: '交接状态未确认；未自动重试，也不能继续旧子 Agent。' });
        throw error;
      }
    }
    if (name === 'bridge_request_restart') {
      object(input, []);
      if (!this.callbacks.onRequestRestart) throw new Error('桥尚未配置安全重启服务');
      if (key) this.store.saveCall(key, fingerprint, { accepted: false, status: 'registering' });
      try {
        const result = await this.callbacks.onRequestRestart(origin);
        if (key) this.store.updateCall(key, result);
        return result;
      } catch (error) {
        if (key) this.store.updateCall(key, { accepted: false, status: 'uncertain', reason: '重启登记结果未确认；请查询状态，不自动重复登记。' });
        throw error;
      }
    }
    if (name === 'bridge_cancel_worker') {
      const args = object(input, ['workerId', 'reason']);
      const worker = this.store.getWorker(text(args.workerId, 'workerId', 256));
      if (!worker || !this.workerScope(worker, origin) && !this.canArchiveOldWorker(worker, origin)) {
        throw new Error('子 Agent 不属于当前用户和父会话，或不符合旧会话异常助手归档条件');
      }
      const currentConversation = this.workerScope(worker, origin);
      this.assertBridgeOwnership(worker);
      const reason = args.reason === undefined ? '主控取消了此子 Agent 的任务' : text(args.reason, '取消原因', 4096);
      const scope = worker.target?.transport === 'ssh' ? 'remote-agent-process' : 'local-agent-process';
      const initial = { workerId: worker.id, status: 'cancelling', stopped: false, scope, target: worker.target ?? null, nativeId: worker.nativeId };
      this.store.transaction(() => {
        if (currentConversation) this.requestCancellation(worker.id, reason);
        if (key) this.store.saveCall(key, fingerprint, initial);
      });
      const stopped = currentConversation ? await this.stopWorker(worker.id, reason) : await this.confirmUncertainWorkerStopped(worker);
      const archived = stopped ? this.store.archiveStoppedWorker(worker.id, reason) : null;
      await this.workCountsChanged();
      const result = { workerId: worker.id, status: stopped ? 'cancelled' : 'uncertain', stopped, scope, target: worker.target ?? null, nativeId: worker.nativeId,
        ...(archived ? { archivedAt: archived.archivedAt, archiveReason: archived.archiveReason } : {}),
        remoteEffects: '远端自行启动的后台进程或已发生的改动需要另行核对' };
      if (key) this.store.updateCall(key, result);
      return result;
    }
    if (name === 'bridge_continue_worker') {
      const args = object(input, ['workerId', 'prompt', 'imagePaths', 'delivery', 'model', 'effort']);
      if (args.delivery !== undefined && args.delivery !== 'current' && args.delivery !== 'next') throw new Error('delivery 必须是 current 或 next');
      const worker = this.ownedWorker(origin, args.workerId);
      this.assertBridgeOwnership(worker);
      if (worker.blocked && !worker.archivedAt && !worker.handoffPending) {
        await this.confirmUncertainStops();
        this.reconcileInterruptedWorker(worker.id);
        worker.blocked = this.store.getWorker(worker.id)!.blocked;
      }
      if (worker.blocked) {
        if (this.store.jobs(worker.id).some(job => job.status === 'uncertain' && job.nativeResult)) throw new Error('【桥】报告已保存，会话待核对；请先核对退出状态和已发生的操作。');
        throw new Error('此子 Agent 上一轮结果未知，已暂停；不能自动续接旧原生会话。请新起核查子 Agent，确认进程及已发生的操作。旧任务不会自动重做。');
      }
      const images = this.images(turn, worker.agent, args.imagePaths, worker);
      const prompt = text(args.prompt, '任务内容', 128 * 1024);
      const active = this.active.get(worker.id);
      const unsettled = active && this.store.getJob(active.job.id)?.status === 'running';
      // A subsequent queued round inherits the latest queued selection; a current-round supplement uses the active selection.
      const inherited = args.delivery === 'next' || !unsettled ? this.store.jobs(worker.id).filter(job => job.status === 'queued').at(-1)?.execution : undefined;
      if (worker.target?.preset && args.model !== undefined && args.model !== worker.target.preset.model) throw new Error('预设助手不能更换模型；请明确新建另一个预设助手。');
      const execution = { model: args.model === 'default' ? await this.defaultWorkerModel(turn, worker.agent)
          : this.selectedWorkerModel(args.model, inherited?.model === undefined ? worker.model : inherited.model),
        effort: this.selectedWorkerEffort(args.effort, worker.agent, inherited?.effort === undefined ? worker.effort : inherited.effort),
        ...((args.model === undefined && (inherited ? inherited.modelPolicy : worker.modelPolicy) === 'cli-default') ? { modelPolicy: 'cli-default' as const } : {}) };
      // Resolving an unconfigured bridge default may await local metadata. Do not act on an obsolete worker/turn.
      this.origin(turn);
      const afterSelection = this.ownedWorker(origin, worker.id);
      this.assertBridgeOwnership(afterSelection);
      if (afterSelection.blocked || afterSelection.model !== worker.model || afterSelection.effort !== worker.effort
        || afterSelection.modelPolicy !== worker.modelPolicy || this.active.get(worker.id) !== active
        || Boolean(active && this.store.getJob(active.job.id)?.status === 'running') !== Boolean(unsettled)) {
        throw new Error('确定默认模型期间子 Agent 状态已改变，本次未发送或排队；请核对后重试。');
      }
      if (unsettled && args.delivery !== 'next' && (execution.model !== worker.model || execution.effort !== worker.effort || execution.modelPolicy !== worker.modelPolicy)) throw new Error('运行中的 Agent 不能在当前轮切换模型或强度；请用 delivery=next 为下一轮设置参数。');
      if (unsettled && args.delivery !== 'next') {
        const supplement: ControllerSupplement = { id: randomUUID(), workerId: worker.id, jobId: active.job.id, origin, prompt, imagePaths: images,
          status: !this.adapter(worker).steer ? 'unsupported' : active.abort.signal.aborted ? 'cancelled' : !active.executing ? 'not_delivered' : 'pending',
          ...(key ? { callKey: key } : {}), createdAt: this.timestamp(), updatedAt: this.timestamp() };
        supplement.reason = supplement.status === 'unsupported' ? '此后端未支持工作中输入；未发送。可明确使用 delivery=next。'
          : supplement.status === 'cancelled' ? '该任务正在停止；未发送。'
          : supplement.status === 'not_delivered' ? '当前轮已经结束；未发送。可明确使用 delivery=next。' : '等待当前原生轮次接收点；尚未确认送达。';
        const result = this.supplementResult(supplement);
        this.store.transaction(() => { this.store.saveSupplement(supplement); if (key) this.store.saveCall(key, fingerprint, result); });
        if (supplement.status === 'pending') this.pumpSupplements(worker.id, active);
        return result;
      }
      const queueBefore = this.store.jobs(worker.id).filter(job => job.status === 'queued').map(job => [job.id, job.execution]);
      await this.validateWorkerSelection(worker, execution);
      this.origin(turn);
      const latest = this.ownedWorker(origin, worker.id);
      this.assertBridgeOwnership(latest);
      const currentActive = this.active.get(worker.id);
      if (this.closed || this.stopping || this.isDraining() || latest.blocked || (currentActive !== active && !(active && !unsettled && !currentActive))
        || latest.model !== worker.model || latest.effort !== worker.effort || latest.modelPolicy !== worker.modelPolicy
        || canonical(this.store.jobs(worker.id).filter(job => job.status === 'queued').map(job => [job.id, job.execution])) !== canonical(queueBefore)) {
        throw new Error('校验期间子会话或队列状态已改变，未排队；请按当前状态重试。');
      }
      const job = this.makeJob(latest, origin, prompt, images, execution);
      const result = { workerId: worker.id, jobId: job.id, status: 'queued', delivery: 'next', nativeId: worker.nativeId,
        agent: worker.agent, model: execution.model, effort: execution.effort, target: worker.target ?? null, sessionVisibility: worker.target?.sessionVisibility ?? 'legacy', ownership: worker.ownership ?? 'bridge' };
      this.store.transaction(() => {
        latest.imagePaths = [...new Set([...latest.imagePaths, ...images])]; latest.updatedAt = this.timestamp();
        this.store.saveWorker(latest); this.store.addJob(job); if (key) this.store.saveCall(key, fingerprint, result);
      });
      if (!this.started) await this.start();
      this.kick(worker.id);
      await this.workCountsChanged();
      return result;
    }
    if (name === 'bridge_schedule_message') {
      const args = object(input, ['afterSeconds', 'dueAt', 'title', 'text', 'targetId']);
      const dueAt = this.dueAt(args), targetId = text(args.targetId, '接收目标', 512);
      // Keep the original message, including intentional whitespace; never use the instruction-trimming helper.
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 16000 || args.text.includes('\0')) throw new Error('发送正文须为 1–16000 字的有效文字');
      if (!this.callbacks.prepareScheduledMessage || !this.callbacks.sendScheduledMessage) throw new Error('桥未配置定时直接发送服务');
      const title = args.title === undefined ? '定时消息' : text(args.title, '计划名称', 1024);
      const message = await this.callbacks.prepareScheduledMessage(turn, targetId);
      this.origin(turn); turn.signal.throwIfAborted();
      if (this.closed || this.stopping || this.isDraining() || this.store.isConversationPaused(origin.conversationId)) throw new Error('准备期间会话已停止或正在切换，未登记消息');
      const value: ControllerSchedule = { id: randomUUID(), kind: 'message', origin: { ...origin, purpose: 'schedule', scheduleKind: 'message' },
        title, text: args.text, dueAt, status: 'pending', taskId: null, message, createdAt: this.timestamp(), updatedAt: this.timestamp() };
      return this.store.transaction(() => { this.store.addSchedule(value); const receipt = this.scheduleView(value, true); if (key) this.store.saveCall(key, fingerprint, receipt); return receipt; });
    }
    if (['bridge_list_schedules', 'bridge_cancel_schedule', 'bridge_update_schedule'].includes(name)) {
      const args = object(input, name === 'bridge_list_schedules' ? ['scheduleId', 'includeFinished', 'limit', 'offset']
        : name === 'bridge_cancel_schedule' ? ['scheduleId'] : ['scheduleId', 'afterSeconds', 'dueAt']);
      if (args.includeFinished !== undefined && typeof args.includeFinished !== 'boolean') throw new Error('includeFinished 必须是布尔值');
      const id = args.scheduleId === undefined ? undefined : text(args.scheduleId, 'scheduleId', 256);
      const value = id ? this.store.getSchedule(id) : null;
      if (id && (!value || value.watchId || !this.scheduleScope(value, origin))) throw new Error('计划不属于当前 Bot、用户或聊天入口');
      const limit = args.limit ?? 20, offset = args.offset ?? 0;
      if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 100 || !Number.isSafeInteger(offset) || Number(offset) < 0) throw new Error('计划分页参数无效');
      let result: unknown;
      this.store.transaction(() => {
        if (name === 'bridge_list_schedules') {
          const all = this.store.schedules().filter(value => !value.watchId && this.scheduleScope(value, origin)
            && (args.includeFinished || ['pending', 'dispatching', 'running'].includes(value.status) || value.kind === 'message' && ['uncertain', 'failed'].includes(value.status)));
          result = { schedules: value ? [this.scheduleView(value, true)] : all.slice(Number(offset), Number(offset) + Number(limit)).map(value => this.scheduleView(value)),
            total: value ? 1 : all.length, nextOffset: !value && all.length > Number(offset) + Number(limit) ? Number(offset) + Number(limit) : null };
        }
        else {
          if (!value) throw new Error('必须指定 scheduleId');
          if (name === 'bridge_cancel_schedule' && value.status === 'cancelled') result = this.scheduleView(value);
          else {
            if (value.status !== 'pending') throw new Error(value.kind === 'message' ? `定时消息已${value.status}，不能取消或改期；请先核对回执，不重复发送` : `计划已${value.status}，不能取消或改期；运行中的助手请使用 bridge_cancel_worker`);
            if (name === 'bridge_cancel_schedule') value.status = 'cancelled'; else value.dueAt = this.dueAt(args);
            value.updatedAt = this.timestamp(); this.store.saveSchedule(value); result = this.scheduleView(value);
          }
        }
        if (key) this.store.saveCall(key, fingerprint, result);
      });
      return result;
    }
    let target: ExecutionTargetBinding | undefined;
    let preparedWorker: ControllerWorker | undefined;
    if (name === 'bridge_start_worker' || name === 'bridge_schedule_worker') {
      const args = this.normalizeWorkerArgs(object(input, ['title', 'prompt', 'cwd', 'assistant', 'agent', 'model', 'effort', 'imagePaths', 'targetId', 'presetId', 'sessionVisibility', ...(name === 'bridge_schedule_worker' ? ['afterSeconds', 'dueAt'] : [])]));
      const presetTarget = args.presetId === undefined ? undefined : await (async () => {
        if (!this.callbacks.targetCatalog?.resolvePreset) throw new Error('当前执行器未支持预设派发。');
        const workspace = this.config.contextWorkspace ?? this.config.workspace, id = text(args.presetId, '预设 ID', 96);
        if (args.targetId !== undefined && this.callbacks.targetCatalog.listPresets) {
          const registered = (await this.callbacks.targetCatalog.listPresets(workspace)).find(preset => preset.id === id);
          if (!registered || registered.targetId !== args.targetId) throw new Error('预设与所选电脑冲突或未登记，未连接远端、未派发。');
          if (!registered.enabled) throw new Error('预设尚未启用，未连接远端、未派发。');
        }
        return this.callbacks.targetCatalog.resolvePreset(workspace, id, args.cwd === undefined ? undefined : text(args.cwd, '工作目录', 8192));
      })();
      if (presetTarget && (!presetTarget.preset || (args.targetId !== undefined && args.targetId !== presetTarget.id)
        || (args.agent !== undefined && args.agent !== presetTarget.agent) || (args.model !== undefined && args.model !== presetTarget.preset.model))) throw new Error('预设与显式电脑、后端或模型参数冲突，未派发。');
      if (!presetTarget && args.agent === undefined && turn.conversation.agent === 'external')
        throw new Error('外部主控不能作为执行助手；请将该电脑默认助手登记为 ordinary 或 preset，或明确选择助手。');
      const agent = presetTarget?.agent ?? (args.agent === undefined ? turn.conversation.agent : args.agent);
      if (!isWorkerAgent(agent)) throw new Error('agent 必须是已登记的执行引擎');
      target = presetTarget ?? await this.resolveTarget(turn.conversation.cwd, args.targetId === undefined ? 'local' : text(args.targetId, '执行目标', 256), agent,
        args.cwd === undefined ? undefined : text(args.cwd, '工作目录', 8192));
      target = { ...target, sessionVisibility: sessionVisibility(args.sessionVisibility) ?? 'hidden' };
      if (target.agent !== agent || target.id !== (presetTarget?.id ?? args.targetId ?? 'local')) throw new Error('执行目标服务返回的电脑或引擎与请求不一致');
      if (target.transport === 'local' && (!isAbsolute(target.cwd) || /[\r\n]/.test(target.cwd) || !statSync(target.cwd).isDirectory())) throw new Error('工作目录必须是本机已有目录的绝对路径');
      if (agent === 'dsh' && target.preset && target.sessionVisibility === 'visible') throw new Error('DSH 预设仅支持隐藏会话。');
      const imagePaths = this.images(turn, agent, args.imagePaths);
      const model = presetTarget?.preset?.model ?? (args.model === undefined || args.model === 'default' ? await this.defaultWorkerModel(turn, agent) : this.selectedWorkerModel(args.model, null));
      const effort = this.selectedWorkerEffort(args.effort, agent, !presetTarget && agent === turn.conversation.agent
        ? turn.effort ?? turn.conversation.effort ?? turn.conversation.actualEffort ?? null : null);
      preparedWorker = { id: randomUUID(), origin, agent, model, actualModel: null, target, ownership: 'bridge',
        effort, cwd: target.cwd, title: text(args.title, '任务名称', 1024), nativeId: null,
        imagePaths, wakeAllowed: true, blocked: false,
        createdAt: this.timestamp(), updatedAt: this.timestamp() };
      text(args.prompt, '任务内容', 128 * 1024);
      await this.validateWorkerSelection(preparedWorker);
      this.origin(turn);
      if (turn.signal.aborted || this.closed || this.stopping || this.isDraining()) throw new Error('桥正在关闭或会话已停止，已暂停派发');
    }
    let workerToStart: string | undefined;
    const result = this.store.transaction(() => {
      let result: unknown;
      if (name === 'bridge_start_worker' || name === 'bridge_schedule_worker') {
        const args = object(input, ['title', 'prompt', 'cwd', 'assistant', 'agent', 'model', 'effort', 'imagePaths', 'targetId', 'presetId', 'sessionVisibility', ...(name === 'bridge_schedule_worker' ? ['afterSeconds', 'dueAt'] : [])]);
        const worker = preparedWorker!;
        const job = this.makeJob(worker, origin, text(args.prompt, '任务内容', 128 * 1024), worker.imagePaths);
        if (name === 'bridge_schedule_worker') {
          const scheduledOrigin: TaskOrigin = { ...origin, purpose: 'schedule', scheduleKind: 'worker' };
          worker.origin = scheduledOrigin; job.origin = scheduledOrigin;
          const value: ControllerSchedule = { id: randomUUID(), kind: 'worker', origin: scheduledOrigin, title: worker.title,
            text: job.prompt, dueAt: this.dueAt(args), status: 'pending', taskId: null, worker, job,
            createdAt: this.timestamp(), updatedAt: this.timestamp() };
          job.scheduleId = value.id; this.store.addSchedule(value); result = this.scheduleView(value, true);
        } else {
          this.store.addWorker(worker); this.store.addJob(job); workerToStart = worker.id;
          result = { workerId: worker.id, jobId: job.id, status: 'queued', agent: worker.agent, model: worker.model, effort: worker.effort, nativeId: worker.nativeId, target: worker.target, ownership: worker.ownership, sessionVisibility: worker.target?.sessionVisibility ?? 'legacy' };
        }
      } else if (name === 'bridge_schedule_controller') {
        const args = object(input, ['afterSeconds', 'dueAt', 'title', 'text']);
        const value: ControllerSchedule = { id: randomUUID(), kind: 'controller', origin: { ...origin, purpose: 'schedule', scheduleKind: 'controller' },
          title: args.title === undefined ? '主控自唤醒' : text(args.title, '计划名称', 1024), text: text(args.text, '唤醒提示', 16 * 1024),
          dueAt: this.dueAt(args), status: 'pending', taskId: null, createdAt: this.timestamp(), updatedAt: this.timestamp() };
        this.store.addSchedule(value); result = this.scheduleView(value, true);
      } else {
        const args = object(input, ['workerId', 'limit', 'offset', 'view', 'resultOffset']);
        const details = args.workerId !== undefined;
        const resultOffset = args.resultOffset ?? 0;
        if (!Number.isSafeInteger(resultOffset) || Number(resultOffset) < 0 || !details && args.resultOffset !== undefined) throw new Error('resultOffset 仅用于指定助手的结果分页。');
        const limit = args.limit ?? 10, offset = args.offset ?? 0, view = args.view ?? 'all';
        if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 20
          || !Number.isSafeInteger(offset) || Number(offset) < 0 || !['all', 'active', 'abnormal'].includes(String(view))) throw new Error('助手分页参数无效。');
        if (view === 'abnormal' && (details || origin.groupContext)) throw new Error('跨会话异常助手仅支持私聊列表查询。');
        const all = details ? [this.ownedWorker(origin, args.workerId)] : this.store.workers()
          .filter(worker => view === 'abnormal' ? !worker.archivedAt && this.canArchiveOldWorker(worker, origin)
            : this.workerScope(worker, origin) && (view === 'all' || worker.blocked || this.retirementPending(worker.id)
              || this.store.jobs(worker.id).some(job => ['queued', 'running', 'uncertain'].includes(job.status))))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        const workers = details ? all : all.slice(Number(offset), Number(offset) + Number(limit));
        let previewBytes = 8 * 1024;
        const preview = (value: string): string => {
          const result = listText(value, 256, previewBytes); previewBytes -= Buffer.byteLength(result, 'utf8'); return result;
        };
        result = { total: all.length, hasMore: !details && Number(offset) + workers.length < all.length,
          nextOffset: !details && Number(offset) + workers.length < all.length ? Number(offset) + workers.length : null,
          details: view === 'abnormal' ? '仅显示同一用户待归档的异常助手；明确要求清理后，对指定 ID 使用 bridge_cancel_worker。'
            : 'bridge_list_workers({workerId}) 展开结果与回执；view=active 仅查看活动助手。定时计划用 bridge_list_schedules。', workers: workers.map(worker => {
          const jobs = this.store.jobs(worker.id);
          if (view === 'abnormal') return { workerId: worker.id, title: listText(worker.title, 160), agent: worker.agent,
            targetId: worker.target?.id ?? 'local', processStopped: jobs.filter(job => job.status === 'uncertain').every(job => job.processStopped === true) };
          const latest = worker.blocked ? jobs.findLast(job => job.status === 'uncertain') ?? jobs.at(-1)
            : jobs.findLast(job => ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false) ?? latestWorkerJob(jobs);
          const currentJob = jobs.find(job => job.status === 'running') ?? latest;
          const progress = currentJob?.progress;
          const progressSummary = { observed: !!progress, stage: progress?.stage ?? 'unobserved', jobId: currentJob?.id ?? null,
            lastActivityAt: progress?.lastActivity.at ?? null, activeToolCount: progress?.activeTools.length ?? null,
            oldestToolStartedAt: progress?.activeTools.map(tool => tool.startedAt).sort()[0] ?? null,
            stallNotices: currentJob?.stallNotices?.length ?? 0 };
          const supplements = jobs.flatMap(job => this.store.supplements(job.id));
          const supplementCounts: Record<string, number> = {};
          for (const value of supplements) supplementCounts[value.status] = (supplementCounts[value.status] ?? 0) + 1;
          const active = supplements.filter(value => ['pending', 'steering', 'uncertain'].includes(value.status));
          const history = supplements.filter(value => !['pending', 'steering', 'uncertain'].includes(value.status));
          const receipt = (value: ControllerSupplement) => ({ ...this.supplementResult(value) as Record<string, unknown>,
            reason: value.reason ? listText(value.reason, 256) : null, reasonTruncated: (value.reason?.length ?? 0) > 256 });
          const lastResult = latest?.result == null ? null : controllerWorkerReport(latest.result);
          const lastResultPreview = lastResult == null ? null : preview(lastResult);
          if (details && Number(resultOffset) > (lastResult?.length ?? 0)) throw new Error('resultOffset 超出结果长度。');
          const resultChunk = lastResult == null ? null : listText(lastResult.slice(Number(resultOffset)), 4096);
          if (!details) return { workerId: worker.id, title: listText(worker.title, 160), agent: worker.agent,
            model: worker.actualModel ?? worker.model, target: worker.target ? { id: worker.target.id, label: worker.target.label } : null,
            running: jobs.some(job => job.status === 'running'), queued: jobs.filter(job => job.status === 'queued').length,
            blocked: worker.blocked === true, retiring: this.retirementPending(worker.id),
            ownership: worker.ownership ?? 'bridge', archivedAt: worker.archivedAt ?? null,
            lastStatus: worker.blocked ? 'uncertain' : latest?.status ?? 'idle', lastJobId: latest?.id ?? null,
            progress: progressSummary, hasResult: latest?.result != null, lastResultPreview,
            lastResultPreviewTruncated: lastResult != null && lastResultPreview !== lastResult };
          return { workerId: worker.id, title: worker.title, agent: worker.agent, model: worker.model, actualModel: worker.actualModel,
            source: { kind: worker.origin.groupContext ? 'group' : 'private', channelId: worker.origin.channelId,
              ...(worker.origin.groupContext ? { spaceId: worker.origin.groupContext.spaceId } : {}) },
            target: worker.target ?? null, sessionVisibility: worker.target?.sessionVisibility ?? 'legacy', ownership: worker.ownership ?? 'bridge', handoffPending: worker.handoffPending === true,
            effort: worker.effort, actualEffort: worker.actualEffort ?? null, effortConfiguration: worker.effortConfiguration ?? null, effortMetadata: worker.effortMetadata ?? null, nativeId: worker.nativeId, cwd: worker.cwd, running: jobs.some(job => job.status === 'running'),
            resultKnown: !!latest?.nativeResult, processStopped: latest?.processStopped, retiring: this.retirementPending(worker.id),
            queued: jobs.filter(job => job.status === 'queued').length, blocked: worker.blocked === true,
            ...(jobs.some(job => job.interrupted) ? { recovery: { previousExecutionInterrupted: true, canContinue: !worker.blocked && !worker.archivedAt && worker.ownership !== 'user', instruction: latest?.interrupted ? controllerWorkerReport(latest.result ?? '') : '旧轮次未重放；可以用 bridge_continue_worker 在原会话按最新指令续接，先核对已发生的操作。' } } : {}),
            ...(worker.archivedAt ? { archivedAt: worker.archivedAt, archiveReason: worker.archiveReason } : {}),
            lastStatus: worker.blocked ? 'uncertain' : latest?.status ?? 'idle', lastJobId: latest?.id ?? null,
            startedAt: currentJob?.startedAt ?? null,
            progress: details ? { ...progressSummary, lastActivity: progress?.lastActivity ?? null, lastTool: progress?.lastTool ?? null, activeTools: progress?.activeTools ?? [] } : progressSummary,
            hasResult: latest?.result != null, lastResultPreview,
            lastResultPreviewTruncated: lastResult != null && lastResultPreview !== lastResult, supplementCounts,
            ...(details ? { lastResult: resultChunk, resultOffset, totalResultChars: lastResult?.length ?? 0,
              nextResultOffset: lastResult != null && Number(resultOffset) + resultChunk!.length < lastResult.length ? Number(resultOffset) + resultChunk!.length : null,
              lastResultTruncated: lastResult != null && Number(resultOffset) + resultChunk!.length < lastResult.length, activeSupplements: active.map(receipt),
              supplements: history.slice(-20).map(receipt), supplementsTotal: supplements.length,
              supplementsTruncated: history.length > 20 } : {}) };
        }) };
      }
      if (workspaceInitialization) this.store.saveWorkspaceInitialization(origin.conversationId, result);
      else if (key) this.store.saveCall(key, fingerprint, result);
      return result;
    });
    if (!this.started) await this.start();
    if (workerToStart) this.kick(workerToStart);
    return result;
  }
  private supplementResult(value: ControllerSupplement): unknown {
    return { workerId: value.workerId, jobId: value.jobId, supplementId: value.id, status: value.status, delivery: 'current',
      delivered: value.status === 'accepted', reason: value.reason ?? null, queueAvailable: ['unsupported', 'not_delivered'].includes(value.status) };
  }
  private setSupplement(value: ControllerSupplement, status: ControllerSupplement['status'], reason: string): void {
    const current = this.store.supplements(value.jobId).find(item => item.id === value.id);
    if (current) value.origin = current.origin; // A native receipt can return after parent rebind.
    const previouslyPending = current?.status === 'pending' || current?.status === 'steering';
    value.status = status; value.reason = reason; value.updatedAt = this.timestamp();
    if (previouslyPending && ['not_delivered', 'unsupported', 'uncertain'].includes(status)) value.feedbackPending = true;
    this.store.transaction(() => {
      this.store.saveSupplement(value);
      if (value.callKey) this.store.updateCall(value.callKey, this.supplementResult(value));
      if (status === 'accepted') {
        const worker = this.store.getWorker(value.workerId)!;
        worker.imagePaths = [...new Set([...worker.imagePaths, ...value.imagePaths])]; this.store.saveWorker(worker);
      }
    });
    if (value.feedbackPending) this.publishSupplementFailure(value);
  }
  private publishSupplementFailure(value: ControllerSupplement): void {
    if (!this.callbacks.onSupplementFailure || this.feedbackPublications.has(value.id)) return;
    const pending = Promise.resolve().then(() => this.callbacks.onSupplementFailure!({ ...value })).then(accepted => {
      if (accepted === false || this.closed) return;
      const latest = this.store.supplements(value.jobId).find(item => item.id === value.id);
      if (latest?.feedbackPending) { latest.feedbackPending = false; this.store.saveSupplement(latest); }
    }).catch(error => this.error(error)).finally(() => this.feedbackPublications.delete(value.id));
    this.feedbackPublications.set(value.id, pending);
  }
  private pumpSupplements(workerId: string, state: ActiveWorker): void {
    state.supplements = state.supplements.then(async () => {
      if (!state.ready || !state.executing || state.abort.signal.aborted) return;
      const adapter = this.adapter(this.store.getWorker(workerId)!);
      for (const value of this.store.supplements(state.job.id).filter(value => value.status === 'pending')) {
        if (!state.executing || state.abort.signal.aborted) return;
        this.setSupplement(value, 'steering', '已提交当前原生会话，等待确认；不可重复发送。');
        let result;
        try { result = await adapter.steer!(workerId, { id: value.id, input: [
          { type: 'text', text: value.prompt }, ...value.imagePaths.map(path => ({ type: 'localImage' as const, path })),
        ] }); }
        catch { result = { status: 'uncertain' as const, reason: '补充请求异常；可能已接收，未自动重发。' }; }
        this.setSupplement(value, result.status === 'accepted' ? 'accepted' : result.status === 'uncertain' ? 'uncertain'
          : result.unsupported ? 'unsupported' : 'not_delivered', result.status === 'accepted' ? '原生会话已确认接收；归属当前任务，消费时机由 CLI 决定。'
            : result.status === 'uncertain' ? result.reason : result.reason ?? '原生当前轮未接收；未自动排队，可明确使用 delivery=next。');
      }
    }).catch(error => this.error(error));
  }
  private async settleSupplements(state: ActiveWorker): Promise<void> {
    state.executing = false;
    await state.supplements;
    for (const value of this.store.supplements(state.job.id)) if (value.status === 'pending') this.setSupplement(value,
      state.abort.signal.aborted ? 'cancelled' : 'not_delivered', '当前轮结束或停止前未发送；未自动排队。');
  }
  private makeJob(worker: ControllerWorker, origin: TaskOrigin, prompt: string, imagePaths: string[], execution: ControllerJob['execution'] = { model: worker.model, effort: worker.effort, ...worker.modelPolicy ? { modelPolicy: worker.modelPolicy } : {} }): ControllerJob {
    return { id: randomUUID(), workerId: worker.id, origin, prompt, imagePaths, status: 'queued', taskId: null, result: null,
      cancelReason: null, wakeAllowed: true, execution, createdAt: this.timestamp(), updatedAt: this.timestamp() };
  }
  private kick(workerId: string): void {
    if (!this.started || this.stopping || this.closed || this.isDraining() || this.active.has(workerId) || this.unconfirmedStops.has(workerId) || this.retirementPending(workerId) || this.store.getWorker(workerId)?.blocked || !this.store.nextJob(workerId)) return;
    const worker = this.store.getWorker(workerId)!;
    if (!this.config.allowedUserIds.includes(worker.origin.userId)) return;
    if (worker.ownership === 'user' || worker.handoffPending || (this.store.nextJob(workerId)?.scheduleId && this.store.isConversationPaused(worker.origin.conversationId))) return;
    this.launchJob(workerId, this.store.nextJob(workerId)!);
  }
  private launchJob(workerId: string, job: ControllerJob, recovering = false): void {
    if (this.active.has(workerId)) return;
    const state: ActiveWorker = { job, abort: new AbortController(), done: Promise.resolve(), supplements: Promise.resolve(), ready: false, executing: true, closing: false, recovering };
    this.active.set(workerId, state);
    state.done = Promise.resolve().then(() => this.execute(workerId, state)).catch(error => this.error(error)).finally(() => {
      this.active.delete(workerId); this.kick(workerId); this.callbacks.onExecutionSettled?.();
    });
  }
  private register(worker: ControllerWorker, job: ControllerJob): string {
    const created = this.registry.createContext(job.origin);
    try {
      const context = JSON.parse(readFileSync(created.contextPath, 'utf8')) as TaskContextFile;
      const registered = this.registry.register(context, worker.title, job.id);
      this.store.setJob(job.id, 'running', { taskId: registered.taskId });
      if (!(job.wakeAllowed ?? worker.wakeAllowed)) this.registry.disableTaskWake(registered.taskId);
      return registered.taskId;
    } finally { this.registry.closeContext(created.contextId); }
  }
  private nativeId(worker: ControllerWorker, value: string): void {
    text(value, '子会话编号', 512);
    if (/[\r\n\0]/.test(value) || value !== value.trim()) throw new Error('子会话编号格式无效');
    const stored = this.store.getWorker(worker.id)!;
    if (stored.nativeId && stored.nativeId !== value) throw new Error('子 Agent 续接返回了不同会话，拒绝静默换新会话');
    if (this.store.workers().some(other => other.id !== worker.id && other.agent === worker.agent && (other.target?.id ?? 'local') === (worker.target?.id ?? 'local') && other.nativeId === value && (!(worker.adoption?.status === 'adopted') || (other.ownership !== 'user' && !other.supersededBy)))) throw new Error('不同子 Agent 返回了相同原生会话编号');
    stored.nativeId = value; stored.updatedAt = this.timestamp(); this.store.saveWorker(stored);
    worker.nativeId = value;
  }
  private async execute(workerId: string, state: ActiveWorker): Promise<void> {
    let worker = this.store.getWorker(workerId)!;
    let job = this.store.getJob(state.job.id)!;
    if (job.status !== (state.recovering ? 'running' : 'queued') || this.stopping) { await this.settleSupplements(state); return; }
    this.recoveredLocalStops.delete(workerId);
    if (!state.recovering) this.store.setJob(job.id, 'running', { startedAt: this.timestamp() });
    await this.workCountsChanged();
    try {
      this.assertBridgeOwnership(worker);
      if (!state.recovering) {
        // Recheck dynamic metadata before applying the queued selection to the worker.
        await this.validateWorkerSelection(worker, job.execution);
        worker = this.store.getWorker(workerId)!;
        this.assertBridgeOwnership(worker);
        if (worker.blocked || state.abort.signal.aborted) throw new Error('子 Agent 已暂停或正在停止，本轮未提交。');
        if (job.execution) {
          if (worker.model !== job.execution.model) worker.actualModel = null;
          if (worker.effort !== job.execution.effort || worker.model !== job.execution.model) worker.actualEffort = null;
          worker.model = job.execution.model; worker.effort = job.execution.effort;
          if (job.execution.modelPolicy) worker.modelPolicy = job.execution.modelPolicy; else delete worker.modelPolicy;
          this.store.saveWorker(worker);
        }
      }
      if (!state.recovering) { worker.actualEffort = null; worker.effortConfiguration = null; worker.effortMetadata = null; this.store.saveWorker(worker); }
      job = this.store.getJob(job.id)!; state.job = job;
      if (!job.taskId) this.register(worker, job);
      job = this.store.getJob(job.id)!; state.job = job;
      const conversation: Conversation<WorkerAgentName> = { id: worker.id, userId: worker.origin.userId, agent: worker.agent, nativeId: worker.nativeId,
        model: worker.model, ...worker.modelPolicy ? { modelPolicy: worker.modelPolicy } : {}, actualModel: worker.actualModel, effort: worker.effort, actualEffort: worker.actualEffort ?? null, title: worker.title, cwd: worker.cwd,
        createdAt: worker.createdAt, updatedAt: this.timestamp() };
      const previous = this.store.jobs(worker.id).filter(value => value.id !== job.id && !['queued', 'cancelled'].includes(value.status)).at(-1);
      const recovery = previous?.interrupted ? harnessText('worker.interrupted_recovery') : '';
      if (this.callbacks.onExecutorMessage && !['workspace-context', 'housekeeper'].includes(job.origin.purpose ?? '')) {
        try { await this.messenger.bind([worker]); } catch (error) { this.error(error); }
      }
      const communication = !worker.nativeId && !['workspace-context', 'housekeeper'].includes(job.origin.purpose ?? '')
        ? harnessText('worker.controller_messages', { worker_id: worker.id,
          readme: worker.target?.remoteRoot ? worker.target.remoteRoot + '/README.md' : projectRoot + '/executor/README.md' }) : '';
      const turn: WorkerTurn = { conversation, text: communication + (['housekeeper', 'workspace-context'].includes(job.origin.purpose ?? '') ? '' : (!worker.nativeId ? workerInstruction : '')
          + (worker.target?.transport === 'ssh' ? (!worker.nativeId && worker.target.remoteRoot ? harnessText('worker.remote_output_guidance', { remote_root: worker.target.remoteRoot }) : '') : workspaceOutputGuidance(this.config.contextWorkspace ?? this.config.workspace))) + (!worker.nativeId && !['housekeeper', 'workspace-context'].includes(job.origin.purpose ?? '') ? harnessText('worker.concise_delivery') : '') + recovery + job.prompt, imagePaths: job.imagePaths,
        ...(worker.effort ? { effort: worker.effort } : {}), ...(job.origin.purpose === 'housekeeper' ? { readOnly: true } : {}), signal: state.abort.signal, onProgress: () => {}, acceptSupplements: true, dispatchId: job.id, recovering: state.recovering === true,
        onReady: () => { state.ready = true; this.pumpSupplements(workerId, state); },
        onRetirementFailure: failure => this.recordRetirementFailure(job.id, failure),
        onActivity: activity => {
          if (!state.executing || state.abort.signal.aborted) return;
          const current = this.store.getJob(job.id); if (!current || current.status !== 'running') return;
          const progress = observeActivity(current.progress, activity);
          if (progress && progress !== current.progress) this.store.saveJobProgress(job.id, progress);
        },
        onNativeId: nativeId => this.nativeId(worker, nativeId),
        onModel: actualModel => { const current = this.store.getWorker(worker.id)!; current.actualModel = actualModel; this.store.saveWorker(current); },
        onReasoningEffort: effort => { const current = this.store.getWorker(worker.id)!; current.actualEffort = effort; this.store.saveWorker(current); },
        onEffortConfiguration: configuration => { const current = this.store.getWorker(worker.id)!; current.effortConfiguration = configuration; this.store.saveWorker(current); },
        onEffortMetadata: metadata => { const current = this.store.getWorker(worker.id)!; current.effortMetadata = metadata; current.actualEffort = metadata.actual; current.effortConfiguration = metadata.configuration; this.store.saveWorker(current); } };
      // No taskContextPath: the worker is already registered by this service.
      const adapter = this.adapter(worker);
      const prepared = await resolveDefaultModel(adapter, turn);
      const running = adapter.run(prepared);
      void this.count(job.origin.conversationId);
      let result = await running;
      this.nativeId(worker, result.nativeId);
      this.store.setJob(job.id, 'running', { nativeResult: result, processStopped: result.processStopped !== false,
        ...(result.stopEvidence ? { stopEvidence: result.stopEvidence } : {}) });
      if (result.processStopped === false) this.unconfirmedStops.add(worker.id);
      await this.settleSupplements(state);
      if (job.origin.purpose === 'workspace-context') {
        const handoffs = new SessionHandoffs(this.config.dataDir);
        const owner = { id: job.origin.conversationId, userId: job.origin.userId, cwd: job.origin.cwd };
        const canRepair = (): boolean => {
          const current = this.store.getJob(job.id), currentWorker = this.store.getWorker(worker.id);
          return !state.recovering && !this.stopping && !state.closing && !state.abort.signal.aborted && !state.cancelReason
            && !this.store.isConversationPaused(job.origin.conversationId)
            && current?.status === 'running' && !current.cancelReason && (current.wakeAllowed ?? currentWorker?.wakeAllowed) !== false
            && !!currentWorker && !currentWorker.blocked && !currentWorker.handoffPending && currentWorker.ownership !== 'user';
        };
        if (canRepair()) {
          try { handoffs.validate(owner, job.origin.channelId, result.text); }
          catch (error) {
            if (!(error instanceof HandoffResultError)) throw error;
            handoffs.claimRepair(owner, job.origin.channelId, job.id);
            // Same registered worker, native session, model and job; only rewrite its completed receipt.
            // The durable claim above prevents restart/recovery from replaying an unknown repair.
            const repair: WorkerTurn = { ...prepared, conversation: { ...prepared.conversation, nativeId: result.nativeId },
              recovering: false, acceptSupplements: false, imagePaths: [], dispatchId: job.id + ':summary-repair',
              text: [harnessText('worker.initialization_repair_failed', { error: error.message }),
                harnessText('worker.continuation_repair'), handoffs.prompt(owner, job.origin.channelId)].join('\n\n') };
            if (canRepair()) {
              state.ready = false;
              result = await adapter.run(repair);
              this.nativeId(worker, result.nativeId);
              await this.settleSupplements(state);
            }
          }
        }
      }
      const current = this.store.getJob(job.id)!;
      this.store.setJob(current.id, current.status, { nativeResult: result, processStopped: result.processStopped !== false,
        ...(result.stopEvidence ? { stopEvidence: result.stopEvidence } : {}), ...(result.cleanupError ? { cleanupError: result.cleanupError } : {}) });
      if (result.processStopped === false) this.unconfirmedStops.add(worker.id);
      if (job.origin.purpose === 'workspace-context' && (current.wakeAllowed ?? worker.wakeAllowed) === false
        && new SessionHandoffs(this.config.dataDir).get({ id: job.origin.conversationId, userId: job.origin.userId, cwd: job.origin.cwd }, job.origin.channelId)) await this.finish(worker, current, 'cancelled', '父会话已切换或重置；未接受旧初始化回执。');
      else if (state.closing) await this.finish(worker, current, 'uncertain', '桥关闭时停止了执行子 Agent；本轮结果未知，未自动重做。');
      else if (state.cancelReason || current.cancelReason) await this.finish(worker, current, 'cancelled', `${state.cancelReason ?? current.cancelReason}\n本桥管理的 CLI 进程已结束；远端自行启动的后台进程及已发生的改动需另行核对。`);
      else await this.finish(worker, current, 'completed', result.text);
    } catch (error) {
      await this.settleSupplements(state);
      const current = this.store.getJob(job.id)!;
      const nativeResult = completedResultFromError(error) ?? current.nativeResult;
      if (nativeResult) this.nativeId(worker, nativeResult.nativeId);
      const stopEvidence = stopEvidenceFromError(error);
      this.store.setJob(current.id, current.status, { ...(nativeResult ? { nativeResult } : {}), ...(stopEvidence ? { stopEvidence } : {}),
        executionError: isObject(error) && typeof error.executionError === 'string' ? error.executionError : executionErrorEvidence(error),
        ...(isObject(error) && typeof error.cleanupError === 'string' ? { cleanupError: error.cleanupError } : {}), processStopped: nativeResult?.processStopped === false ? false : !stopUnconfirmed(error) });
      if (nativeResult?.processStopped === false) this.unconfirmedStops.add(worker.id);
      if (error && typeof error === 'object' && 'resultUncertain' in error) {
        const saved = this.store.getJob(job.id)!;
        if (!state.closing && !state.cancelReason && !current.cancelReason && stoppedExecutionFailure(saved)) {
          this.store.setJob(saved.id, saved.status, { interrupted: true });
          this.cancelInterruptedQueue(worker.id);
          await this.finish(worker, saved, 'failed', interruptedReport(saved));
        } else await this.finish(worker, current, 'uncertain', error instanceof Error ? error.message : '预设结果未知，未重放。');
      }
      else if (stopUnconfirmed(error)) {
        this.unconfirmedStops.add(worker.id);
        await this.finish(worker, current, 'uncertain',
          nativeResult ? `${nativeResult.text}\n\n【桥】CLI 退出待核对。`
            : '【桥】CLI 退出待核对，结果未知。');
      }
      else if (state.closing) await this.finish(worker, current, 'uncertain', '桥关闭时停止了执行子 Agent；本轮结果未知，未自动重做。');
      else if (state.cancelReason || current.cancelReason) await this.finish(worker, current, 'cancelled', `${state.cancelReason ?? current.cancelReason}\n本桥管理的 CLI 进程已结束；远端自行启动的后台进程及已发生的改动需另行核对。`);
      else await this.finish(worker, current, 'failed', error instanceof Error ? error.message : String(error));
    }
  }
  private async count(conversationId: string): Promise<void> {
    try { await this.callbacks.onCountChanged?.(conversationId, this.registry.activeCount(conversationId)); } catch (error) { this.error(error); }
    await this.workCountsChanged();
  }
  private async notify(taskId: string): Promise<void> {
    const event = this.registry.queuedEvents().find(event => event.taskId === taskId);
    if (event) try { await this.callbacks.onCompletion?.(event); } catch (error) { this.error(error); }
  }
  private async finish(worker: ControllerWorker, job: ControllerJob, status: ControllerJob['status'], result: string): Promise<void> {
    let taskId = job.taskId;
    // A crash before task registration still needs one durable failure routed to the original parent.
    if (!taskId) taskId = this.register(worker, job);
    if (job.origin.purpose === 'workspace-context') {
      const handoffs = new SessionHandoffs(this.config.dataDir);
      const owner = { id: job.origin.conversationId, userId: job.origin.userId, cwd: job.origin.cwd };
      try {
        if (status === 'completed') result = handoffs.finish(owner, job.origin.channelId, result);
        else handoffs.fail(owner, job.origin.channelId, result);
      } catch (error) {
        if (status !== 'uncertain') status = 'failed'; result = `会话交接未完成：${error instanceof Error ? error.message : String(error)}`;
        try { handoffs.fail(owner, job.origin.channelId, result); } catch (failure) { this.error(failure); }
      }
    }
    const supplements = this.store.supplements(job.id);
    if (supplements.length) result += '\n\n当前轮补充接收记录：\n' + supplements.map(value => `${value.id}: ${value.status}${value.reason ? ` · ${value.reason}` : ''}`).join('\n');
    this.store.transaction(() => {
      const reconciled = job.remoteDispatchReconciled && status !== 'uncertain';
      this.store.setJob(job.id, status, { taskId, result, ...(reconciled ? {
        remoteDispatchReconciled: true, processStopped: true, nativeResult: job.nativeResult,
        stopEvidence: job.stopEvidence, cleanupError: job.cleanupError, interrupted: status === 'failed',
      } : {}) });
      if (reconciled && !this.store.jobs(worker.id).some(value => value.status === 'uncertain')) {
        const current = this.store.getWorker(worker.id)!;
        if (current.blocked) {
          this.cancelInterruptedQueue(worker.id);
          current.blocked = false; this.store.saveWorker(current);
        }
      }
      const plan = job.scheduleId ? this.store.getSchedule(job.scheduleId) : null;
      if (plan) { plan.status = status as ControllerSchedule['status']; plan.taskId = taskId;
        plan.updatedAt = this.timestamp(); if (status === 'failed' || status === 'uncertain') plan.error = listText(result, 1024);
        else if (reconciled) delete plan.error;
        this.store.saveSchedule(plan); }
    });
    const terminal: TaskTerminalStatus = status === 'uncertain' || status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'completed';
    const current = this.store.getWorker(worker.id)!;
    if (status === 'uncertain') {
      current.blocked = true; this.store.saveWorker(current);
      if (this.remoteResultPending(current, this.store.getJob(job.id)!)) this.pendingRemoteResults.add(worker.id);
    }
    if (mentionsPolicyDenial(result)) {
      try { await this.callbacks.onPolicyReport?.({ origin: job.origin, workerId: worker.id, jobId: job.id, taskId, taskTitle: worker.title }); }
      catch (error) { this.error(error); }
    }
    const controllerResult = controllerWorkerReport(result);
    const report = `workerId: ${worker.id}\njobId: ${job.id}\n子 Agent: ${worker.agent}\n原生会话: ${current.nativeId ?? '尚未建立'}\n\n${controllerResult}`;
    const changed = job.remoteDispatchReconciled && status !== 'uncertain'
      ? this.registry.acceptReconciledResult(taskId, terminal, report, result)
      : this.registry.acceptObservedResult(taskId, terminal, report, result);
    await this.count(job.origin.conversationId);
    if (changed) await this.notify(taskId);
  }
  private reconcileInterruptedWorker(workerId: string): void {
    const worker = this.store.getWorker(workerId);
    if (!worker?.blocked || worker.archivedAt || worker.supersededBy || worker.ownership === 'user' || worker.handoffPending || worker.adoption?.status === 'pending'
      || !this.config.allowedUserIds.includes(worker.origin.userId) || this.active.has(workerId)) return;
    const jobs = this.store.jobs(workerId), uncertain = jobs.filter(job => job.status === 'uncertain');
    if (!uncertain.length || uncertain.some(job => job.processStopped !== true || job.origin.purpose === 'workspace-context'
      || worker.target?.transport === 'ssh' && !stoppedExecutionFailure(job))) return;
    this.store.transaction(() => {
      // A stopped execution is resumable, not retrospectively successful. Preserve its original result/evidence.
      for (const job of uncertain) this.store.setJob(job.id, 'failed', { interrupted: true,
        ...(stoppedExecutionFailure(job) ? { result: interruptedReport(job) } : {}) });
      this.cancelInterruptedQueue(workerId);
      worker.blocked = false; this.store.saveWorker(worker);
    });
    this.unconfirmedStops.delete(workerId);
  }
  private cancelInterruptedQueue(workerId: string): void {
    for (const job of this.store.jobs(workerId).filter(job => job.status === 'queued')) {
      this.store.setJob(job.id, 'cancelled', { result: '前轮中断；旧队列未自动重放，请按最新进度重新续接。' });
      if (job.scheduleId) { const plan = this.store.getSchedule(job.scheduleId); if (plan) { plan.status = 'cancelled'; this.store.saveSchedule(plan); } }
    }
  }
  private requestCancellation(workerId: string, reason: string): void {
    for (const job of this.store.jobs(workerId)) {
      if (job.status === 'queued') {
        this.store.setJob(job.id, 'cancelled', { result: reason, cancelReason: reason });
        const plan = job.scheduleId ? this.store.getSchedule(job.scheduleId) : null;
        if (plan) { plan.status = 'cancelled'; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan); }
      }
      else if (job.status === 'running') this.store.setJob(job.id, 'running', { cancelReason: reason });
    }
  }
  private async stopWorker(workerId: string, reason: string): Promise<boolean> {
    const active = this.active.get(workerId), worker = this.store.getWorker(workerId)!;
    if (!active) {
      if (this.retirementPending(workerId)) {
        const job = this.store.jobs(workerId).findLast(value => ['completed', 'failed'].includes(value.status) && !!value.nativeResult && value.processStopped === false)!;
        try {
          await this.adapter(worker).interrupt(workerId, job.id);
          if (await this.adapter(worker).confirmStopped?.(workerId, job.id) !== true
            && !(worker.target?.transport !== 'ssh' && this.localExitConfirmed(job))) return false;
          this.store.setJob(job.id, job.status, { processStopped: true, nativeResult: { ...job.nativeResult!, processStopped: true } });
          this.unconfirmedStops.delete(workerId); return true;
        } catch (error) { this.error(error); return false; }
      }
      if (this.unconfirmedStops.has(workerId) && !this.recoveredLocalStops.has(workerId) && worker.target?.transport !== 'ssh') {
        try {
          await this.adapter(worker).interrupt(workerId);
          this.unconfirmedStops.delete(workerId);
          this.recordConfirmedStop(workerId);
          return true;
        } catch (error) { this.error(error); return false; }
      }
      if (!worker.blocked) return true;
      return this.confirmUncertainWorkerStopped(worker);
    }
    active.cancelReason = reason; active.abort.abort(reason);
    // interrupt may finish before run's finally; wait for both before claiming the process is stopped.
    const results = await Promise.allSettled([this.adapter(worker).interrupt(workerId), active.done]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') { this.error(failed.reason); return false; }
    if (worker.target?.transport === 'ssh') this.unconfirmedStops.delete(workerId);
    if (!this.active.has(workerId) && !this.unconfirmedStops.has(workerId)) this.recordConfirmedStop(workerId);
    return !this.active.has(workerId) && !this.unconfirmedStops.has(workerId);
  }
  private async confirmUncertainWorkerStopped(worker: ControllerWorker): Promise<boolean> {
    const jobs = this.store.jobs(worker.id).filter(job => job.status === 'uncertain');
    if (!jobs.length) return false;
    for (const job of jobs.filter(job => job.processStopped !== true)) {
      try {
        if (await this.adapter(worker).confirmStopped?.(worker.id, job.id) !== true
          && !await this.localExitAfterReboot(worker, job)) return false;
        const current = this.store.getJob(job.id);
        if (current?.status !== 'uncertain') return false;
        if (current.processStopped !== true) this.store.setJob(job.id, current.status, { processStopped: true });
      } catch (error) { this.error(error); return false; }
    }
    this.unconfirmedStops.delete(worker.id);
    return true;
  }

  private async localExitAfterReboot(worker: ControllerWorker, job: ControllerJob): Promise<boolean> {
    if (worker.target && (worker.target.transport !== 'local' || worker.target.expectedHostname)) return false;
    const started = Date.parse(job.startedAt ?? job.createdAt), recorded = Date.parse(job.updatedAt);
    if (!Number.isFinite(started) || !Number.isFinite(recorded) || started > recorded) return false;
    const boot = await (this.callbacks.windowsBootTime ?? windowsBootTime)();
    // An absent PID alone cannot prove that an unknown dispatch ended.
    return boot != null && recorded < boot && this.localExitConfirmed(job);
  }

  private recordConfirmedStop(workerId: string): void {
    const jobs = this.store.jobs(workerId);
    const latest = jobs.findLast(job => job.processStopped === false || job.status === 'uncertain') ?? jobs.at(-1);
    if (!latest) return;
    this.store.setJob(latest.id, latest.status, { processStopped: true });
    // Stop proof never clears a result-reconciliation lock or replays queued work.
  }
  private detachJobs(conversationId: string, preservePending = false): ControllerWorker[] {
    const workers = this.store.workers(conversationId);
    // Pause the old controller before awaiting reset. Pending Bot alarms are adopted only after the new controller is ready.
    if (preservePending) this.store.pauseConversation(conversationId);
    else this.watches.cancelFor(origin => origin.conversationId === conversationId ||
      this.callbacks.currentScheduleConversation?.(origin.userId)?.id === conversationId);
    for (const plan of this.store.schedules()) if ((plan.origin.conversationId === conversationId || !preservePending && this.callbacks.currentScheduleConversation?.(plan.origin.userId)?.id === conversationId)
      && ['pending', 'dispatching'].includes(plan.status) && !(preservePending && plan.status === 'pending')) {
      plan.status = 'cancelled'; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
      if (plan.taskId) this.registry.disableTaskWake(plan.taskId);
    }
    for (const worker of workers) for (const job of this.store.jobs(worker.id)) if (['queued', 'running'].includes(job.status)) {
      this.store.setJob(job.id, job.status, { wakeAllowed: false });
      if (job.taskId) this.registry.disableTaskWake(job.taskId);
    }
    this.registry.cancelConversation(conversationId);
    return workers;
  }
  private async terminateWorkers(workers: ControllerWorker[], reason: string): Promise<void> {
    const owned = workers.filter(worker => worker.ownership !== 'user');
    for (const worker of owned) this.requestCancellation(worker.id, reason);
    const stopped = await Promise.all(owned.map(worker => this.stopWorker(worker.id, reason)));
    if (stopped.some(result => result === false)) {
      throw Object.assign(new Error('部分执行子 Agent 的进程停止尚未确认，不能宣称全部停止；请核对未知任务。'),
        { name: 'AgentProcessStopError', processStillRunning: true });
    }
  }
  /** Reset preserves pending Bot alarms. Already-started execution keeps the existing cancellation boundary. */
  async detachConversation(conversationId: string): Promise<void> {
    const workers = this.detachJobs(conversationId, !!this.callbacks.currentScheduleConversation);
    await this.terminateWorkers(workers.filter(worker => worker.origin.purpose === 'schedule'), '新会话或切换会话已取消定时任务');
  }
  /** A Bot's persisted housekeeping capability can cancel its reader after /new. */
  async cancelHousekeeperWorker(workerId: string, userId: string, reason = '用户关闭事务巡视'): Promise<void> {
    const worker = this.store.getWorker(workerId);
    if (!worker || worker.origin.purpose !== 'housekeeper' || worker.origin.userId !== userId) throw new Error('事务摘要助手归属不匹配。');
    this.assertBridgeOwnership(worker);
    this.requestCancellation(worker.id, reason);
    const stopped = await this.stopWorker(worker.id, reason);
    if (stopped) this.store.archiveStoppedWorker(worker.id, reason);
    await this.workCountsChanged();
    if (!stopped) throw Object.assign(new Error('事务摘要助手停止尚未确认，保留原执行登记，未重复启动。'), { name: 'AgentProcessStopError', processStillRunning: true });
  }
  /** /stop also terminates ordinary bridge-owned engineering workers. */
  async cancelConversation(conversationId: string): Promise<void> {
    const workers = this.detachJobs(conversationId);
    await this.terminateWorkers(workers, '用户停止了父会话');
  }
  private remoteResultPending(worker: ControllerWorker, job: ControllerJob): boolean {
    return worker.target?.transport === 'ssh' && !worker.archivedAt && !worker.supersededBy && worker.ownership !== 'user'
      && !worker.handoffPending && worker.adoption?.status !== 'pending'
      && this.config.allowedUserIds.includes(job.origin.userId) && job.status === 'uncertain'
      && job.origin.purpose !== 'workspace-context' && job.origin.purpose !== 'housekeeper'
      && !job.cancelReason && !job.remoteDispatchReconciled;
  }

  private async reconcileRemoteResult(worker: ControllerWorker, job: ControllerJob, adapter: AgentAdapter): Promise<void> {
    if (this.remoteResultChecks.has(job.id)) return;
    this.remoteResultChecks.add(job.id);
    try {
      const receipt = await adapter.observeStoppedDispatch!(worker.id, job.id);
      const current = this.store.getJob(job.id), owner = this.store.getWorker(worker.id);
      if (this.closed || this.stopping || !current || !owner || this.active.has(owner.id) || !this.remoteResultPending(owner, current)) return;
      if (!receipt) {
        if (current.processStopped !== true) await this.notifyRetirementBlocked(owner, current);
        return;
      }
      if (receipt.status === 'uncertain') {
        this.store.setJob(job.id, 'uncertain', { remoteDispatchReconciled: true, processStopped: true });
        return;
      }
      const recovered: ControllerJob = { ...current, remoteDispatchReconciled: true };
      if (receipt.status === 'completed') {
        this.nativeId(owner, receipt.result.nativeId);
        recovered.nativeResult = receipt.result;
        recovered.stopEvidence = receipt.result.stopEvidence;
        recovered.cleanupError = receipt.result.cleanupError;
      }
      await this.finish(owner, recovered, receipt.status, receipt.status === 'completed' ? receipt.result.text : receipt.message);
    } finally { this.remoteResultChecks.delete(job.id); }
  }

  private async confirmUncertainStops(): Promise<void> {
    const ids = new Set([...this.unconfirmedStops].slice(0, 4));
    for (const id of this.pendingRemoteResults) { if (!ids.has(id)) { ids.add(id); break; } }
    const workers = [...ids].map(id => this.store.getWorker(id)).filter((worker): worker is ControllerWorker => !!worker);
    for (const worker of workers) {
      if (this.closed || this.stopping) return;
      let observeRemote = false;
      for (const job of this.store.jobs(worker.id).filter(job => this.remoteResultPending(worker, job)
        || job.status === 'uncertain' && job.processStopped !== true || ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false)) {
        try {
          const adapter = this.adapter(worker);
          if (this.remoteResultPending(worker, job) && adapter.observeStoppedDispatch) {
            observeRemote = true;
            if (!this.active.has(worker.id)) await this.reconcileRemoteResult(worker, job, adapter);
            continue;
          }
          if (job.status === 'uncertain' && job.processStopped === true) continue;
          if (await adapter.confirmStopped?.(worker.id, job.id, failure => this.recordRetirementFailure(job.id, failure)) !== true
            && !(worker!.target?.transport !== 'ssh' && ['completed', 'failed'].includes(job.status) && !!job.nativeResult && this.localExitConfirmed(job))) {
            await this.notifyRetirementBlocked(worker, job); continue;
          }
          const current = this.store.getJob(job.id);
          if (current && ['uncertain', 'completed', 'failed'].includes(current.status) && current.processStopped !== true)
            this.store.setJob(current.id, current.status, { processStopped: true, ...(current.status !== 'uncertain' && current.nativeResult ? { nativeResult: { ...current.nativeResult, processStopped: true } } : {}) });
        } catch (error) { this.error(error); }
        if (this.closed || this.stopping) return;
      }
      this.reconcileInterruptedWorker(worker!.id);
      if (!this.store.jobs(worker!.id).some(job => job.status === 'uncertain' && job.processStopped !== true || ['completed', 'failed'].includes(job.status) && !!job.nativeResult && job.processStopped === false)) {
        this.unconfirmedStops.delete(worker!.id); this.kick(worker!.id); await this.workCountsChanged(); this.callbacks.onExecutionSettled?.();
      }
      // Rotate unresolved guards so a persistently unreachable machine cannot starve later ones.
      if (this.unconfirmedStops.delete(worker.id)) this.unconfirmedStops.add(worker.id);
      this.pendingRemoteResults.delete(worker.id);
      const current = this.store.getWorker(worker.id);
      if (current && observeRemote && this.store.jobs(worker.id).some(job => this.remoteResultPending(current, job)))
        this.pendingRemoteResults.add(worker.id);
    }
  }
  private recordRetirementFailure(jobId: string, failure: AgentRetirementFailure): void {
    if (this.closed) return;
    try {
      const job = this.store.getJob(jobId);
      if (job && job.processStopped !== true && job.cleanupError !== failure.cleanupError)
        this.store.setJob(job.id, job.status, failure);
    } catch (error) { this.error(error); }
  }
  private async notifyRetirementBlocked(worker: ControllerWorker, job: ControllerJob): Promise<void> {
    if (!job.nativeResult || !['completed', 'failed'].includes(job.status) || job.processStopped !== false
      || this.now() - Date.parse(job.updatedAt) < 30_000 || !this.store.nextJob(worker.id)
      || (job.wakeAllowed ?? worker.wakeAllowed) === false || job.cancelReason || worker.ownership === 'user'
      || worker.handoffPending || this.store.isConversationPaused(job.origin.conversationId) || this.isDraining()) return;
    const hash = createHash('sha256').update(`retirement-blocked:${job.id}`).digest('hex').slice(0, 32);
    const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
    if (this.registry.getTask(id)) return;
    const context = this.registry.createContext({ ...job.origin, purpose: 'host-event' });
    try {
      this.registry.register(JSON.parse(readFileSync(context.contextPath, 'utf8')) as TaskContextFile, '该助手的续工仍在等待 CLI 退出', id);
      const detail = this.store.getJob(job.id)?.cleanupError;
      const changed = this.registry.acceptObservedResult(id, 'completed',
        `workerId: ${worker.id}\njobId: ${job.id}\n状态通知：上一轮结果已保存。这一助手的续工已排队，等待同一会话的旧 CLI 退出。${detail ? '\n收尾诊断：' + listText(detail, 400) : ''}`);
      if (changed) await this.notify(id);
    } finally { this.registry.closeContext(context.contextId); }
  }
  private async observeStalls(): Promise<void> {
    if (!this.callbacks.onStall) return;
    const threshold = this.callbacks.stallAfterMs ?? 10 * 60_000;
    for (const [workerId, state] of this.active) {
      if (!state.executing || state.abort.signal.aborted || state.cancelReason || state.closing) continue;
      const worker = this.store.getWorker(workerId); const job = this.store.getJob(state.job.id);
      if (!worker || !job || job.status !== 'running' || job.cancelReason || (job.wakeAllowed ?? worker.wakeAllowed) === false
        || worker.ownership === 'user' || worker.handoffPending) continue;
      for (const tool of job.progress?.activeTools ?? []) {
        const waitingMs = this.now() - Date.parse(tool.startedAt); const key = `${tool.itemId}:${tool.startedAt}`;
        if (!Number.isFinite(waitingMs) || waitingMs < threshold || job.stallNotices?.includes(key)) continue;
        try {
          const observationKey = `worker-stall:${job.id}:${key}`;
          await this.callbacks.onStall({ id: observationKey, observationKey, taskId: job.taskId, origin: job.origin, workerId, jobId: job.id,
            targetId: worker.target?.id ?? 'local', tool, observedAt: this.timestamp(), waitingMs });
          this.store.markToolStall(job.id, key);
        }
        catch (error) { this.error(error); }
      }
    }
  }
  private async sendMessage(plan: ControllerSchedule): Promise<void> {
    let status: ControllerSchedule['status'] = 'completed', error: string | undefined;
    try { if (!this.callbacks.sendScheduledMessage) throw new DeliveryPreparationError('定时消息发送通道未配置'); await this.callbacks.sendScheduledMessage(plan); }
    catch (failure) {
      status = this.callbacks.scheduledMessageDelivered?.(plan.id) === true ? 'completed'
        : failure instanceof ScheduledMessageDeferredError ? 'pending' : failure instanceof DeliveryPreparationError ? 'failed' : 'uncertain';
      if (status !== 'pending') { error = executionErrorEvidence(failure); this.error(failure); }
    }
    const current = this.store.getSchedule(plan.id)!;
    if (current.status === 'cancelled' && status !== 'completed') return;
    current.status = status; current.updatedAt = this.timestamp();
    if (error) current.error = error; else delete current.error;
    this.store.saveSchedule(current);
  }
  async poll(): Promise<void> {
    if (this.closed || this.stopping) return;
    await this.confirmUncertainStops();
    if (this.closed || this.stopping || this.isDraining()) return;
    if (!this.messagePoll && this.callbacks.onExecutorMessage && this.now() >= this.nextMessagePoll) {
      this.nextMessagePoll = this.now() + 10_000;
      this.messagePoll = this.messenger.poll().catch(error => this.error(error)).finally(() => { this.messagePoll = undefined; });
    }
    this.watches.poll();
    await this.observeStalls();
    for (const candidate of this.store.dispatchableSchedules()) {
      const plan = this.store.getSchedule(candidate.id)!;
      if (plan.status === 'pending' && this.callbacks.currentScheduleConversation) {
        const target = this.callbacks.currentScheduleConversation(plan.origin.userId);
        if (!target?.nativeId || target.userId !== plan.origin.userId || this.callbacks.canSendScheduledMessage?.() === false) continue;
        if (target.id !== plan.origin.conversationId) {
          const previous = plan.origin;
          plan.origin = { ...previous, conversationId: target.id, nativeId: target.nativeId, agent: target.agent, cwd: target.cwd,
            reboundFrom: [...(previous.reboundFrom ?? []), { conversationId: previous.conversationId, agent: previous.agent, nativeId: previous.nativeId }] };
          if (plan.message) plan.message.source.conversationId = target.id;
          if (plan.worker) plan.worker.origin = { ...plan.origin };
          if (plan.job) plan.job.origin = { ...plan.origin };
          plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
        }
      }
      if (!this.config.allowedUserIds.includes(plan.origin.userId) || this.store.isConversationPaused(plan.origin.conversationId)
        || !['pending', 'dispatching'].includes(plan.status) || Date.parse(plan.dueAt) > this.now()) continue;
      if (this.closed || this.stopping || this.isDraining()) return;
      if (plan.kind === 'message') {
        if (plan.status !== 'pending' || this.callbacks.canSendScheduledMessage?.() === false) continue;
        // Claim synchronously before the first await. Concurrent polls cannot send the same plan twice.
        plan.status = 'dispatching'; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
        const sending = this.sendMessage(plan); this.messageDeliveries.add(sending);
        try { await sending; } finally { this.messageDeliveries.delete(sending); }
        continue;
      }
      if (plan.kind === 'worker') {
        // Worker creation and enqueue share the same durable transaction as the due claim.
        // A crash before kick is resumed from the queue, never by creating a second worker.
        this.store.transaction(() => {
          const worker = plan.worker!, job = plan.job!;
          this.store.addWorker(worker); this.store.addJob(job);
          plan.status = 'running'; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
        });
        this.kick(plan.worker!.id);
        continue;
      }
      let taskId = plan.taskId;
      if (!taskId) {
        const created = this.registry.createContext(plan.origin);
        try {
          const context = JSON.parse(readFileSync(created.contextPath, 'utf8')) as TaskContextFile;
          taskId = this.registry.register(context, `${plan.watchId ? '条件监听' : '定时自唤醒'} · ${plan.title}`, plan.id).taskId;
          plan.status = 'dispatching'; plan.taskId = taskId; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
        } finally { this.registry.closeContext(created.contextId); }
      }
      const changed = this.registry.acceptObservedResult(taskId, 'completed', plan.watchId ? plan.text : `这是主控此前登记的自唤醒计划。\nscheduleId: ${plan.id}\n计划时间: ${plan.dueAt}\n原用户消息: ${plan.origin.originMessageId}\n唤醒提示: ${plan.text}`, plan.text);
      plan.status = 'triggered'; plan.updatedAt = this.timestamp(); this.store.saveSchedule(plan);
      // register + complete are synchronous: a sleeping alarm never appears as a running agent.
      if (changed) await this.notify(taskId);
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.stopping = true; clearTimeout(this.timer);
    await this.starting;
    for (const preparation of this.preparations.values()) preparation.abort.abort('桥正在关闭');
    await Promise.allSettled([...this.preparations.values()].map(value => value.done));
    const active = [...this.active.entries()];
    for (const [, state] of active) { state.closing = true; state.abort.abort('桥正在关闭'); }
    const errors: unknown[] = [];
    await Promise.all(active.map(async ([id, state]) => {
      const results = await Promise.allSettled([this.adapter(this.store.getWorker(id)!).interrupt(id), state.done]);
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
    }));
    await this.polling;
    await this.watches.close();
    await Promise.allSettled([...this.messageDeliveries]);
    await Promise.allSettled([...this.feedbackPublications.values()]);
    await this.messagePoll;
    this.messenger.close(); this.closed = true; this.store.close();
    if (errors.length) throw new AggregateError(errors, '部分执行子 Agent 的进程停止尚未确认');
  }
}
