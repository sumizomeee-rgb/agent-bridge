import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { workspaceFile } from '../workspace-layout.js';
import { isAbsolute, join, win32, posix } from 'node:path';
import { isObject } from '../agents/process.js';
import { isWorkerAgent, workerAgents, type AgentAdapter, type AgentCommand, type AgentName, type BridgeConfig, type WorkerAgentName, type WorkerAdapter } from '../types.js';
import type { ExecutionTargetBinding, RemoteHandoff, RemoteTargetRegistration, TargetSummary } from './types.js';
import { RemoteAgentAdapter, type RemoteAdapterOptions } from './adapter.js';
import { listPresets } from '../presets/registry.js';
import { PresetRuntime, PresetAgentAdapter } from '../presets/runtime.js';
import { agentEnvironment } from '../config.js';
import { WorkerSessionAdapter, WorkerSessionRuntime } from '../agents/worker-session.js';
import { userHandoffCommand } from '../agents/user-handoff.js';
import type { PresetFilter } from '../presets/types.js';
import { fingerprint } from './store.js';
import { NativeSessionService, type NativeSessionAdoptArgs, type NativeSessionAdoption, type NativeSessionPage, type NativeSessionQuery, type NativeSessionRead, type NativeSessionReadOptions, type NativeSessionRef } from '../native-sessions.js';
import type { ComputerOverview } from '../overview.js';

const targetId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value) || value === 'local') throw new Error('远端登记 id 无效或与本机保留名称冲突。'); return value;
};
function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000 || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label}无效。`); return value;
}
function remoteAbsolute(value: unknown, label: string): string {
  const path = string(value, label); if (!win32.isAbsolute(path) && !posix.isAbsolute(path)) throw new Error(`${label}必须为绝对路径。`); return path;
}
function command(value: unknown): AgentCommand {
  if (!isObject(value) || !Array.isArray(value.args) || value.args.length > 100 || value.args.some(item => typeof item !== 'string' || item.length > 4000 || /[\x00-\x1f]/.test(item))) throw new Error('登记的 CLI 参数无效。');
  return { command: remoteAbsolute(value.command, 'CLI 命令'), args: value.args as string[] };
}
export function parseTargetRegistry(raw: unknown): RemoteTargetRegistration[] {
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.targets) || raw.targets.length > 100) throw new Error('bridge-computers/registry.json 需要 version:1 和 targets 数组。');
  const ids = new Set<string>();
  return raw.targets.map(value => {
    if (!isObject(value)) throw new Error('远端登记格式无效。');
    const id = targetId(value.id); if (ids.has(id)) throw new Error('远端登记 id 重复。'); ids.add(id);
    const sshConfig = string(value.sshConfig, 'SSH 配置'); if (!isAbsolute(sshConfig)) throw new Error('SSH 配置必须为此桥电脑上的绝对路径。');
    const alias = string(value.alias, 'SSH 别名'); if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(alias)) throw new Error('SSH 别名无效。');
    const expectedHostname = string(value.expectedHostname, '电脑名称'); if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/.test(expectedHostname)) throw new Error('登记的电脑名称无效。');
    if (!isObject(value.engines) || !Object.keys(value.engines).length || Object.keys(value.engines).some(name => !isWorkerAgent(name))) throw new Error('远端登记的 engines 无效。');
    const engines: RemoteTargetRegistration['engines'] = {};
    for (const agent of workerAgents) {
      const engine = value.engines[agent]; if (engine == null) continue;
      if (!isObject(engine)) throw new Error('远端引擎格式无效。');
      engines[agent] = { agentCommand: command(engine.agentCommand), defaultCwd: remoteAbsolute(engine.defaultCwd, '远端默认目录') };
    }
    // Credentials and extra policy fields are not copied into a persisted worker binding.
    return { id, label: string(value.label, '目标名称'), expectedHostname, sshConfig, alias,
      remoteRoot: remoteAbsolute(value.remoteRoot, '远端运行目录'), nodePath: remoteAbsolute(value.nodePath, '远端 Node 命令'), engines,
      ...(value.allowedUserIds === undefined ? {} : { allowedUserIds: (() => {
        if (!Array.isArray(value.allowedUserIds) || value.allowedUserIds.length > 100 || value.allowedUserIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.:|\-]{1,199}$/.test(id))) throw new Error('目标电脑 allowedUserIds 无效。');
        return [...new Set(value.allowedUserIds as string[])];
      })() }) };
  });
}
export class TargetCatalogService {
  private readonly cache = new Map<string, RemoteTargetRegistration[]>();
  private readonly remote = new Map<string, RemoteAgentAdapter>();
  private readonly local = new Map<string, AgentAdapter>();
  private readonly workerSessions: WorkerSessionRuntime;
  private readonly presets = new Map<string, PresetAgentAdapter>();
  private readonly presetRuntime: PresetRuntime;
  private readonly overviewCache = new Map<string, ComputerOverview[]>();
  private readonly nativeSessions: NativeSessionService;
  constructor(private readonly config: BridgeConfig, private readonly localAdapters: Record<AgentName, AgentAdapter>, private readonly options: RemoteAdapterOptions & { nativeSessions?: NativeSessionService } = {}) {
    this.workerSessions = new WorkerSessionRuntime(config.dataDir);
    this.presetRuntime = new PresetRuntime(workspaceFile(config.contextWorkspace ?? config.workspace, 'agent-presets', 'private'), config.dataDir);
    this.nativeSessions = options.nativeSessions ?? new NativeSessionService(config.dataDir, {
      codex: { agentCommand: config.commands.codex, defaultCwd: config.workspace }, claude: { agentCommand: config.commands.claude, defaultCwd: config.workspace },
    }, {
      validateExecution: async (ref, execution) => { if (execution.preset) await this.presetRuntime.validate(execution.preset, execution.workerId, ref.nativeId); },
      prepareAdoption: async (ref, execution, workerId) => {
        if (execution.preset) await this.presetRuntime.restore(execution.preset, execution.workerId, workerId, ref.nativeId, execution.sessionVisibility);
        else if (execution.sessionVisibility) this.workerSessions.restore(ref.agent, execution.workerId, workerId, ref.nativeId, execution.sessionVisibility);
      },
    });
  }
  private async registrations(workspace: string, refresh = false): Promise<RemoteTargetRegistration[]> {
    const cached = this.cache.get(workspace); if (!refresh && cached) return cached;
    let entries: RemoteTargetRegistration[];
    try {
      const path = workspaceFile(workspace, 'remote-agents', 'registry.json'); const info = await stat(path); if (!info.isFile() || info.size > 512 * 1024) throw new Error('bridge-computers/registry.json 不是普通小型登记文件。');
      entries = parseTargetRegistry(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') entries = []; else throw error; }
    this.cache.set(workspace, entries); return entries;
  }
  async listTargets(workspace: string, refresh = false): Promise<TargetSummary[]> {
    return [{ id: 'local', label: '当前桥电脑', transport: 'local', engines: ['codex', 'claude'], availability: 'local' },
      ...(await this.registrations(workspace, refresh)).map(value => ({ id: value.id, label: value.label, transport: 'ssh' as const,
        expectedHostname: value.expectedHostname, engines: Object.keys(value.engines) as WorkerAgentName[], availability: 'registered' as const }))];
  }
  async resolveTarget(workspace: string, id: string, agent: WorkerAgentName, cwd?: string): Promise<ExecutionTargetBinding> {
    if (!isWorkerAgent(agent)) throw new Error('引擎名称无效。');
    if (id === 'local') {
      if (agent === 'dsh') throw new Error('桥电脑未登记 DSH。');
      const localCwd = cwd ?? workspace; if (!isAbsolute(localCwd) || !(await stat(localCwd)).isDirectory()) throw new Error('本机工作目录无效。');
      return { id: 'local', label: '当前桥电脑', transport: 'local', agent, agentCommand: this.config.commands[agent], cwd: localCwd };
    }
    const registration = (await this.registrations(workspace)).find(value => value.id === id); if (!registration) throw new Error('目标电脑未在 bridge-computers/registry.json 登记。');
    const engine = registration.engines[agent]; if (!engine) throw new Error('此目标电脑未登记所选引擎。');
    const remoteCwd = cwd === undefined ? engine.defaultCwd : remoteAbsolute(cwd, '远端工作目录');
    return { id: registration.id, label: registration.label, transport: 'ssh', expectedHostname: registration.expectedHostname,
      sshConfig: registration.sshConfig, alias: registration.alias, remoteRoot: registration.remoteRoot, nodePath: registration.nodePath,
      agent, agentCommand: engine.agentCommand, cwd: remoteCwd };
  }
  async listPresets(workspace: string, filter: PresetFilter = {}) { return listPresets(workspace, filter); }
  async resolvePreset(workspace: string, id: string, cwd?: string): Promise<ExecutionTargetBinding> {
    const preset = (await this.listPresets(workspace)).find(value => value.id === id);
    if (!preset || !preset.enabled) throw new Error('预设不存在或尚未启用，未回退普通派发。');
    const target = await this.resolveTarget(workspace, preset.targetId, preset.agent, cwd);
    const description = target.transport === 'ssh'
      ? await (this.adapterFor(target) as RemoteAgentAdapter).describePreset(preset.profileId, preset.revision, preset.agent, preset.model)
      : await this.presetRuntime.describe(preset.profileId, preset.revision, preset.agent, preset.model);
    return { ...target, preset: { id: preset.id, targetId: target.id, ...description } };
  }
  adapterFor(binding: ExecutionTargetBinding): WorkerAdapter {
    const agent = binding.agent;
    if (binding.preset && binding.transport === 'local') {
      if (agent === 'dsh') throw new Error('桥电脑未登记 DSH。');
      const key = fingerprint(binding); let adapter = this.presets.get(key);
      if (!adapter) { adapter = new PresetAgentAdapter(this.presetRuntime, binding.preset, binding.agentCommand, agentEnvironment(this.config), undefined, binding.sessionVisibility); this.presets.set(key, adapter); }
      return this.ownedLocalAdapter(`preset:${key}`, adapter, agent);
    }
    if (binding.transport === 'local') {
      if (agent === 'dsh') throw new Error('桥电脑未登记 DSH。');
      const key = `${binding.agent}:${binding.sessionVisibility ?? 'legacy'}`;
      let wrapper = this.local.get(key); if (wrapper) return wrapper;
      const adapter = binding.sessionVisibility === undefined ? this.localAdapters[agent]
        : new WorkerSessionAdapter(this.workerSessions, agent, binding.sessionVisibility, binding.agentCommand, agentEnvironment(this.config));
      return this.ownedLocalAdapter(key, adapter, agent);
    }
    const key = fingerprint(binding); let adapter = this.remote.get(key);
    if (!adapter) { adapter = new RemoteAgentAdapter(binding, this.config, this.options); this.remote.set(key, adapter); } return adapter;
  }
  private ownedLocalAdapter(key: string, adapter: AgentAdapter, agent: AgentName): AgentAdapter {
    const cached = this.local.get(key); if (cached) return cached;
    const service = this.nativeSessions;
    let wrapper: AgentAdapter;
    wrapper = {
      run: async turn => {
        if (turn.conversation.nativeId) await service.assertRunOwnership({ agent, profile: 'default', nativeId: turn.conversation.nativeId }, turn.conversation.userId, turn.conversation.id);
        return adapter.run({ ...turn, onNativeId: nativeId => {
          service.bindRunOwnership({ agent, profile: 'default', nativeId }, turn.conversation.userId, turn.conversation.id); turn.onNativeId?.(nativeId);
        } });
      },
      interrupt: adapter.interrupt.bind(adapter), close: () => adapter.close(),
      ...(adapter.steer ? { steer: (id, message) => adapter.steer!(id, message) } : {}),
      ...(adapter.confirmStopped ? { confirmStopped: adapter.confirmStopped.bind(adapter) } : {}),
      ...(adapter.getModelInfo ? { getModelInfo: (cwd, context) => adapter.getModelInfo!(cwd, context) } : {}),
      ...(adapter.preparePreset ? { preparePreset: (workerId, nativeId) => adapter.preparePreset!(workerId, nativeId) } : {}),
    };
    this.local.set(key, wrapper); return wrapper;
  }
  async authorizeNativeAccess(workspace: string, userId: string, id: string): Promise<void> {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('用户不在机器人白名单中。');
    const owner = this.config.allowedUserIds[0];
    const registration = id === 'local' ? null : (await this.registrations(workspace)).find(item => item.id === id);
    if (id !== 'local' && !registration) throw new Error('目标电脑未登记。');
    const allowed = registration?.allowedUserIds ?? (owner ? [owner] : []);
    if (!allowed.includes(userId)) throw new Error('用户未获此电脑原生会话历史的访问权限。');
  }
  async listNativeSessions(binding: ExecutionTargetBinding, userId: string, query: Omit<NativeSessionQuery, 'agent' | 'userId'>): Promise<NativeSessionPage> {
    if (binding.agent === 'dsh') throw new Error('DSH 无法列出桥外历史。');
    return binding.transport === 'ssh' ? (this.adapterFor(binding) as RemoteAgentAdapter).listNativeSessions(userId, query)
      : this.nativeSessions.list({ ...query, userId, agent: binding.agent });
  }
  async readNativeSession(binding: ExecutionTargetBinding, userId: string, ref: NativeSessionRef, options?: NativeSessionReadOptions): Promise<NativeSessionRead> {
    if (ref.agent !== binding.agent) throw new Error('原生会话引擎与目标登记不一致。');
    return binding.transport === 'ssh' ? (this.adapterFor(binding) as RemoteAgentAdapter).readNativeSession(userId, ref, options) : this.nativeSessions.read(userId, ref, options);
  }
  async adoptNativeSession(binding: ExecutionTargetBinding, userId: string, args: NativeSessionAdoptArgs): Promise<NativeSessionAdoption> {
    if (args.ref.agent !== binding.agent) throw new Error('原生会话引擎与目标登记不一致。');
    return binding.transport === 'ssh' ? (this.adapterFor(binding) as RemoteAgentAdapter).adoptNativeSession(userId, args) : this.nativeSessions.adopt(userId, args);
  }
  async computerOverview(workspace: string, refresh = false): Promise<ComputerOverview[]> {
    const cached = this.overviewCache.get(workspace); if (!refresh && cached) return cached;
    const targets = await this.listTargets(workspace, refresh); const results: ComputerOverview[] = [];
    for (const target of targets) {
      const item: ComputerOverview = { targetId: target.id, label: target.label, transport: target.transport, connection: 'unknown', checkedAt: new Date().toISOString(), agents: target.engines.map(agent => ({ agent, cli: 'unknown' })) };
      if (target.transport === 'local') {
        item.connection = 'connected'; item.agents = target.engines.filter((agent): agent is AgentName => agent !== 'dsh').map(agent => ({ agent, cli: existsSync(this.config.commands[agent].command) && this.config.commands[agent].args.filter(arg => isAbsolute(arg) && /\.(?:js|mjs|cjs)$/i.test(arg)).every(arg => existsSync(arg)) ? 'ready' : 'unavailable' }));
      } else {
        try {
          const binding = await this.resolveTarget(workspace, target.id, target.engines[0]!);
          const hello = await (this.adapterFor(binding) as RemoteAgentAdapter).probeEntries(); item.connection = 'connected';
          item.agents = target.engines.map(agent => ({ agent, cli: hello.cliEntries?.[agent] ?? 'unknown' }));
        } catch { item.connection = 'unreachable'; item.reason = '目标执行器或 SSH 连接未就绪；未启动模型任务。'; }
      }
      results.push(item);
    }
    this.overviewCache.set(workspace, results); return results;
  }
  async handoff(binding: ExecutionTargetBinding, nativeId: string, cwd: string, agent: AgentName): Promise<RemoteHandoff> {
    if (binding.agent !== agent || binding.cwd !== cwd || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(nativeId)) throw new Error('交接的会话或目标与登记不一致。');
    let resumeCommand: string;
    if (binding.transport === 'ssh') {
      const receipt = await (this.adapterFor(binding) as RemoteAgentAdapter).handoff(nativeId, cwd);
      if (!receipt.resumeCommand) throw new Error('目标执行器尚未支持保留原助手配置的交接命令，请先更新执行器。');
      resumeCommand = receipt.resumeCommand;
    } else {
      const ref: NativeSessionRef = { agent, profile: 'default', nativeId }, info = await this.nativeSessions.prepareHandoff(ref);
      resumeCommand = userHandoffCommand(this.config.dataDir, this.presetRuntime.privateRoot, binding.agentCommand, info, this.nativeSessions.transcriptPath(ref), this.nativeSessions.leases.path);
      if (this.nativeSessions.leases.get(ref)?.state === 'bridge') this.nativeSessions.leases.release(ref);
    }
    return { targetId: binding.id, nativeId, cwd, agent, resumeCommand, stopped: true };
  }
  /** Only local SSH clients close; target-native daemons and their tasks remain independent. */
  async close(): Promise<void> { const adapters = [...this.remote.values()]; this.remote.clear(); await Promise.all([...adapters, ...[...this.local.entries()].filter(([key]) => !key.endsWith(':legacy')).map(([, adapter]) => adapter)].map(adapter => adapter.close())); this.presets.clear(); this.nativeSessions.close(); }
}
