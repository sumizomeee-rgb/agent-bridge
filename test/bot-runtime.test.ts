import test, { type TestContext } from 'node:test';
import { ownTemporaryDirectory } from './temp-directory.js';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectRoot } from '../src/config.js';
import { ExecutorMessages } from '../src/executor-messages.js';
import { BotRuntime, type BotRuntimeDependencies, type BotRuntimeHooks, type BotTransport } from '../src/bot-runtime.js';
import { SessionStore } from '../src/store.js';
import { TaskRegistry, type TaskCompletionEvent, type TaskContextFile } from '../src/tasks.js';
import { MetadataProbeError } from '../src/agents/metadata.js';
import type { PlatformTransport } from '../src/platform.js';
import type { BridgeLifecycleEvent } from '../src/lifecycle.js';
import type { AgentAdapter, AgentTurn, BridgeConfig, IncomingDM, ReplyOptions } from '../src/types.js';
import type { DMHistoryOptions, DMHistoryPage } from '../src/ingress.js';
import { acquireInstanceLock } from '../src/instance-lock.js';

const rawUser = '234567890123456789', rawChannel = '345678901234567890';
let serial = 0;
const tick = async () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean) { for (let n = 0; n < 3000; n++) { if (check()) return; await tick(); } assert.fail('离线启动链路没有达到预期状态'); }

class LocalTransport implements BotTransport {
  botUser = { id: '999999999999999999', username: 'Offline Bot' };
  started = 0; closed = 0; menus = 0; failStart = false; failClose = false; failMenu = false;
  lifecycle: BridgeLifecycleEvent[] = []; histories: Array<{ channel: string; options: DMHistoryOptions }> = [];
  sent: Array<{ channel: string; text: string; options?: ReplyOptions }> = []; downloads: IncomingDM[] = [];
  history: DMHistoryPage = { messages: [], oldestId: null, newestId: null, hasMore: false };
  onStart?: () => Promise<void>;
  constructor(readonly config: BridgeConfig, readonly receive: (message: IncomingDM) => Promise<void>, readonly events: ConstructorParameters<typeof PlatformTransport>[2]) {}
  async verifyIdentity() { return this.config.applicationId!; }
  async start() { this.started++; if (this.failStart) throw new Error('离线成员'); await this.onStart?.(); await this.events.onReady(); }
  async close() { this.closed++; if (this.failClose) throw new Error('传输停止结果未知'); }
  isIdle() { return true; }
  async emit(message: IncomingDM) { this.events.onReceive(message); await this.receive(message); }
  async reconnect() { await this.events.onReady(); }
  async sendText(channel: string, text: string, options?: ReplyOptions) { this.sent.push({ channel, text, options }); }
  async sendInteractionText(_interaction: NonNullable<IncomingDM['interaction']>, text: string, options?: ReplyOptions) { this.sent.push({ channel: 'interaction', text, options }); }
  async readDMHistory(channel: string, options: DMHistoryOptions = {}) { this.histories.push({ channel, options }); return this.history; }
  async readConversationHistory(): Promise<never> { throw new Error('This lifecycle fixture does not read group history'); }
  async readGroupHistory() { assert.fail('群历史不能由Bot的DM恢复入口读取'); return this.history; }
  async getGroupInfo(spaceId: string) { return { spaceId, botIsMember: true }; }
  async listGroupMembers() { return { members: [], hasMore: false, verification: 'unknown' as const }; }
  async getGroupMember(_spaceId: string, userId: string) { return { id: userId, idType: 'discord' as const, isBot: false }; }
  async readGroupMentionView(): Promise<never> { throw new Error('Discord fixture does not use scoped mention correlation'); }
  async readForwardedContent(message: IncomingDM) { return message.forwarded; }
  async downloadImages(message: IncomingDM) { this.downloads.push(message); return []; }
  async markReplyDelivered() {} async setTaskCount() {} setWorkCounts() {}
  async onBridgeLifecycle(event: BridgeLifecycleEvent) { this.lifecycle.push(event); }
  async syncSlashCommands() { this.menus++; if (this.failMenu) throw new Error('菜单权限不足'); }
  async syncGroupSlashCommands() {}
  failureText() { return '消息准备失败'; }
}
class LocalAdapter implements AgentAdapter {
  turns: AgentTurn[] = []; closed = 0; stopProof: boolean | undefined;
  constructor(readonly controller = false) {}
  async getModelInfo() { return { defaultModel: 'offline-model', models: [{ id: 'offline-model', displayName: 'Offline' }] }; }
  async run(turn: AgentTurn) {
    this.turns.push(turn); const nativeId = turn.conversation.nativeId ?? `native-${turn.conversation.id}`; turn.onNativeId?.(nativeId);
    if (this.controller && (!turn.event || turn.event.introductionRequested)) await turn.onPublicMessage?.('离线测试回复');
    return { nativeId, text: this.controller ? '' : '已核对工作区入口与固定规则', ...(this.controller ? { controlledOutput: true } : {}) };
  }
  async interrupt() {} async close() { this.closed++; }
  async confirmStopped() { return this.stopProof === true; }
}
function setup(t: TestContext, options: { root?: string; appId?: string; controller?: boolean; canonical?: boolean } = {}) {
  const root = options.root ?? ownTemporaryDirectory(mkdtempSync(join(tmpdir(), 'bridge-bot-runtime-')), 'bridge-bot-runtime-');
  const appId = options.appId ?? String(123456789012345678n + BigInt(++serial));
  const prefix = `discord:${appId}|`;
  const config: BridgeConfig = { botId: `discord:${appId}`, applicationId: appId, platform: 'discord', profile: `discord/offline${serial}`, scopePrefix: prefix,
    token: 'fixture-secret', allowedUserIds: [prefix + rawUser], externalAllowedUserIds: [rawUser], ownerUserId: options.canonical ? 'principal:owner' : prefix + rawUser,
    ...(options.canonical ? { controllerId:'offline-controller',controllerUserId:'principal:owner',channelOwnerUserId:prefix+rawUser,controllerBackend:{kind:'native' as const,agent:'codex' as const} } : {}),
    workspace: join(root, 'workspace'), contextWorkspace: join(root, 'workspace'), workingCwd: join(root, 'workspace'),
    dataDir: join(root, 'data'), channelDataDir: join(root,'channel-data'), logsDir: join(root, 'logs'), attachmentsDir: join(root, 'images'),
    defaultAgent: 'codex', defaultModels: { codex: 'offline-model', claude: 'offline-model' }, controllerMode: options.controller !== false,
    proxyUrl: null, commands: { codex: { command: process.execPath, args: [] }, claude: { command: process.execPath, args: [] } }, maxImageBytes: 100 };
  mkdirSync(config.workspace, { recursive: true }); writeFileSync(join(config.workspace, 'README.md'), '# Shared fixture\n{{include:bridge/controller-protocol}}\n{{include:bridge/tool-index}}\n{{include:workspace/MEMORY.md}}'); writeFileSync(join(config.workspace, 'MEMORY.md'), '# Owner rules');
  const execution = { codex: new LocalAdapter(), claude: new LocalAdapter() }, controllers = { codex: new LocalAdapter(true), claude: new LocalAdapter(true) };
  const groups: IncomingDM[] = [], initialization: string[] = [], groupCompletions: TaskCompletionEvent[] = []; let ready = 0, reconnected = 0;
  let activeController: string | null = null;
  const hooks: BotRuntimeHooks = { authorize: user => user === config.ownerUserId || options.canonical === true && user === prefix + rawUser, receiveGroup: async message => { groups.push(message); },
    manager: { binding: { getActive: user => user === config.ownerUserId ? activeController : null, setActive(user, id) { assert.equal(user, config.ownerUserId); activeController = id; } }, onInitializationState: (_conversation, outcome) => { initialization.push(outcome); }, onGroupCompletion: async event => { groupCompletions.push(event); return 'queued'; } },
    invoke: (_turn, _name, args, _id, delegate) => delegate(args), pauseGroup() {}, resumeGroup() {},
    requestRestart: async () => ({ accepted: false }), isDraining: () => false, allowDelivery: () => true,
    isGroupChannel: channel => channel.endsWith('|456789012345678901'),
    onReady: () => { ready++; }, onReconnect: async () => { reconnected++; } };
  let transport!: LocalTransport;
  const healthReport = (workspace = config.workspace) => ({ version: 1 as const, workspace, checkedAt: '2026-10-17', stale: false, scope: 'static-prerequisites' as const, items: [], total: 0, omitted: 0 });
  let controllerInvoke!: Parameters<NonNullable<BotRuntimeDependencies['createControllerAdapters']>>[3];
  const dependencies: BotRuntimeDependencies = {
    createExecutorMessages: () => new ExecutorMessages(projectRoot, join(root,'isolated-user-home')),
    createTransport: (selected, receive, events) => transport = new LocalTransport(selected, receive, events),
    createExternalAdapter: () => new LocalAdapter(true),
    createExecutionAdapters: () => execution, createControllerAdapters: (_config, _env, _execution, invoke) => { controllerInvoke = invoke; return controllers; },
    createTargetCatalog: () => ({
      async listTargets() { return []; }, async resolveTarget(_workspace, id, agent, cwd) { if (agent === 'dsh') throw new Error('DSH is not registered'); return { id, agent, label: id, transport: 'local', cwd: cwd ?? config.workspace, agentCommand: config.commands[agent] }; },
      adapterFor: binding => { if (binding.agent === 'dsh') throw new Error('DSH is not registered'); return execution[binding.agent]; }, async handoff() { throw new Error('unused'); }, async computerOverview() { return []; }, async close() {},
    }),
    createHealth: () => ({ async refresh(workspace) { return healthReport(workspace); }, async query() { return healthReport(); }, startupSummary: () => 'HEALTH local only' }),
  };
  const bot = new BotRuntime(config, hooks, dependencies);
  t.after(async () => { await bot.close().catch(() => {}); });
  const message = (id: string, text: string, group = false): IncomingDM => ({ id: prefix + id, userId: config.channelOwnerUserId ?? config.ownerUserId!, channelId: prefix + (group ? '456789012345678901' : rawChannel), text, attachments: [],
    ...(group ? { space: { kind: 'group', spaceId: '456789012345678901', mentionedUserIds: ['999999999999999999'] } } : {}) });
  return { root, config, bot, transport, execution, controllers, hooks, dependencies, groups, initialization, groupCompletions, message,
    invoke: (turn: AgentTurn, name: string, args: Record<string, unknown>, id?: string) => controllerInvoke(turn, name, args, id),
    get ready() { return ready; }, get reconnected() { return reconnected; } };
}

test('Bot 启动失败关闭收件箱后，维护停机可以继续排空', async t => {
  const f = setup(t);
  await f.bot.verify();
  f.transport.failStart = true;
  await assert.rejects(f.bot.start(), /离线成员/);
  assert.equal(f.transport.closed, 1);
  assert.doesNotThrow(() => f.bot.beginDrain());
  await f.bot.close();
  assert.equal(f.transport.closed, 1);
});

test('真实 BotRuntime 派工准备失败后正常确认仍保留红点，显式点掉才清除', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  const originalRun = f.controllers.codex.run.bind(f.controllers.codex);
  let failureId = '', failureMessage = '', checked = false, acknowledged = false;
  f.controllers.codex.run = async turn => {
    turn.onNativeId?.(turn.conversation.nativeId ?? 'native-' + turn.conversation.id);
    if (!turn.event && turn.text === '复现派工失败后确认') {
      try { await f.invoke(turn, 'bridge_start_worker', { targetId: 'local', cwd: join(f.config.workspace, 'directory-does-not-exist'), title: '失败准备', prompt: '只读核对' }, 'failure-call'); }
      catch (error) { failureMessage = (error as Error).message; }
      const pending = await f.invoke(turn, 'bridge_list_dispatch_failures', {}) as { records: Array<{ id: string }> };
      assert.equal(pending.records.length, 1); failureId = pending.records[0]!.id;
      checked = true;
    }
    if (!turn.event && turn.text === '确认红点并点掉') {
      const pending = await f.invoke(turn, 'bridge_list_dispatch_failures', {}) as { records: Array<{ id: string }> };
      assert.equal(pending.records.length, 1); assert.equal(pending.records[0]!.id, failureId);
      await f.invoke(turn, 'bridge_ack_dispatch_failure', { id: failureId, note: '预期失败已核对，不重派' }, 'acknowledge');
      const remaining = await f.invoke(turn, 'bridge_list_dispatch_failures', {}) as { records: unknown[] };
      assert.equal(remaining.records.length, 0);
      const history = await f.invoke(turn, 'bridge_list_dispatch_failures', { includeHandled: true }) as { records: Array<{ id: string }> };
      assert.equal(history.records[0]!.id, failureId); acknowledged = true;
    }
    return originalRun(turn);
  };
  await f.transport.emit(f.message('100000000000000001', '复现派工失败后确认'));
  await until(() => checked && f.bot.manager.isIdle());
  assert.match(failureMessage, /ENOENT/); assert(failureMessage.includes(failureId));
  assert(f.transport.sent.some(message => message.text.includes('离线测试回复')));
  assert.equal(f.bot.controller!.store.workers().length, 0);
  await f.transport.emit(f.message('100000000000000002', '确认红点并点掉'));
  await until(() => acknowledged && f.bot.manager.isIdle());
});

test('真实Host门禁失败也进入红点，原错误不确定性属性保留', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  const originalInvoke = f.hooks.invoke, originalRun = f.controllers.codex.run.bind(f.controllers.codex);
  const failure = Object.assign(new Error('提交是否受理未知'), { deliveryUncertain: true, fixtureEvidence: 'keep' });
  f.hooks.invoke = async (turn, name, args, id, delegate) => {
    if (name === 'bridge_start_worker') throw failure;
    return originalInvoke(turn, name, args, id, delegate);
  };
  let caught: unknown, pendingCount = -1;
  f.controllers.codex.run = async turn => {
    turn.onNativeId?.(turn.conversation.nativeId ?? 'native-' + turn.conversation.id);
    if (!turn.event && turn.text === '模拟派工未知') {
      try { await f.invoke(turn, 'bridge_start_worker', { title: '未知提交', prompt: '原目标' }, 'uncertain-call'); } catch (error) { caught = error; }
      const pending = await f.invoke(turn, 'bridge_list_dispatch_failures', {}) as { records: unknown[] }; pendingCount = pending.records.length;
    }
    return originalRun(turn);
  };
  await f.transport.emit(f.message('100000000000000001', '模拟派工未知'));
  await until(() => pendingCount >= 0 && f.bot.manager.isIdle());
  assert.equal(caught, failure); assert.equal(failure.deliveryUncertain, true); assert.equal(failure.fixtureEvidence, 'keep');
  assert.equal(pendingCount, 1); assert.equal(f.bot.controller!.store.workers().length, 0);
});

test('真实 BotRuntime 管理入口贯通历史与持久清单，new 保留但不派工，旧轮次不能再修改', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  const originalRun = f.controllers.codex.run.bind(f.controllers.codex);
  let savedTurn: AgentTurn | undefined, recalled = false;
  f.controllers.codex.run = async turn => {
    if (!turn.event && turn.text.includes('记住原目标')) {
      savedTurn = turn;
      await f.invoke(turn, 'bridge_update_tasks', { changes: [{ id: 'goal', expectedVersion: 0, title: '真实 Bot 路径', state: 'in_progress', nextStep: '核对后来纠正', evidenceIds: ['input:' + turn.source!.messageId] }] }, 'save');
    }
    if (!turn.event && turn.text.includes('新会话查旧目标')) {
      assert.equal(JSON.parse(turn.taskChecklist!).counts.in_progress, 1);
      const history = await f.invoke(turn, 'bridge_search_chat_history', { query: '记住原目标' }) as { messages: unknown[] };
      assert.equal(history.messages.length, 1);
      const task = await f.invoke(turn, 'bridge_list_tasks', { id: 'goal' }) as { task: { state: string } };
      assert.equal(task.task.state, 'in_progress'); recalled = true;
    }
    return originalRun(turn);
  };
  await f.transport.emit(f.message('100000000000000001', '记住原目标'));
  await until(() => !!savedTurn && f.transport.sent.some(message => message.text.includes('离线测试回复')));
  const first = f.bot.manager.currentConversation(f.config.ownerUserId!)!.id;
  const initialized = f.initialization.length;
  await f.transport.emit(f.message('100000000000000002', '/new'));
  await until(() => f.bot.manager.currentConversation(f.config.ownerUserId!)?.id !== first && f.initialization.length > initialized);
  assert.notEqual(f.bot.manager.currentConversation(f.config.ownerUserId!)!.id, first);
  const turns = f.controllers.codex.turns.length;
  await f.transport.emit(f.message('100000000000000004', '/tasks'));
  await until(() => f.transport.sent.some(message => message.text.includes('主控任务清单') && message.text.includes('真实 Bot 路径')));
  assert.equal(f.controllers.codex.turns.length, turns, '清单斜杠查询不能唤醒主控');
  assert.throws(() => f.bot.manager.invokeKnowledge(savedTurn!, 'bridge_update_tasks', { changes: [{ id: 'goal', expectedVersion: 1, state: 'done' }] }, 'stale'), /失效/);
  await f.transport.emit(f.message('100000000000000003', '新会话查旧目标'));
  await until(() => recalled);
  assert.equal(f.execution.codex.turns.length, 0); assert.equal(f.execution.claude.turns.length, 0);
});

test('真实 BotRuntime 文件工具直接读取桥电脑，不派工且拒绝失效轮次', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  const path = join(f.config.workspace, 'quick.txt'); writeFileSync(path, '桥电脑现有资料');
  const originalRun = f.controllers.codex.run.bind(f.controllers.codex); let savedTurn: AgentTurn | undefined, checked = false;
  f.controllers.codex.run = async turn => {
    if (!turn.event && turn.text.includes('快速核对')) {
      savedTurn = turn;
      const read = await f.invoke(turn, 'bridge_read_file', { path }) as { lines: Array<{ text: string }> };
      assert.equal(read.lines[0]!.text, '桥电脑现有资料');
      const list = await f.invoke(turn, 'bridge_list_directory', { path: f.config.workspace }) as { entries: Array<{ name: string }> };
      assert(list.entries.some(item => item.name === 'quick.txt')); checked = true;
    }
    return originalRun(turn);
  };
  await f.transport.emit(f.message('100000000000000001', '快速核对'));
  await until(() => checked && f.transport.sent.some(message => message.text.includes('离线测试回复')));
  assert.equal(f.execution.codex.turns.length, 0); assert.equal(f.execution.claude.turns.length, 0);
  const first = f.bot.manager.currentConversation(f.config.ownerUserId!)!.id;
  await f.transport.emit(f.message('100000000000000002', '/new'));
  await until(() => f.bot.manager.currentConversation(f.config.ownerUserId!)?.id !== first);
  await assert.rejects(f.invoke(savedTurn!, 'bridge_read_file', { path }), /失效/);
  assert.equal(readFileSync(path, 'utf8'), '桥电脑现有资料');
});

test('转发引用到达真实主控入口，历史斜杠不重建会话或重做初始化', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  await f.transport.emit(f.message('100000000000000001', '/new'));
  await until(() => f.initialization.includes('ready'));
  const before = f.bot.manager.currentConversation(f.config.ownerUserId!)!;
  const initialized = f.execution.codex.turns.length;
  const message = { ...f.message('100000000000000002', ''), forwarded: { status: 'complete' as const, notes: [],
    messages: [{ depth: 0, text: '/new\n这是转发原文', attachments: [] }] } };
  await f.transport.emit(message);
  await until(() => f.controllers.codex.turns.some(turn => turn.text.includes('这是转发原文')));
  const after = f.bot.manager.currentConversation(f.config.ownerUserId!)!;
  assert.equal(after.id, before.id); assert.equal(after.nativeId, before.nativeId);
  assert.equal(f.execution.codex.turns.length, initialized);
  assert.equal(f.bot.ingress.getMessage(message.id)!.text, '');
  assert(f.bot.ingress.getMessage(message.id)!.forwarded);
});

test('BotRuntime requires one host-owned controller binding before opening runtime resources', t => {
  const f = setup(t);
  assert.throws(() => new BotRuntime(f.config, { ...f.hooks, manager: {} } as BotRuntimeHooks, f.dependencies), /必须使用已登记主控的会话绑定/);
  const store = new SessionStore(f.config.dataDir);
  try { assert.equal(store.getActive(f.config.ownerUserId!), null); } finally { store.close(); }
});

test('真实BotRuntime离线初始化可走通执行助手→任务结果→主控与初始化状态回调', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  assert.equal(f.bot.isReady(), true); assert.equal(f.ready, 1); assert.equal(f.transport.menus, 1);
  await f.transport.emit(f.message('100000000000000001', '/new'));
  await until(() => f.initialization.includes('ready'));
  assert.equal(f.execution.codex.turns.length, 0); assert(f.controllers.codex.turns.some(turn => turn.event?.kind === 'workspace-context'));
  assert(f.transport.sent.some(message => message.text.includes('离线测试回复')));
  await f.bot.start(); assert.equal(f.transport.started, 1); assert.equal(f.transport.menus, 1);
});

test('首次连接前seed旧DM游标，停机补取与早到实时输入按平台顺序，群不会混进DM补取或最后联系人', async t => {
  const f = setup(t); const store = new SessionStore(f.config.dataDir);
  const c = store.createConversation(f.config.ownerUserId!, 'codex', f.config.workspace, { controllerMode: true }); f.hooks.manager.binding.setActive(c.userId, c.id); store.saveNativeId(c.id, 'existing-native');
  const old = f.message('100000000000000001', '旧消息'); store.addMessage({ ...old, imagePaths: [] }, c.id, 'completed');
  const group = f.message('100000000000000002', '群消息', true);
  store.addMessage({ ...group, imagePaths: [], groupContext: { eventId: 'old-event', rootId: 'old-root', botId: f.config.botId!, spaceId: group.space!.spaceId, generation: 1, bindingEpoch: 1, principalId: 'owner', originChannelId: group.channelId, scene: 'old group' } }, c.id, 'completed'); store.close();
  const missed = f.message('100000000000000003', '停机消息'), live = f.message('100000000000000004', '实时消息');
  f.transport.history = { messages: [missed], oldestId: missed.id, newestId: missed.id, hasMore: false };
  f.transport.onStart = () => f.transport.emit(live);
  await f.bot.verify(); await f.bot.start(); await f.bot.ingress.whenIdle();
  await until(() => f.controllers.codex.turns.some(turn => turn.text.includes('实时消息')));
  assert(f.transport.histories.length > 0); assert(f.transport.histories.every(query => query.channel === old.channelId));
  const human = f.controllers.codex.turns.filter(turn => !turn.event).map(turn => turn.text);
  assert(human.join('|').indexOf('停机消息') < human.join('|').indexOf('实时消息'));
  await f.transport.emit(group); assert.equal(f.groups.length, 1);
  await Promise.all([f.bot.publishReadyLifecycle(), f.bot.publishReadyLifecycle()]); await f.transport.reconnect();
  assert.equal(f.reconnected, 1); assert.equal(f.transport.lifecycle.filter(event => event.phase === 'ready').length, 1);
  assert.equal(f.transport.lifecycle.find(event => event.phase === 'ready')!.recipient?.channelId, old.channelId);
});

test('单Bot菜单注册失败不破坏启动；离线成员自清理不阻断另一个Bot', async t => {
  const failed = setup(t), healthy = setup(t); failed.transport.failStart = true; healthy.transport.failMenu = true;
  await failed.bot.verify(); await assert.rejects(failed.bot.start(), /离线成员/);
  assert.equal(failed.bot.isReady(), false); assert.equal(failed.transport.closed, 1); assert(failed.controllers.codex.closed > 0);
  await healthy.bot.verify(); await healthy.bot.start(); assert.equal(healthy.bot.isReady(), true);
  await healthy.transport.emit(healthy.message('100000000000000001', '/status')); await healthy.bot.ingress.whenIdle();
  assert(healthy.transport.sent.length > 0); assert.match(readFileSync(join(healthy.config.logsDir, 'bridge.log'), 'utf8'), /SLASH_COMMANDS_FAILED/);
});

test('Bot身份独占锁拒绝重复实例，失败实例关闭后仍不影响原实例；正常close确认释放锁', async t => {
  const first = setup(t), duplicate = setup(t, { appId: first.config.applicationId });
  await first.bot.verify(); await assert.rejects(duplicate.bot.verify()); assert.equal(duplicate.transport.closed, 1);
  assert.equal(first.transport.closed, 0); await first.bot.start(); assert.equal(first.bot.isReady(), true);
  await first.bot.close();
  const replacement = setup(t, { appId: first.config.applicationId }); await replacement.bot.verify();
});

test('close缓存同一失败Promise并继续关闭数据库与锁，不能第二次伪报成功', async t => {
  const f = setup(t); await f.bot.verify(); f.transport.failClose = true;
  const first = f.bot.close(), second = f.bot.close(); assert.equal(first, second);
  await assert.rejects(first, /停止结果未知/); await assert.rejects(f.bot.close(), /停止结果未知/);
  assert.equal(f.transport.closed, 1); assert.throws(() => f.bot.tasks.activeCount('closed'));
  const replacement = setup(t, { appId: f.config.applicationId }); await replacement.bot.verify();
});

test('主控停止证明只接受执行适配器程序证据，没有已知会话或仅恢复数据库都保持unknown', async t => {
  const f = setup(t); const store = new SessionStore(f.config.dataDir), conversation = store.createConversation(f.config.ownerUserId!, 'codex', f.config.workspace, { controllerMode: true }); store.close();
  assert.equal(await f.bot.confirmControllerStopped(conversation.id), false); assert.equal(await f.bot.confirmControllerStopped('unknown'), false);
  f.controllers.codex.stopProof = true; assert.equal(await f.bot.confirmControllerStopped(conversation.id), true);
  await f.bot.close(); assert.equal(await f.bot.confirmControllerStopped(conversation.id), false);
});

test('实际main --check完整加载v4启动集合而不访问网络、创建运行数据或争抢项目锁', async t => {
  const root = ownTemporaryDirectory(mkdtempSync(join(tmpdir(), 'bridge-main-check-')), 'bridge-main-check-'), configPath = join(root, 'config.json');
  const workspace = join(root, 'contexts'), registry = join(workspace, 'bridge-registry');
  const write = (path: string, value: unknown) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
  write(join(registry, 'config.json'), { version: 4, controllers: ['a', 'b'], startupControllers: ['a', 'b'],
    channels: ['feishu:cli_offlinea', 'feishu:cli_offlineb'], principals: [{ id: 'owner', accounts: { 'feishu:cli_offlinea': 'ou_ownera', 'feishu:cli_offlineb': 'ou_ownerb' } }], spaces: [] });
  for (const name of ['a', 'b']) {
    const applicationId = `cli_offline${name}`, channelId = `feishu:${applicationId}`, directory = join(registry, 'channels', 'lark', 'bots', applicationId);
    write(join(directory, 'config.json'), { version: 1, id: channelId, platform: 'feishu', applicationId, profile: `feishu/${name}`, allowedUserIds: [`ou_owner${name}`], network: { proxyPort: null } });
    write(join(directory, 'credentials.json'), { version: 1, appSecret: 'fake-secret-never-output' });
    write(join(registry, 'controllers', name, 'config.json'), { version: 1, id: name, ownerPrincipalId: 'owner', backend: { kind: 'native', agent: 'codex' }, channelId });
  }
  write(configPath, { version: 4, workspaceRoot: workspace,
    commands: { codex: { command: process.execPath, args: [] }, claude: { command: process.execPath, args: [] } } });
  const lock = await acquireInstanceLock(projectRoot, root); t.after(() => new Promise<void>(resolve => lock.close(() => resolve())));
  const checked = spawnSync(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url)), '--check', '--config', configPath],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' } });
  assert.equal(checked.status, 0, checked.stderr); assert.match(checked.stdout, /CONFIG_OK.*bots=2.*feishu\/a,feishu\/b/);
  assert(!checked.stdout.includes('fake-secret')); assert.equal(existsSync(join(workspace, 'bridge-local')), false);
  for (const name of ['a', 'b']) assert.equal(existsSync(join(registry, 'controllers', name, 'data')), false);
});


test('真实群执行助手结果经任务回调进入Host完成入口，保留冻结来源且不伪造真人消息', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  await f.transport.emit(f.message('100000000000000001', '/new')); await until(() => f.initialization.includes('ready'));
  const input = f.message('100000000000000002', '群工作', true), c = f.bot.manager.currentConversation(f.config.ownerUserId!)!;
  const groupContext: NonNullable<AgentTurn['groupContext']> = { eventId: 'host-event', rootId: 'root', botId: f.config.botId!, spaceId: input.space!.spaceId,
    generation: 1, bindingEpoch: 1, originChannelId: input.channelId, principalId: 'owner', scene: '授权群现场' };
  await f.bot.manager.handle({ ...input, imagePaths: [], groupContext }); await until(() => f.bot.manager.isIdle());
  const created = f.bot.tasks.createContext({ conversationId: c.id, userId: c.userId, agent: c.agent, nativeId: c.nativeId, cwd: c.cwd,
    channelId: input.channelId, originMessageId: input.id, groupContext });
  await f.bot.controller!.invoke({ conversation: c, text: '原工作', imagePaths: [], groupContext, taskContextPath: created.contextPath,
    signal: new AbortController().signal, onProgress() {} }, 'bridge_start_worker', { title: '群授权调查', prompt: '保持原目标' });
  await until(() => f.groupCompletions.length === 1);
  const result = f.groupCompletions[0]!; assert.deepEqual(result.groupContext, groupContext); assert.equal(result.channelId, input.channelId);
  const inspect = new SessionStore(f.config.dataDir); try { assert.equal(inspect.getMessage(result.id), null); } finally { inspect.close(); }
});

test('旧误登记群游标不会走DM历史或附件准备，也不成为启动私聊通知目标', async t => {
  const f = setup(t); const legacy = f.message('100000000000000001', '旧群消息', true);
  f.bot.ingress.capture(legacy); await f.bot.verify(); await f.bot.start(); await f.bot.ingress.whenIdle();
  assert.equal(f.transport.histories.length, 0); assert.equal(f.transport.downloads.length, 0); assert.equal(f.controllers.codex.turns.length, 0);
  await f.bot.publishReadyLifecycle(); assert.equal(f.transport.lifecycle.find(event => event.phase === 'ready')!.recipient, undefined);
});

test('事务巡视真实入口沿用默认助手，三平台只读摘要回主控，可静默且new后保留', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  assert.equal(f.bot.housekeeper!.store.read(), null);
  await f.transport.emit(f.message('100000000000000001', '建立当前主控'));
  await until(() => !!f.bot.manager.currentConversation(f.config.ownerUserId!)?.nativeId && f.bot.manager.isIdle());
  f.bot.controller!.store.setWorkerDefault('local', { kind: 'ordinary', agent: 'codex', model: 'offline-model', effort: null });
  const transactionRoot = join(f.config.workspace, 'bridge-transaction-sync'); mkdirSync(transactionRoot, { recursive: true });
  const entries = ['feishu', 'chatgpt', 'bilibili'];
  let reads = 0, issuedFollowups = false;
  const followupTurns: AgentTurn[] = [];
  const followupHandles: Array<{ workerId: string; jobId: string }> = [];
  const controllerRun = f.controllers.codex.run.bind(f.controllers.codex);
  f.controllers.codex.run = async turn => {
    if (turn.event?.text.includes('B站：仅观看记录') && !issuedFollowups) {
      issuedFollowups = true;
      followupHandles.push(await f.invoke(turn, 'bridge_start_worker', { title: '管家判断后的普通跟进', prompt: 'FOLLOWUP_NOW：仅执行已授权的后续核查' }, 'housekeeper-followup') as { workerId: string; jobId: string });
      await f.invoke(turn, 'bridge_schedule_worker', { title: '管家预约的普通跟进', prompt: 'FOLLOWUP_SCHEDULED：核对新进展', afterSeconds: 60 }, 'housekeeper-followup-plan');
      await f.invoke(turn, 'bridge_schedule_controller', { title: '管家预约复核', text: 'HOUSEKEEPER_REASSESS：复核任务进展', afterSeconds: 60 }, 'housekeeper-reassess-plan');
    }
    return controllerRun(turn);
  };
  f.execution.codex.run = async turn => {
    assert.equal(turn.conversation.model, 'offline-model');
    const nativeId = 'worker-' + turn.conversation.id; turn.onNativeId?.(nativeId);
    if (turn.conversation.title === '事务同步摘要') {
      reads++; assert.equal(turn.readOnly, true);
      const input = readFileSync(f.bot.housekeeper!.store.read()!.run!.inputPath, 'utf8');
      for (const site of entries) assert(input.includes(site + ' real input'), `Missing ${site} fixture in: ${input}`);
      assert(turn.text.includes(input), '冻结的三平台正文直接送到默认助手');
      return { nativeId, text: '飞书：范围明确。GPT：保留纠正。B站：仅观看记录。' };
    }
    followupTurns.push(turn); assert.notEqual(turn.readOnly, true, '主控后续执行助手不能继承只读摘要职责');
    return { nativeId, text: turn.text.includes('FOLLOWUP_SCHEDULED') ? '预约跟进已核查' : '即时跟进已核查' };
  };
  const housekeeperCallbacks = (f.bot.housekeeper as unknown as { callbacks: { isPaused(): boolean } }).callbacks;
  const originalIsPaused = housekeeperCallbacks.isPaused;
  // Hold only this test's scheduler while publishing its three fixtures. A real timer may otherwise
  // correctly scan the first completed platform before the remaining readable files have been written.
  housekeeperCallbacks.isPaused = () => true;
  t.after(() => { housekeeperCallbacks.isPaused = originalIsPaused; });
  await f.transport.emit(f.message('100000000000000002', '/housekeeper on'));
  await until(() => f.bot.housekeeper!.store.read()?.enabled === true);
  const began = f.bot.housekeeper!.store.read()!;
  // New publications arrive after the enable command; the same scan path handles every round.
  for (const site of entries) {
    const dir = join(transactionRoot, site); mkdirSync(dir, { recursive: true });
    const file = join(dir, 'conversation.md');
    writeFileSync(file, `${site} / 会话正文\nOwner 09:12：${site} real input\n`);
    utimesSync(file, new Date(began.enabledAt), new Date(began.enabledAt));
  }
  housekeeperCallbacks.isPaused = originalIsPaused;
  await f.bot.housekeeper!.poll();
  await until(() => f.controllers.codex.turns.some(turn => turn.event?.text.includes('B站：仅观看记录')) && f.bot.manager.isIdle()).catch(error => {
    t.diagnostic(f.bot.housekeeper!.status());
    t.diagnostic(JSON.stringify(f.bot.controller!.store.jobs().map(job => ({ status: job.status, error: job.executionError, purpose: job.origin.purpose }))));
    throw error;
  });
  await f.bot.housekeeper!.poll();
  const acknowledged = f.bot.housekeeper!.store.read()!; assert(acknowledged.cursor); assert(!acknowledged.run);
  assert.equal(reads, 1); assert.equal(f.transport.sent.filter(message => message.text.includes('B站：仅观看记录')).length, 0, '主控静默不转发内部摘要');
  await until(() => f.controllers.codex.turns.some(turn => turn.event?.text.includes('即时跟进已核查')) && f.bot.manager.isIdle());
  assert.equal(followupHandles.length, 1);
  const followup = f.bot.controller!.store.getWorker(followupHandles[0]!.workerId)!;
  assert.equal(followup.origin.housekeeperAuthorization, true); assert.notEqual(followup.origin.purpose, 'housekeeper');
  const plans = f.bot.controller!.store.schedules(); assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.equal(plan.origin.housekeeperAuthorization, true); assert.equal(plan.origin.purpose, 'schedule');
    plan.dueAt = new Date(Date.now() - 1000).toISOString(); f.bot.controller!.store.saveSchedule(plan);
  }
  await f.bot.controller!.poll();
  await until(() => f.controllers.codex.turns.some(turn => turn.event?.text.includes('预约跟进已核查'))
    && f.controllers.codex.turns.some(turn => turn.event?.text.includes('HOUSEKEEPER_REASSESS')) && f.bot.manager.isIdle());
  assert.equal(followupTurns.length, 2);
  assert(f.controllers.codex.turns.filter(turn => turn.event?.text.includes('已核查') || turn.event?.text.includes('HOUSEKEEPER_REASSESS'))
    .every(turn => turn.conversation.id === followup.origin.conversationId), '完成结果和预约仍回到当前主控');
  const controllerTurns = f.controllers.codex.turns.length;
  await f.transport.emit(f.message('100000000000000003', '/housekeeper status'));
  assert.equal(f.controllers.codex.turns.length, controllerTurns, '查状态不启动模型');
  const beforeNew = f.bot.manager.currentConversation(f.config.ownerUserId!)!.id;
  await f.transport.emit(f.message('100000000000000004', '/new'));
  await until(() => f.bot.manager.currentConversation(f.config.ownerUserId!)?.id !== beforeNew && !!f.bot.manager.currentConversation(f.config.ownerUserId!)?.nativeId && f.bot.manager.isIdle());
  assert.equal(f.bot.housekeeper!.store.read()!.enabledAt, began.enabledAt);
  assert.deepEqual(f.bot.housekeeper!.store.read()!.cursor, acknowledged.cursor);
  await f.transport.emit(f.message('100000000000000005', '/housekeeper off'));
  await until(() => f.bot.housekeeper!.store.read()!.enabled === false);
  assert.equal(f.bot.housekeeper!.store.read()!.enabled, false);
  await f.transport.emit(f.message('100000000000000006', '/housekeeper on'));
  await until(() => f.bot.housekeeper!.store.read()!.enabled === true);
  await f.transport.emit(f.message('100000000000000007', '/stop'));
  await until(() => f.bot.housekeeper!.store.read()!.enabled === false && f.bot.manager.isIdle());
  assert.equal(f.bot.housekeeper!.store.read()!.enabled, false, 'stop停止本Bot的主动巡视');
});

test('真实完成回调仅对已确认退出且未提交的元数据失败提供管家重试证明', async t => {
  const f = setup(t); await f.bot.verify(); await f.bot.start();
  const input = f.message('100000000000000001', '建立失败回执核对会话');
  await f.transport.emit(input);
  await until(() => !!f.bot.manager.currentConversation(f.config.ownerUserId!)?.nativeId && f.bot.manager.isIdle());
  const conversation = f.bot.manager.currentConversation(f.config.ownerUserId!)!;
  const initialRun = f.controllers.codex.run.bind(f.controllers.codex);
  const cases = [
    { name: '已退出的独立元数据前置检查', error: new MetadataProbeError(new Error('model list failed'), true), safe: true, submitted: false },
    { name: '常规未知失败', error: new Error('unknown controller failure'), safe: false, submitted: false },
    { name: '元数据进程退出未确认', error: new MetadataProbeError(new Error('probe exit unknown'), false), safe: false, submitted: false },
    { name: '主控已经提交但最终结果未知', error: new Error('accepted controller turn failed'), safe: false, submitted: true },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    let calls = 0;
    f.controllers.codex.run = async turn => {
      if (!turn.event) return initialRun(turn);
      calls++;
      if (item.submitted) turn.onControllerState?.({ attempt: 1, phase: 'accepted', submission: 'accepted' });
      throw item.error;
    };
    const created = f.bot.tasks.createContext({ conversationId: conversation.id, userId: conversation.userId,
      channelId: input.channelId, originMessageId: input.id, agent: conversation.agent, nativeId: conversation.nativeId, cwd: conversation.cwd });
    const capability = JSON.parse(readFileSync(created.contextPath, 'utf8')) as TaskContextFile;
    const task = f.bot.tasks.register(capability, '失败分类：' + item.name);
    f.bot.tasks.acceptObservedResult(task.taskId, 'completed', '已完成的真实任务登记回文');
    f.bot.tasks.closeContext(created.contextId);
    const event = f.bot.tasks.queuedEvents().find(value => value.taskId === task.taskId)!;
    assert(event, '完成事件须经真实任务表登记');
    f.bot.manager.completionAvailable();
    await until(() => f.bot.tasks.eventState(event.id) === 'uncertain' && f.bot.manager.isIdle());
    assert.equal(calls, 1, '失败回调不得自行重放主控输入');
    const persisted = new TaskRegistry(f.config.dataDir);
    let reason: { stage?: string; submitted?: boolean; processStopped?: boolean };
    try {
      assert.equal(persisted.eventState(event.id), 'uncertain');
      assert.equal(persisted.eventReason(event.id), f.bot.tasks.eventReason(event.id));
      reason = JSON.parse(persisted.eventReason(event.id)!);
    } finally { persisted.close(); }
    const receipt = f.bot.manager.housekeeperEventReceipt(event.id);
    assert.equal(receipt.state, 'uncertain'); assert.equal(receipt.processed, false);
    assert.equal(receipt.safeToRetry, item.safe ? true : undefined);
    if (item.error instanceof MetadataProbeError) {
      assert.equal(reason.stage, 'preparation'); assert.equal(reason.submitted, false);
      assert.equal(reason.processStopped, item.error.processStopped);
    } else {
      assert.notEqual(reason.stage, 'preparation');
      assert.notEqual(reason.submitted, false, '未知或已提交的失败不能被当作未提交证明');
    }
    if (item.safe) {
      const known = new SessionStore(f.config.dataDir);
      try { known.saveTurnResult(event.id, conversation.id, { nativeId: conversation.nativeId!, text: '另已保存的结果', controlledOutput: true }); }
      finally { known.close(); }
      const afterSavedResult = f.bot.manager.housekeeperEventReceipt(event.id);
      assert.equal(afterSavedResult.processed, true); assert.equal(afterSavedResult.safeToRetry, undefined,
        '即使前置失败原因仍在，已保存结果也禁止自动重试');
    }
  });
});

test('渠道真实用户与主控稳定身份分离，原始来源保留且收件库归渠道',async t=>{
  const f=setup(t,{canonical:true});await f.bot.verify();await f.bot.start();
  const message=f.message('100000000000000099','核对独立身份');await f.transport.emit(message);
  await until(()=>f.bot.manager.isIdle()&&f.controllers.codex.turns.some(turn=>turn.text.includes('核对独立身份')));
  const turn=f.controllers.codex.turns.find(turn=>turn.text.includes('核对独立身份'))!;
  assert.equal(turn.conversation.userId,'principal:owner');assert.equal(turn.source!.userId,'principal:owner');
  assert.equal(turn.source!.original!.userId,message.userId);
  assert.equal(f.bot.ingress.getMessage(message.id)!.userId,message.userId);
  assert(existsSync(join(f.config.channelDataDir!,'ingress.sqlite')));
  assert(!existsSync(join(f.config.dataDir,'ingress.sqlite')));
});
