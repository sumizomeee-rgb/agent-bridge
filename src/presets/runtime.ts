import { createHash } from 'node:crypto';
import { executionErrorEvidence } from '../delivery-errors.js';
import { existsSync, lstatSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isObject, abortError, completedResultFromError, processStopFailure, stopEvidenceFromError, type AgentStopEvidence } from '../agents/process.js';
import { isModelId } from '../config.js';
import { dshSessionOverlay } from '../agents/dsh.js';
import { selectedEffort } from '../effort.js';
import { isWorkerAgent } from '../types.js';
import { CodexAdapter } from '../agents/codex.js';
import { ClaudeAdapter } from '../agents/claude.js';
import type { Conversation, WorkerAdapter, SessionVisibility, AgentCommand, WorkerAgentName, AgentResult, WorkerTurn, AgentSupplement, SteerResult } from '../types.js';
import { presetId, readPrivateJson } from './registry.js';
import { readMaterials } from './materials.js';
import { exposeCodexHistory, pinSessionLocation } from '../agents/worker-session.js';
import { preparePresetLaunch } from './launch.js';
import { inheritCodexCapabilities, writeCodexPresetRouting } from './capabilities.js';
import { sessionHome } from '../agents/session-home.js';
import { nativeSessionEnvironment } from '../agents/native-session.js';
import { dshProviderApis, type DshProvider, type LaunchProfile, type PresetBinding } from './types.js';

export function profileFingerprint(profile: LaunchProfile): string { return createHash('sha256').update(JSON.stringify(profile)).digest('hex'); }
export function parseLaunchProfiles(raw: unknown): LaunchProfile[] {
  if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.profiles) || raw.profiles.length > 100) throw new Error('目标机预设启动配置格式无效。');
  const ids = new Set<string>();
  return raw.profiles.map(value => {
    if (!isObject(value)) throw new Error('目标机启动配置无效。');
    const id = presetId(value.id), credentialId = presetId(value.credentialId);
    if (ids.has(id)) throw new Error('目标机配置 ID 重复。'); ids.add(id);
    if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || !isWorkerAgent(value.agent)
      || typeof value.model !== 'string' || !isModelId(value.model) || typeof value.baseUrl !== 'string') throw new Error('目标机配置模型或版本无效。');
    const url = new URL(value.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('供应商入口不能包含凭据或查询参数。');
    const route = value.transport;
    if (!isObject(route) || !['direct', 'ssh-connect'].includes(String(route.kind))) throw new Error('预设传输方式无效。');
    let transport: LaunchProfile['transport'] = { kind: 'direct' };
    if (route.kind === 'ssh-connect') {
      if (url.protocol !== 'https:' || typeof route.sshConfig !== 'string' || !isAbsolute(route.sshConfig)
        || typeof route.alias !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(route.alias)
        || (route.sshCommand !== undefined && (typeof route.sshCommand !== 'string' || !isAbsolute(route.sshCommand)))) throw new Error('预设 SSH 传输登记无效。');
      transport = { kind: 'ssh-connect', sshConfig: route.sshConfig, alias: route.alias, ...(typeof route.sshCommand === 'string' ? { sshCommand: route.sshCommand } : {}) };
    }
    let dsh: DshProvider | undefined;
    if (value.agent === 'dsh') {
      if (!isObject(value.dsh) || !dshProviderApis.some(api => api === (value.dsh as Record<string, unknown>).api)
        || (value.dsh.reasoning !== undefined && value.dsh.reasoning !== false)) throw new Error('DSH 预设缺少有效的供应商协议。');
      dsh = { api: value.dsh.api as DshProvider['api'], ...(value.dsh.reasoning === false ? { reasoning: false as const } : {}) };
    }
    return { id, revision: Number(value.revision), credentialId, agent: value.agent, model: value.model, baseUrl: url.href.replace(/\/$/, ''), transport, ...(dsh ? { dsh } : {}) };
  });
}
export function assertPresetBinding(raw: unknown): asserts raw is PresetBinding {
  if (!isObject(raw) || !isWorkerAgent(raw.agent) || typeof raw.model !== 'string' || !isModelId(raw.model)
    || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1 || typeof raw.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(raw.fingerprint)) throw new Error('预设绑定无效。');
  for (const key of ['id', 'profileId', 'targetId']) presetId(raw[key]);
  if (Object.keys(raw).some(key => !['id', 'profileId', 'targetId', 'revision', 'agent', 'model', 'fingerprint'].includes(key))) throw new Error('预设绑定包含未支持的字段。');
}
export class PresetResultUnknown extends Error {
  readonly resultUncertain = true;
  constructor(readonly nativeResult?: AgentResult, readonly stopEvidence?: AgentStopEvidence, readonly executionError?: string, readonly cleanupError?: string) { super('预设请求已开始，但未取得完整结果；原会话已保留，禁止自动重放。'); this.name = 'PresetResultUnknown'; }
}
function matches(profile: LaunchProfile, binding: PresetBinding): boolean {
  return profile.id === binding.profileId && profile.revision === binding.revision && profile.agent === binding.agent
    && profile.model === binding.model && profileFingerprint(profile) === binding.fingerprint;
}
export interface PreparedPreset { command: AgentCommand; env: NodeJS.ProcessEnv; close(): Promise<void> }
export class PresetRuntime {
  constructor(readonly privateRoot: string, readonly dataRoot: string, private readonly userHome = homedir()) {}
  private async current(profileId: string): Promise<LaunchProfile> {
    const managed = (await readMaterials(this.privateRoot, parseLaunchProfiles)).flatMap(source => source.profiles).filter(profile => profile.id === profileId);
    if (managed.length > 1) throw new Error('不同工作区的预设配置 ID 冲突。');
    if (managed[0]) return managed[0];
    const profile = parseLaunchProfiles(await readPrivateJson(join(this.privateRoot, 'profiles.json'))).find(value => value.id === profileId);
    if (!profile) throw new Error('目标机未登记此预设启动配置。'); return profile;
  }
  async describe(profileId: string, revision: number, agent: WorkerAgentName, model: string): Promise<Pick<PresetBinding, 'profileId' | 'revision' | 'agent' | 'model' | 'fingerprint'>> {
    const profile = await this.current(presetId(profileId));
    if (profile.revision !== revision || profile.agent !== agent || profile.model !== model) throw new Error('预设目录与目标机配置不一致，未回退默认配置。');
    return { profileId, revision, agent, model, fingerprint: profileFingerprint(profile) };
  }
  private home(workerId: string, binding: PresetBinding): string { return sessionHome(this.dataRoot, this.userHome, 'preset', binding.agent, presetId(workerId)); }
  async pin(binding: PresetBinding, workerId: string, nativeId: string | null, visibility?: SessionVisibility, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    await this.profile(binding, workerId, nativeId, true);
    if (binding.agent === 'dsh') return;
    pinSessionLocation(this.home(workerId, binding), binding.agent, visibility ?? 'hidden', nativeId, {}, this.userHome);
  }
  async validate(binding: PresetBinding, workerId?: string, nativeId?: string | null): Promise<void> { await this.credential(await this.profile(binding, workerId, nativeId, false)); }
  async restore(binding: PresetBinding, sourceWorkerId: string, workerId: string, nativeId: string, visibility?: SessionVisibility): Promise<void> {
    const profile = await this.profile(binding, sourceWorkerId, nativeId, false);
    const home = this.home(workerId, binding), path = join(home, 'preset-binding.json');
    if (existsSync(path)) await this.profile(binding, workerId, nativeId, false);
    else { mkdirSync(home, { recursive: true }); writeFileSync(path, JSON.stringify({ binding, profile }), { flag: 'wx', mode: 0o600 }); }
    if (binding.agent === 'dsh') throw new Error('DSH 预设暂不支持原生会话交接。');
    pinSessionLocation(home, binding.agent, visibility ?? 'hidden', null, {}, this.userHome);
  }
  private async profile(binding: PresetBinding, workerId?: string, nativeId?: string | null, pin = false, snapshotHome?: string): Promise<LaunchProfile> {
    assertPresetBinding(binding);
    const home = snapshotHome ?? (workerId ? this.home(workerId, binding) : undefined), path = home ? join(home, 'preset-binding.json') : undefined;
    if (path && existsSync(path)) {
      const saved = await readPrivateJson(path);
      if (!isObject(saved) || !isObject(saved.profile) || !isObject(saved.binding)
        || Object.entries(binding).some(([key, value]) => (saved.binding as Record<string, unknown>)[key] !== value)) throw new Error('原助手的预设绑定不同，禁止切换线路。');
      const profile = parseLaunchProfiles({ version: 1, profiles: [saved.profile] })[0]!;
      if (!matches(profile, binding)) throw new Error('已保存的预设快照无效。'); return profile;
    }
    if (nativeId) throw new Error('原预设会话目录或绑定丢失，未尝试默认目录续接。');
    const profile = await this.current(binding.profileId);
    if (!matches(profile, binding)) throw new Error('目标机预设配置已改变，请重新查询；旧助手不会自动换线。');
    if (pin && path && home) {
      mkdirSync(home, { recursive: true });
      if (lstatSync(home).isSymbolicLink() || resolve(home) !== home) throw new Error('预设会话目录不能是符号链接。');
      writeFileSync(path, JSON.stringify({ binding, profile }, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
    return profile;
  }
  async prepare(binding: PresetBinding, workerId: string, nativeId: string | null, original: AgentCommand, baseEnv: NodeJS.ProcessEnv, visibility?: SessionVisibility, effort?: string | null): Promise<PreparedPreset> {
    const profile = await this.profile(binding, workerId, nativeId, true);
    if (effort && profile.dsh?.reasoning === false) throw new Error('此 DSH 预设的供应商配置不支持显式推理强度：' + binding.model);
    const prepared = await preparePresetLaunch(profile, binding, await this.credential(profile), original, baseEnv);
    try {
      if (binding.agent === 'dsh' && profile.dsh) {
        const home = this.home(workerId, binding);
        const overlay = join(home, 'provider.json');
        const {api, reasoning} = profile.dsh;
        const provider = api === 'google' ? 'google' : 'bridge-preset';
        const model = { id: binding.model, name: binding.model, ...(reasoning === false ? { reasoningEfforts: false } : {}) };
        writeFileSync(overlay, JSON.stringify([
          { id: 'llm-pi-ai', config: { providers: { [provider]: { apiKeyEnv: 'BRIDGE_DSH_API_KEY', baseURL: profile.baseUrl, ...(api === 'google' ? {} : { api }), models: [model] } } } },
          { id: 'agent-default-model', config: { provider, model: binding.model } },
        ]));
        prepared.command.args.push('--patch', dshSessionOverlay(home), '--patch', overlay);
        return prepared;
      }
      if (binding.agent === 'dsh') throw new Error('DSH 预设缺少供应商配置。');
      const location = pinSessionLocation(this.home(workerId, binding), binding.agent, visibility ?? 'hidden', nativeId, {}, this.userHome)!;
      const home = join(this.userHome, binding.agent === 'codex' ? '.codex' : '.claude', 'bridge', 'profiles', profileFingerprint(profile));
      mkdirSync(home, { recursive: true });
      nativeSessionEnvironment(prepared.env, visibility ?? 'hidden');
      if (binding.agent === 'codex') {
        inheritCodexCapabilities(home, location.profileHome);
        prepared.env.CODEX_HOME = home; prepared.env.CODEX_SQLITE_HOME = location.sqliteHome;
        exposeCodexHistory(home, location);
        writeCodexPresetRouting(home, binding.model, profile.baseUrl, location.profileHome);
      } else {
        prepared.env.CLAUDE_CONFIG_DIR = location.profileHome;
        mkdirSync(location.profileHome, { recursive: true });
        prepared.command.args.push('--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}');
      }
      return prepared;
    } catch (error) { await prepared.close(); throw error; }
  }
  async prepareController(binding: PresetBinding, conversationId: string, nativeId: string | null, command: AgentCommand, env: NodeJS.ProcessEnv): Promise<PreparedPreset> {
    if (binding.targetId !== 'local' || binding.agent === 'dsh') throw new Error('主控只支持桥电脑预设。');
    const home = join(this.dataRoot, 'controller-homes', binding.agent, presetId(conversationId), 'launch');
    const profile = await this.profile(binding, undefined, nativeId, true, home);
    const prepared = await preparePresetLaunch(profile, binding, await this.credential(profile), command, env);
    try {
      if (binding.agent === 'codex') {
        writeCodexPresetRouting(home, binding.model, profile.baseUrl);
        prepared.env.CODEX_HOME = home;
      } else prepared.env.CLAUDE_CONFIG_DIR = home;
      return prepared;
    } catch (error) { await prepared.close(); throw error; }
  }
  private async credential(profile: LaunchProfile): Promise<Record<string, unknown>> {
    const managed = (await readMaterials(this.privateRoot, parseLaunchProfiles)).map(source => source.credentials[profile.credentialId]).filter(value => value !== undefined);
    if (managed.length > 1) throw new Error('不同工作区的预设凭据引用冲突。');
    let credential: Record<string, unknown> | undefined = managed[0];
    if (!credential) {
      const raw = await readPrivateJson(join(this.privateRoot, 'credentials.json'));
      if (!isObject(raw) || raw.version !== 1 || !isObject(raw.credentials) || !isObject(raw.credentials[profile.credentialId])) throw new Error('目标机预设凭据引用不可用。');
      credential = raw.credentials[profile.credentialId] as Record<string, unknown>;
    }
    const key = profile.agent === 'codex' ? credential.apiKey : credential.authToken ?? credential.apiKey;
    if (typeof key !== 'string' || !key || /[\r\n\0]/.test(key)) throw new Error('目标机预设认证材料无效。');
    return credential;
  }
}

export class PresetAgentAdapter implements WorkerAdapter {
  private readonly active = new Map<string, { stopped: boolean; adapter?: WorkerAdapter; prepared?: PreparedPreset }>();
  private readonly metadata = new Set<WorkerAdapter>();
  private readonly unconfirmed = new Set<string>();
  private readonly stopped = new Set<string>();
  private readonly completed = new Set<string>();
  private closed = false;
  constructor(private readonly runtime: PresetRuntime, readonly binding: PresetBinding, private readonly command: AgentCommand,
    private readonly env: NodeJS.ProcessEnv, private readonly factory: (command: AgentCommand, env: NodeJS.ProcessEnv) => WorkerAdapter =
      (command, env) => binding.agent === 'codex' ? CodexAdapter.managed(env) : new ClaudeAdapter(command, env),
    private readonly visibility?: SessionVisibility) {}
  async preparePreset(workerId: string, nativeId: string | null): Promise<void> { await this.runtime.pin(this.binding, workerId, nativeId, this.visibility, this.env); }
  async getModelInfo(cwd: string, context?: Pick<Conversation, 'id' | 'nativeId'>) {
    if (this.closed) throw abortError();
    const key = createHash('sha256').update(JSON.stringify(this.binding)).digest('hex').slice(0, 24);
    const prepared = await this.runtime.prepare(this.binding, context?.id ?? `metadata-${key}-${this.visibility ?? 'legacy'}`, context?.nativeId ?? null, this.command, this.env, this.visibility);
    const adapter = this.factory(prepared.command, prepared.env);
    this.metadata.add(adapter);
    try { if (this.closed) throw abortError(); if (!adapter.getModelInfo) throw new Error('预设后端缺少模型目录接口。'); return await adapter.getModelInfo(cwd); }
    finally { try { await adapter.close(); } finally { this.metadata.delete(adapter); await prepared.close(); } }
  }
  async run(turn: WorkerTurn): Promise<AgentResult> {
    if (this.closed || turn.signal.aborted) throw abortError();
    if (turn.conversation.agent !== this.binding.agent || turn.conversation.model !== this.binding.model) throw new Error('预设助手的引擎或模型不匹配。');
    const id = turn.conversation.id;
    if (this.unconfirmed.has(id)) await this.confirmStopped(id);
    if (this.closed || turn.signal.aborted) throw abortError();
    if (this.active.has(id)) throw new Error('预设助手仍在执行。');
    const state: { stopped: boolean; adapter?: WorkerAdapter; prepared?: PreparedPreset } = { stopped: false }; this.active.set(id, state); this.stopped.delete(id); this.completed.delete(id);
    let prepared: PreparedPreset | undefined;
    let nativeResult: AgentResult | undefined, observedResult: AgentResult | undefined;
    let success = false, stopOnlyReport = false, resultUncertain = false, executionError: string | undefined;
    try {
      prepared = await this.runtime.prepare(this.binding, id, turn.conversation.nativeId, this.command, this.env, this.visibility, selectedEffort(turn)); state.prepared = prepared;
      if (this.closed || state.stopped || turn.signal.aborted) throw abortError();
      state.adapter = this.factory(prepared.command, prepared.env);
      let ready = false;
      try {
        observedResult = await state.adapter.run({ ...turn, onReady: () => { ready = true; turn.onReady?.(); } });
        // Native retirement updates its own result asynchronously. Keep the wrapper's receipt stable until it reaps the handle.
        nativeResult = { ...observedResult, ...(observedResult.stopEvidence ? { stopEvidence: { ...observedResult.stopEvidence } } : {}) };
        success = true; return nativeResult;
      }
      catch (error) {
        nativeResult = completedResultFromError(error);
        executionError = executionErrorEvidence(error);
        resultUncertain = isObject(error) && 'resultUncertain' in error;
        stopOnlyReport = !!nativeResult && isObject(error) && error.processStillRunning === true && !('resultUncertain' in error);
        if (error && typeof error === 'object' && 'processStillRunning' in error) this.unconfirmed.add(id);
        if (ready && !turn.signal.aborted && !state.stopped && !(error && typeof error === 'object' && 'processStillRunning' in error)) { resultUncertain = true; throw new PresetResultUnknown(nativeResult, stopEvidenceFromError(error), executionError); }
        throw error;
      }
    } finally {
      let cleanupError: unknown, confirmed = false;
      if (success && nativeResult?.processStopped === false) { stopOnlyReport = true; this.unconfirmed.add(id); this.completed.add(id); }
      if (stopOnlyReport) { try { confirmed = await state.adapter?.confirmStopped?.(id) === true; } catch {} }
      if (!stopOnlyReport || confirmed) { try { await state.adapter?.close(); } catch (error) { cleanupError = error; } }
      if (!stopOnlyReport || confirmed) { try { await prepared?.close(); } catch (error) { cleanupError ??= error; } }
      if (confirmed && cleanupError === undefined && !turn.signal.aborted && !state.stopped && !this.closed) {
        if (nativeResult?.processStopped === false) { nativeResult.processStopped = true; if (observedResult?.stopEvidence) nativeResult.stopEvidence = { ...observedResult.stopEvidence }; }
        this.unconfirmed.delete(id); this.active.delete(id); this.stopped.add(id); return nativeResult!; }
      if (success && nativeResult && cleanupError !== undefined && !turn.signal.aborted && !state.stopped && !this.closed) {
        nativeResult.processStopped = false; nativeResult.cleanupError = executionErrorEvidence(cleanupError);
        this.unconfirmed.add(id); this.completed.add(id); return nativeResult;
      }
      if (cleanupError !== undefined) { this.unconfirmed.add(id); throw Object.assign(processStopFailure(cleanupError, nativeResult), { executionError, cleanupError: executionErrorEvidence(cleanupError) }, resultUncertain ? { resultUncertain: true } : {}); }
      if (!this.unconfirmed.has(id)) { this.active.delete(id); this.stopped.add(id); }
    }
  }
  async steer(id: string, input: AgentSupplement): Promise<SteerResult> { return await this.active.get(id)?.adapter?.steer?.(id, input) ?? { status: 'queued', unsupported: true, reason: '预设后端尚未就绪，未投递。' }; }
  async interrupt(id: string): Promise<void> {
    const state = this.active.get(id);
    if (state) {
      state.stopped = true; await state.adapter?.interrupt(id);
      if (this.unconfirmed.has(id)) { await state.adapter?.close(); await state.prepared?.close(); this.active.delete(id); this.unconfirmed.delete(id); this.stopped.add(id); }
    }
  }
  async confirmStopped(id: string): Promise<boolean> {
    if (this.unconfirmed.has(id)) {
      try { const state = this.active.get(id); if (await state?.adapter?.confirmStopped?.(id) === true) {
        if (this.active.get(id) !== state) return false;
        await state?.adapter?.close(); await state?.prepared?.close();
        if (this.active.get(id) !== state) return false;
        this.unconfirmed.delete(id); this.active.delete(id); this.stopped.add(id);
      } } catch {}
    }
    return this.stopped.has(id) && !this.active.has(id) && !this.unconfirmed.has(id);
  }
  async close(): Promise<void> { this.closed = true; await Promise.all([...this.active.keys()].map(async id => {
    if (this.completed.has(id)) {
      await this.active.get(id)!.adapter!.close();
      if (await this.confirmStopped(id) !== true) throw processStopFailure(new Error('CLI 仍在收尾。'));
    } else await this.interrupt(id);
  })); await Promise.all([...this.metadata].map(adapter => adapter.close())); }
}
