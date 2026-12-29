import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../src/manager.js';
import { SessionStore } from '../src/store.js';
import { ControllerRuntime } from '../src/controller/runtime.js';
import { TaskRegistry, type TaskContextFile } from '../src/tasks.js';
import type { AgentAdapter, AgentResult, AgentTurn, BridgeConfig, ReplyOptions } from '../src/types.js';

async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < end, 'workspace flow timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
class Children implements AgentAdapter {
  async getModelInfo() { return { defaultModel: 'gpt-6.1-sol', models: [{ id: 'gpt-6.1-sol', displayName: 'Sol', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] }] }; }
  turns: AgentTurn[] = [];
  pending = new Map<string, (result: AgentResult) => void>();
  async run(turn: AgentTurn): Promise<AgentResult> {
    this.turns.push(turn); turn.onNativeId?.('child-' + turn.conversation.id); turn.onReady?.();
    return new Promise(resolve => this.pending.set(turn.conversation.id, resolve));
  }
  finish(index: number, text = JSON.stringify({ continuation: '保留用户纠正：只调查，不自动续做旧任务。' })) {
    const turn = this.turns[index]!; const resolve = this.pending.get(turn.conversation.id); assert.ok(resolve);
    this.pending.delete(turn.conversation.id); resolve({ nativeId: 'child-' + turn.conversation.id, text });
  }
  async interrupt(id: string) { const pending = this.pending.get(id); if (pending) { this.pending.delete(id); pending({ nativeId: 'child-' + id, text: 'stopped' }); } }
  async close() { for (const id of this.pending.keys()) await this.interrupt(id); }
}
class Controller implements AgentAdapter {
  turns: AgentTurn[] = [];
  hook?: (turn: AgentTurn) => Promise<void>;
  async run(turn: AgentTurn): Promise<AgentResult> {
    this.turns.push(turn); const nativeId = turn.conversation.nativeId ?? 'parent-' + turn.conversation.id;
    turn.onNativeId?.(nativeId); turn.onModel?.('gpt-6.1-sol'); turn.onReasoningEffort?.('medium');
    await this.hook?.(turn);
    if (turn.event?.introductionRequested) await turn.onPublicMessage?.('工作区介绍已送达', [], 'intro-' + turn.conversation.id);
    else if (!turn.event) await turn.onPublicMessage?.('收到：' + turn.text, [], 'reply-' + this.turns.length);
    return { nativeId, text: 'DONE', controlledOutput: true };
  }
  async interrupt() {}
  async close() {}
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-workspace-flow-'));
  const shared = join(root, 'shared'); mkdirSync(shared);
  writeFileSync(join(shared, 'README.md'), '# Shared bridge rules\nRules remain verbatim.\n{{include:bridge/controller-protocol}}\n{{include:bridge/tool-index}}\n{{include:workspace/MEMORY.md}}\n');
  writeFileSync(join(shared, 'MEMORY.md'), '# Memory\n- 工位派工优先 Client／Lua，流程遵循 MyHaruSkills\n- 不擅自换模型\n');
  const config: BridgeConfig = { token: '', allowedUserIds: ['owner'], defaultAgent: 'codex', workspace: shared, contextWorkspace: shared, workingCwd: shared,
    controllerMode: true, dataDir: join(root, 'data'), attachmentsDir: join(root, 'attachments'), logsDir: join(root, 'logs'), proxyUrl: null,
    commands: { codex: { command: 'fake', args: [] }, claude: { command: 'fake', args: [] } }, maxImageBytes: 1024 };
  const registry = new TaskRegistry(config.dataDir), children = new Children(), controller = new Controller(), inspect = new SessionStore(config.dataDir);
  const replies: Array<{ text: string; channel: string }> = [], errors: unknown[] = [], states: string[] = [];
  let paused = false, now = Date.now(), failIntro = false, failInitialization = false;
  let initializationWait: Promise<void> | undefined;
  let manager: SessionManager, runtime: ControllerRuntime;
  const makeRuntime = () => new ControllerRuntime(config, { codex: children, claude: children }, registry, {
    onCompletion: () => { if (!paused) manager.completionAvailable(); }, onError: error => { errors.push(error); }, now: () => now, pollIntervalMs: 60000 });
  const makeManager = () => new SessionManager(config, { codex: controller, claude: controller }, {
    sendText: async (channel, text, _options?: ReplyOptions) => { if (failIntro && text.includes('工作区介绍已送达')) throw new Error('delivery unknown'); replies.push({ channel, text }); },
  }, { mergeDelayMs: 0, taskRegistry: registry,
    onInitializeWorkspace: async turn => { await initializationWait; if (failInitialization) throw new Error('initialization dispatch failed'); return runtime.initializeWorkspace(turn); }, onInitializationError: (_c, error) => { errors.push(error); },
    onInitializationState: (_c, state) => { states.push(state); },
    onDetach: id => runtime.detachConversation(id), onStop: id => runtime.cancelConversation(id) });
  runtime = makeRuntime(); manager = makeManager();
  const f = { root, shared, config, registry, children, controller, inspect, replies, errors, states,
    get manager() { return manager; }, get runtime() { return runtime; },
    send: (id: string, text: string, userId = 'owner', channelId = 'dm') => manager.handle({ id, text, userId, channelId, imagePaths: [] }),
    pause(value = true) { paused = value; if (!value) manager.completionAvailable(); }, failIntro() { failIntro = true; },
    async ready() { await until(() => manager.isIdle() && states.includes('ready')); },
    advance(ms: number) { now += ms; },
    beforeInitialization(wait: Promise<void>) { initializationWait = wait; }, failInitialization() { failInitialization = true; },
    async restart() { await manager.close(); await runtime.close(); runtime = makeRuntime(); manager = makeManager(); await manager.recover(); await runtime.start(); },
  };
  t.after(async () => { await manager.close(); await runtime.close(); inspect.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  return f;
}

test('普通 /new 直接载入文档，无初始化助手、无执行计数，介绍只发一次', async t => {
  const f = fixture(t); await f.send('new', '/new'); await f.ready();
  assert.equal(f.children.turns.length, 0); assert.equal(f.runtime.store.workers().length, 0);
  assert.equal(f.registry.activeCount(f.inspect.getActive('owner')!.id), 0);
  assert.equal(f.controller.turns.filter(turn => turn.event?.kind === 'workspace-context').length, 1);
  assert.equal(f.replies.filter(reply => reply.text.includes('工作区介绍已送达')).length, 1);
  await f.restart(); await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.children.turns.length, 0); assert.equal(f.replies.filter(reply => reply.text.includes('工作区介绍已送达')).length, 1);
});
test('首条普通消息及图片继续同一原生父，不把用户请求转交初始化助手', async t => {
  const f = fixture(t); await f.send('hello', '普通用户问题'); await f.ready();
  const parent = f.inspect.getActive('owner')!; await f.send('again', '继续问题'); await until(() => f.manager.isIdle());
  assert.equal(f.children.turns.length, 0); assert.equal(f.inspect.getActive('owner')!.nativeId, parent.nativeId);
  assert.deepEqual(f.controller.turns.filter(turn => !turn.event).map(turn => turn.text), ['普通用户问题', '继续问题']);
});
for (const argument of ['c', 'continue']) test(`/new ${argument} 只派一个历史助手，不让它压缩工作区规则`, async t => {
  const f = fixture(t); await f.send('old', '旧目标：只调查，不能重装'); await f.ready();
  const before = f.inspect.getActive('owner')!; await f.send('new', '/new ' + argument); await until(() => f.children.turns.length === 1);
  const parent = f.inspect.getActive('owner')!, child = f.children.turns[0]!;
  assert.notEqual(parent.id, before.id); assert.match(child.text, /^你是主控的历史续接助手/);
  assert.equal(child.text.match(/source\.json/g)?.length, 1);
  assert.equal(child.text.match(/仅返回严格 JSON/g)?.length, 1);
  assert.match(child.text, /不提炼或继承长期用户偏好/);
  assert.match(child.text, /README\.md 与 MEMORY\.md 由桥重新载入，以最新版本为准/); assert.doesNotMatch(child.text, /目标600–800/);
  assert.deepEqual(child.imagePaths, []); assert.equal(child.taskContextPath, undefined);
  const source = JSON.parse(readFileSync(join(f.config.dataDir, 'session-handoffs', parent.id, 'source.json'), 'utf8'));
  assert.ok(source.messages.some((m: { text: string }) => m.text.includes('不能重装')));
  f.children.finish(0); await until(() => f.manager.isIdle() && f.inspect.workspaceNotice(parent.id)?.state === 'delivered');
  assert.equal(f.runtime.store.workers().length, 1); assert.equal(f.children.turns.length, 1);
  assert.ok(f.controller.turns.some(turn => turn.conversation.id === parent.id && turn.event?.text.includes('只调查')));
  await f.restart(); await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(f.children.turns.length, 1);
});
test('没有旧父会话时拒绝 /new c，不新建或启动助手', async t => {
  const f = fixture(t); await f.send('new', '/new c'); assert.equal(f.inspect.getActive('owner'), null); assert.equal(f.children.turns.length, 0);
});
test('普通 /new 不需要默认助手可用，远端默认未设置也能载入规则', async t => {
  const f = fixture(t); f.runtime.store.setWorkerDefault('local', { kind: 'preset', presetId: 'unavailable', effort: null });
  await f.send('new', '/new'); await f.ready(); assert.equal(f.children.turns.length, 0); assert.deepEqual(f.errors, []);
});
test('缺失 Memory 明确报告未完整载入，不运行 LLM 补造、不反复重试', async t => {
  const f = fixture(t); unlinkSync(join(f.shared, 'MEMORY.md')); await f.send('new', '/new'); await until(() => f.manager.isIdle());
  assert.equal(f.children.turns.length, 0); assert.ok(!f.states.includes('ready'));
  assert.ok(f.controller.turns.some(turn => turn.event?.text.includes('MEMORY.md')));
  const count = f.controller.turns.filter(turn => turn.event?.kind === 'workspace-context').length;
  await f.send('next', '正常继续'); await until(() => f.manager.isIdle());
  assert.equal(f.controller.turns.filter(turn => turn.event?.kind === 'workspace-context').length, count);
});
test('旧父载入尚未完成时切换，新父不接受旧介绍或迟到载入结果', async t => {
  const f = fixture(t); let first = true;
  f.controller.hook = turn => {
    if (!first || turn.event?.kind !== 'workspace-context') return Promise.resolve();
    first = false;
    return new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }));
  };
  await f.send('first', '/new'); await until(() => f.controller.turns.length === 1);
  const previous = f.inspect.getActive('owner')!; await f.send('second', '/new'); await f.ready();
  const current = f.inspect.getActive('owner')!; assert.notEqual(current.id, previous.id);
  assert.equal(f.controller.turns.filter(turn => turn.conversation.id === current.id).length, 1);
  assert.equal(f.replies.filter(reply => reply.text.includes('工作区介绍已送达')).length, 1); assert.equal(f.children.turns.length, 0);
});

test('真实用户消息在载入介绍执行期间到达，串行续接同一父会话', async t => {
  const f = fixture(t), g = gate(); f.controller.hook = turn => turn.event?.kind === 'workspace-context' ? g.promise : Promise.resolve();
  await f.send('new', '/new'); await until(() => f.controller.turns.length === 1);
  await f.send('question', '我现在问的问题'); g.release(); await f.ready();
  assert.equal(f.controller.turns.filter(turn => !turn.event).length, 1);
  assert.equal(new Set(f.controller.turns.map(turn => turn.conversation.id)).size, 1); assert.equal(f.children.turns.length, 0);
});
test('介绍投递未知不自动重发或重新运行主控，重启保留未知事实', async t => {
  const f = fixture(t); f.failIntro(); await f.send('new', '/new'); await until(() => f.manager.isIdle());
  const attempts = f.controller.turns.length; await f.restart(); await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(f.controller.turns.length, attempts); assert.equal(f.children.turns.length, 0);
});
test('主动 /cwd 选择工程目录后，/new 与 /new c 都保留它，规则仍来自共享工作区', async t => {
  const f = fixture(t), project = join(f.root, 'project'); mkdirSync(project);
  await f.send('cwd', '/cwd ' + project); await f.ready(); assert.equal(f.inspect.getActive('owner')!.cwdExplicit, true);
  await f.send('new', '/new'); await until(() => f.manager.isIdle()); assert.equal(f.inspect.getActive('owner')!.cwd, project);
  await f.send('continue', '/new c'); await until(() => f.children.turns.length === 1);
  assert.equal(f.inspect.getActive('owner')!.cwd, project); assert.equal(f.children.turns[0]!.conversation.cwd, f.shared);
  f.children.finish(0); await until(() => f.manager.isIdle());
});
for (const command of ['/new', '/new c']) for (const explicit of [false, true]) test(`运行时不推测迁移已保存的工作目录：${command} explicit=${explicit}`, async t => {
  const f = fixture(t), legacy = join(f.root, 'legacy'); mkdirSync(legacy);
  const old = f.inspect.createConversation('owner', 'codex', legacy, { controllerMode: true, cwdExplicit: explicit }); f.inspect.setActive('owner', old.id); f.inspect.setModel(old.id, 'gpt-6.1-sol');
  const cancellation = t.mock.method(f.registry, 'cancelConversation');
  await f.send('new', command);
  assert.deepEqual(cancellation.mock.calls.map(call => call.arguments), [[old.id]]);
  if (command === '/new c') { await until(() => f.children.turns.length === 1); f.children.finish(0); }
  await f.ready();
  assert.equal(f.inspect.getActive('owner')!.cwd, legacy);
  assert.equal(f.inspect.getConversation(old.id)!.cwd, legacy, 'historical session remains unchanged');
});
test('未登记用户不能读取共享规则或启动历史续接', async t => {
  const f = fixture(t); await f.send('bad', '/new c', 'stranger'); assert.equal(f.children.turns.length, 0); assert.equal(f.controller.turns.length, 0);
});
test('不同入口的历史回执不能作为当前父会话的载入证明', async t => {
  const f = fixture(t); await f.send('old', '旧问题'); await f.ready(); await f.send('new', '/new continue'); await until(() => f.children.turns.length === 1);
  const parent = f.inspect.getActive('owner')!; f.children.finish(0); await until(() => f.manager.isIdle());
  const source = f.runtime.store.jobs().find(job => job.origin.conversationId === parent.id)!;
  assert.equal(source.origin.channelId, 'dm'); assert.ok(f.replies.every(reply => reply.channel === 'dm'));
});
for (const command of ['/new', '/new c', '/cwd']) test(`${command} 取消旧定时，已结束普通任务不会被自动重派`, async t => {
  const f = fixture(t); await f.send('old', '旧问题'); await f.ready(); const old = f.inspect.getActive('owner')!;
  const c = f.registry.createContext({ conversationId: old.id, userId: 'owner', channelId: 'dm', originMessageId: 'old', agent: old.agent, nativeId: old.nativeId, cwd: old.cwd });
  const turn: AgentTurn = { conversation: old, taskContextPath: c.contextPath, text: '', imagePaths: [], signal: new AbortController().signal, onProgress() {} };
  await f.runtime.invoke(turn, 'bridge_schedule_controller', { afterSeconds: 60, text: '不能复活的旧提醒' }); f.registry.closeContext(c.contextId);
  await f.send('reset', command === '/cwd' ? '/cwd ' + f.shared : command);
  if (command === '/new c') { await until(() => f.children.turns.length === 1); f.children.finish(0); }
  await until(() => f.manager.isIdle()); f.advance(120000); await f.runtime.poll();
  assert.equal(f.runtime.store.schedules()[0]!.status, 'cancelled'); assert.equal(f.children.turns.length, command === '/new c' ? 1 : 0);
});
test('重启后保留 cwdExplicit，不覆盖用户指定工程', async t => {
  const f = fixture(t), legacy = join(f.root, 'legacy'); mkdirSync(legacy);
  await f.send('cwd', '/cwd ' + legacy); await f.ready(); await f.restart(); await f.send('new', '/new'); await until(() => f.manager.isIdle());
  assert.equal(f.inspect.getActive('owner')!.cwd, legacy); assert.equal(f.inspect.getActive('owner')!.cwdExplicit, true);
});


for (const agent of ['codex', 'claude'] as const) test(`${agent} /new c 期间的普通消息等待历史与介绍，保持同一新父及输入顺序`, async t => {
  const f = fixture(t); f.config.defaultAgent = agent;
  await f.send('old', '旧目标：只调查，禁止修改配置'); await f.ready();
  await f.send('new', '/new c'); await until(() => f.children.turns.length === 1);
  const parent = f.inspect.getActive('owner')!;
  await f.send('during-1', '继续旧目标'); await f.send('during-2', '顺便核对来源');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controller.turns.filter(turn => turn.conversation.id === parent.id).length, 0);
  assert.equal(f.inspect.getMessage('during-1')!.state, 'queued'); assert.equal(f.inspect.getMessage('during-2')!.state, 'queued');
  f.children.finish(0);
  await until(() => f.inspect.getMessage('during-2')!.state === 'completed' && f.manager.isIdle());
  const turns = f.controller.turns.filter(turn => turn.conversation.id === parent.id);
  assert.equal(turns[0]!.event?.introductionRequested, true); assert.equal(turns[0]!.taskContextPath, undefined, '介绍不借用尚未处理的用户消息授权');
  assert.deepEqual(turns.filter(turn => !turn.event).map(turn => turn.text), ['继续旧目标', '顺便核对来源']);
  assert.ok(turns.filter(turn => !turn.event).every(turn => turn.conversation.nativeId === f.inspect.getActive('owner')!.nativeId)); assert.equal(f.children.turns.length, 1);
  assert.equal(f.replies.findIndex(reply => reply.text.includes('工作区介绍已送达')) < f.replies.findIndex(reply => reply.text.includes('收到：继续旧目标')), true);
});

test('普通 /new 在初始化事件尚未生成时也先排队，再介绍再处理消息', async t => {
  const f = fixture(t), g = gate(); f.beforeInitialization(g.promise);
  try {
    await f.send('new', '/new'); await f.send('during', '现在的问题');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.inspect.getMessage('during')!.state, 'queued'); assert.equal(f.controller.turns.length, 0);
    g.release(); await until(() => f.inspect.getMessage('during')!.state === 'completed' && f.manager.isIdle());
    assert.equal(f.controller.turns[0]!.event?.introductionRequested, true); assert.equal(f.children.turns.length, 0);
    assert.equal(f.replies.findIndex(reply => reply.text.includes('工作区介绍已送达')) < f.replies.findIndex(reply => reply.text.includes('收到：现在的问题')), true);
  } finally { g.release(); }
});

test('初始化派发失败报告现有失败回执后释放已排队消息，不等待不存在的介绍', async t => {
  const f = fixture(t), g = gate(); f.beforeInitialization(g.promise); f.failInitialization();
  try {
    await f.send('new', '/new'); await f.send('during', '派发失败后继续');
    assert.equal(f.inspect.getMessage('during')!.state, 'queued');
    g.release(); await until(() => f.inspect.getMessage('during')!.state === 'completed' && f.manager.isIdle());
    assert.equal(f.inspect.workspaceNotice(f.inspect.getActive('owner')!.id)!.outcome, 'request-failed');
    assert(f.replies.some(reply => reply.text.includes('工作区初始化请求未确认完成')));
    assert.equal(f.children.turns.length, 0);
  } finally { g.release(); }
});

test('介绍轮抛错后记录失败并处理普通消息，不永久堵住队列', async t => {
  const f = fixture(t), g = gate();
  f.controller.hook = async turn => { if (turn.event?.introductionRequested) { await g.promise; throw new Error('introduction model failed'); } };
  try {
    await f.send('new', '/new'); await until(() => f.controller.turns.some(turn => turn.event?.introductionRequested));
    await f.send('during', '介绍失败后继续'); assert.equal(f.inspect.getMessage('during')!.state, 'queued');
    g.release(); await until(() => f.inspect.getMessage('during')!.state === 'completed' && f.manager.isIdle());
    const notice = f.inspect.workspaceNotice(f.inspect.getActive('owner')!.id)!;
    assert.equal(notice.outcome, 'load-failed'); assert.equal(notice.state, 'delivered');
  } finally { g.release(); }
});

test('介绍投递未知仍释放后续消息，重启不重发介绍或重放用户请求', async t => {
  const f = fixture(t), g = gate(); f.failIntro();
  f.controller.hook = async turn => { if (turn.event?.introductionRequested) await g.promise; };
  try {
    await f.send('new', '/new'); await until(() => f.controller.turns.some(turn => turn.event?.introductionRequested));
    await f.send('during', '介绍投递未知后继续'); g.release();
    await until(() => f.inspect.getMessage('during')!.state === 'completed' && f.manager.isIdle());
    const parent = f.inspect.getActive('owner')!;
    assert.equal(f.inspect.workspaceNotice(parent.id)!.state, 'uncertain');
    const count = f.controller.turns.length; await f.restart(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.controller.turns.length, count); assert.equal(f.inspect.getMessage('during')!.state, 'completed');
  } finally { g.release(); }
});

for (const control of ['/stop', '/new']) test(`${control} 可中断 /new c 等待，不执行旧排队消息`, async t => {
  const f = fixture(t); await f.send('old', '旧目标'); await f.ready();
  await f.send('new', '/new c'); await until(() => f.children.turns.length === 1);
  const previous = f.inspect.getActive('owner')!;
  await f.send('cancel-me', '不要执行的旧排队消息'); assert.equal(f.inspect.getMessage('cancel-me')!.state, 'queued');
  await f.send('control', control);
  await until(() => f.inspect.getMessage('cancel-me')!.state === 'cancelled' && f.manager.isIdle());
  assert.equal(f.controller.turns.some(turn => !turn.event && turn.text === '不要执行的旧排队消息'), false);
  assert.equal(f.inspect.workspaceNotice(previous.id)!.state, 'cancelled');
  await f.send('after-control', '控制命令后继续');
  await until(() => f.inspect.getMessage('after-control')!.state === 'completed' && f.manager.isIdle());
});

test('/new c 回执已入库但介绍未执行时重启，仍先介绍再处理原排队消息且不重复摘要', async t => {
  const f = fixture(t); await f.send('old', '旧目标：只调查'); await f.ready(); f.pause();
  await f.send('new', '/new c'); await until(() => f.children.turns.length === 1);
  const parent = f.inspect.getActive('owner')!;
  await f.send('during-restart', '重启后续接旧目标'); assert.equal(f.inspect.getMessage('during-restart')!.state, 'queued');
  f.children.finish(0);
  await until(() => f.registry.queuedEvents().some(event => event.purpose === 'workspace-context' && event.conversationId === parent.id));
  await f.restart();
  await until(() => f.inspect.getMessage('during-restart')!.state === 'completed' && f.manager.isIdle());
  const turns = f.controller.turns.filter(turn => turn.conversation.id === parent.id);
  assert.equal(turns[0]!.event?.introductionRequested, true); assert.equal(f.children.turns.length, 1);
  assert.equal(f.runtime.store.jobs().find(job => job.origin.conversationId === parent.id)!.origin.originMessageId, 'new');
  assert.equal(f.inspect.workspaceNotice(parent.id)!.state, 'delivered');
});


test('/new c 历史摘要及唯一回执修复均失败后，报告读取失败并放行已排队消息', async t => {
  const f = fixture(t); await f.send('old', '旧目标'); await f.ready();
  await f.send('new', '/new c'); await until(() => f.children.turns.length === 1);
  await f.send('during-failure', '历史读取失败后继续');
  f.children.finish(0, 'invalid summary'); await until(() => f.children.turns.length === 2);
  assert.equal(f.inspect.getMessage('during-failure')!.state, 'queued');
  f.children.finish(1, 'invalid repaired summary');
  await until(() => f.inspect.getMessage('during-failure')!.state === 'completed' && f.manager.isIdle());
  assert.equal(f.inspect.workspaceNotice(f.inspect.getActive('owner')!.id)!.outcome, 'read-failed');
  assert(f.replies.some(reply => reply.text.includes('工作区初始化未完成')));
});

test('其他来源的工作区回执不能提前解除 /new c 的介绍等待', async t => {
  const f = fixture(t); await f.send('old', '旧目标'); await f.ready();
  await f.send('new', '/new c'); await until(() => f.children.turns.length === 1);
  const parent = f.inspect.getActive('owner')!;
  await f.send('during-other-source', '仍须等待原历史摘要');
  const context = f.registry.createContext({ conversationId: parent.id, userId: 'owner', channelId: 'other-channel', originMessageId: 'other-origin',
    agent: parent.agent, nativeId: null, cwd: parent.cwd, purpose: 'workspace-context' });
  const task = f.registry.register(JSON.parse(readFileSync(context.contextPath, 'utf8')) as TaskContextFile, '其他入口回执', '00000000-0000-4000-8000-000000000001');
  f.registry.acceptObservedResult(task.taskId, 'completed', '其他来源不能冒充本次初始化'); f.registry.closeContext(context.contextId);
  f.manager.completionAvailable(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.inspect.getMessage('during-other-source')!.state, 'queued');
  assert.equal(f.controller.turns.filter(turn => turn.conversation.id === parent.id).length, 0);
  const other = f.registry.queuedEvents().find(event => event.taskId === task.taskId)!;
  assert(f.registry.claimEvent(other.id)); f.registry.markDelivered(other.id);
  f.children.finish(0);
  await until(() => f.inspect.getMessage('during-other-source')!.state === 'completed' && f.manager.isIdle());
  assert.equal(f.inspect.workspaceNotice(parent.id)!.state, 'delivered');
});
