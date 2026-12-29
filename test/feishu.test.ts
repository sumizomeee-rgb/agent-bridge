import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuTransport, splitUtf8 } from '../src/feishu.js';
import { BotConnectionError } from '../src/bot-connection.js';
import { DurableIngress } from '../src/ingress.js';
import type { BridgeConfig, IncomingDM } from '../src/types.js';
import { groupMessagePayloadHash } from '../src/group-mentions.js';
const prefix = 'feishu:cli_testApp|';
function setup(t: TestContext) {
  const cleaners: Array<() => void | Promise<void>> = [];
  const cleanup = (fn: () => void | Promise<void>) => { cleaners.push(fn); };
  const root = mkdtempSync(join(tmpdir(), 'agent-feishu-')); t.after(async () => { for (const fn of cleaners) await fn(); rmSync(root, { recursive: true, force: true }); });
  const config = { platform: 'feishu', profile: 'feishu/test', scopePrefix: prefix, applicationId: 'cli_testApp', appSecret: 'do-not-print', token: '',
    allowedUserIds: [prefix + 'ou_owner'], externalAllowedUserIds: ['ou_owner'], proxyUrl: null, dataDir: root, attachmentsDir: join(root, 'images'), logsDir: root, workspace: root,
    maxImageBytes: 10 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024, defaultAgent: 'codex', commands: { codex: { command: process.execPath, args: [] }, claude: { command: process.execPath, args: [] } } } as BridgeConfig;
  return { root, config, cleanup };
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const event = (id = 'om_z', override: Record<string, unknown> = {}) => ({ header: { app_id: 'cli_testApp' }, event: {
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } }, message: { message_id: id, create_time: '1700000000000', chat_id: 'oc_chat', chat_type: 'p2p', message_type: 'text', content: '{"text":"/status"}', ...override } } });
test('Feishu accepts whitelisted P2P only and journals opaque identity before acknowledgement', async t => {
  const { root, config, cleanup } = setup(t), accepted: IncomingDM[] = [];
  const ingress = new DurableIngress(root, { allowedUserIds: config.allowedUserIds, handle: async message => { accepted.push(message); }, hasMessage: () => false });
  const bridge = new FeishuTransport(config, message => ingress.receive(message), { onReceive: message => { ingress.capture(message); } }); cleanup(async () => { await bridge.close(); await ingress.close(); });
  const outsider = event('om_bad'); outsider.event.sender.sender_id.open_id = 'ou_other'; await bridge.receiveEvent(outsider);
  await bridge.receiveEvent(event('om_group', { chat_type: 'group' })); assert.equal(ingress.knownChannels().length, 0);
  await bridge.receiveEvent(event()); await bridge.receiveEvent(event());
  const message = ingress.getMessage(prefix + '1700000000000|om_z')!; assert.equal(message.channelId, prefix + 'oc_chat'); assert.equal(message.userId, prefix + 'ou_owner'); assert.equal(message.text, '/status');
  assert.equal(accepted.length, 0); ingress.start(); await ingress.whenIdle(); assert.equal(accepted.length, 1);
});
test('Feishu token cache coalesces authentication and diagnostics never include credential bodies', async t => {
  const { config, cleanup } = setup(t); let auth = 0;
  const http = (async (url: any) => {
    if (String(url).includes('/auth/')) { auth++; return response({ code: 0, tenant_access_token: 'private-token', expire: 7200 }); }
    return response({ code: 0, data: { bot: { app_name: 'Bridge' } } });
  }) as any;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: http }); cleanup(() => bridge.close());
  assert.deepEqual(await Promise.all([bridge.verifyIdentity(), bridge.verifyIdentity()]), ['cli_testApp', 'cli_testApp']); assert.equal(auth, 1); assert.equal(bridge.botUser?.username, 'Bridge');
  const bad = new FeishuTransport(config, async () => {}, { fetch: (async () => response({ code: 999, msg: config.appSecret }, 403)) as any }); cleanup(() => bad.close());
  await assert.rejects(bad.verifyIdentity(), error => error instanceof Error && !error.message.includes(config.appSecret!) && /鉴权失败/.test(error.message));
});
test('Feishu DM history retries the same read after a reset without leaking the cursor', async t => {
  const { config, cleanup } = setup(t), calls: string[] = [], logs: string[] = [];
  const bridge = new FeishuTransport(config, async () => {}, { logger: text => logs.push(text),
    fetch: (async (url: string, options: any) => {
      if (url.includes('/auth/')) return response({ code: 0, tenant_access_token: 'private-token' });
      assert.equal(options.method, 'GET'); calls.push(url);
      if (calls.length === 1) throw new TypeError('sensitive', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) });
      return response({ code: 0, data: { items: [], has_more: false } });
    }) as any });
  cleanup(() => bridge.close());
  const page = await bridge.readDMHistory('oc_private', { pageToken: 'private-page' });
  assert.deepEqual(page.messages, []); assert.equal(calls.length, 2); assert.equal(calls[0], calls[1]);
  assert.match(logs.join(' '), /FEISHU_DM_HISTORY_RETRY.*ECONNRESET/);
  assert.doesNotMatch(logs.join(' '), /private|sensitive/);
});
test('Feishu DM history defers persistent network errors to bot startup and fails closed on denial', async t => {
  const { config, cleanup } = setup(t); let reads = 0, denied = false;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (url: string) => {
    if (url.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    reads++;
    if (denied) return response({ code: 999 }, 403);
    throw new DOMException('timeout', 'TimeoutError');
  }) as any });
  cleanup(() => bridge.close());
  await assert.rejects(bridge.readDMHistory('oc_chat'), BotConnectionError);
  assert.equal(reads, 2); denied = true;
  await assert.rejects(bridge.readDMHistory('oc_chat'), error => error instanceof Error && !(error instanceof BotConnectionError));
  assert.equal(reads, 3);
});
test('Feishu UTF8 splitting preserves all characters; output files are serialized and failed sends are never retried', async t => {
  const { config, cleanup } = setup(t), paths: string[] = [], types: string[] = [];
  const text = '你好🌸'.repeat(5000); const chunks = splitUtf8(text, 24 * 1024); assert.equal(chunks.join(''), text); assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 24 * 1024));
  const http = (async (url: any, options: any) => {
    const path = new URL(String(url)).pathname; paths.push(path);
    if (path.includes('/auth/')) return response({ code: 0, tenant_access_token: 'private-token' });
    if (path.endsWith('/images')) return response({ code: 0, data: { image_key: 'img_test' } });
    if (path.endsWith('/files')) return response({ code: 0, data: { file_key: 'file_test' } });
    if (options.body && typeof options.body === 'string') types.push(JSON.parse(options.body).msg_type);
    return response({ code: 0, data: {} });
  }) as any;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: http }); cleanup(() => bridge.close());
  await bridge.sendText('oc_chat', 'hello', { images: [{ filename: 'image.png', contentType: 'image/png', data: Buffer.from([137,80,78,71,13,10,26,10]) }],
    files: [{ filename: 'note.txt', contentType: 'text/plain', data: Buffer.from('file') }] });
  assert.deepEqual(types, ['text', 'image', 'file']);
  const before = paths.length; await assert.rejects(bridge.sendText('oc_chat', 'do not send', { files: [{ filename: 'empty', contentType: 'text/plain', data: Buffer.alloc(0) }] }), /为空/); assert.equal(paths.length, before);
  let sends = 0;
  const failed = new FeishuTransport(config, async () => {}, { fetch: (async (url: any) => String(url).includes('/auth/') ? response({ code: 0, tenant_access_token: 'token' }) : (sends++, response({ code: 999, msg: 'internal' }, 500))) as any }); cleanup(() => failed.close());
  await assert.rejects(failed.sendText('oc_chat', 'one'), /未自动重发/); assert.equal(sends, 1);
});
test('飞书卡片按可见正文和图片接收，图片去重，卡片文本不触发命令', async t => {
  const { config, cleanup } = setup(t), received: IncomingDM[] = [];
  const urls: string[] = [];
  const bridge = new FeishuTransport(config, async m => { received.push(m); }, { fetch: (async (url: string) => {
    if (url.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    if (url.includes('/resources/')) { urls.push(url); return new Response(new Uint8Array([137,80,78,71,13,10,26,10])); }
    return response({ code: 0, data: {} });
  }) as any });
  cleanup(() => bridge.close());
  const content = JSON.stringify({ header: { title: { content: '/new' } }, body: { elements: [
    { tag: 'markdown', content: '海报' }, { tag: 'img', img_key: 'img_one' }, { tag: 'img', image_key: 'img_one' },
  ] } });
  await bridge.receiveEvent(event('om_card', { message_type: 'interactive', content }));
  const card = received[0]!;
  assert.equal(card.text, '[飞书卡片]\n/new\n海报');
  assert.equal((await bridge.downloadImages(card)).length, 1);
  assert.deepEqual(await bridge.downloadFiles(card), []);
  assert.equal(urls.length, 1); assert.ok(urls[0]!.endsWith('/im/v1/messages/om_card/resources/img_one?type=image'));
});

test('飞书卡片的升级插图、空内容和损坏内容均不冒充附件', async t => {
  const { config, cleanup } = setup(t), received: IncomingDM[] = [];
  const bridge = new FeishuTransport(config, async m => { received.push(m); }, { onReceive: () => false });
  cleanup(() => bridge.close());
  const placeholder = JSON.stringify({ title: '示例', elements: [[{ tag: 'img', image_key: 'img_rocket' },
    { tag: 'text', text: '请升级至最新版本客户端，以查看内容' }, { tag: 'text', text: '' }]] });
  for (const [i, content] of [placeholder, '{}', '{'].entries())
    await bridge.receiveEvent(event('om_card' + i, { message_type: 'interactive', content }));
  assert.equal(received.length, 3);
  assert.match(received[0]!.text, /示例[\s\S]*原卡内容不可见/);
  for (const card of received) { assert.ok(card.text); assert.deepEqual(card.attachments, []); }
});

test('合并转发内的飞书卡片保留图片所属外层消息', async () => {
  const { readFeishuForwarded } = await import('../src/feishu-forward.js');
  const content = JSON.stringify({ title: '卡片', elements: [[{ tag: 'img', image_key: 'img_x' }, { tag: 'text', text: '正文' }]] });
  const result = await readFeishuForwarded('om_parent', async () => [
    { message_id: 'om_child', upper_message_id: 'om_parent', msg_type: 'interactive', body: { content } },
  ]);
  assert.equal(result.messages[0]!.text, '卡片\n正文');
  assert.equal(result.messages[0]!.attachments[0]?.resourceKey, 'img_x');
  assert.equal(result.messages[0]!.attachments[0]?.messageId, 'om_parent');
});

test('Feishu validates actual image bytes, leaves ordinary files to file intake and removes partial downloads', async t => {
  const { config, cleanup } = setup(t); config.maxImageBytes = 10;
  const http = (async (url: any) => {
    if (String(url).includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    return new Response(String(url).includes('bad') ? new Uint8Array(32) : new Uint8Array([137,80,78,71,13,10,26,10]));
  }) as any;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: http }); cleanup(() => bridge.close());
  const message: IncomingDM = { id: prefix + '1700000000000|om_source', channelId: prefix + 'oc_chat', userId: prefix + 'ou_owner', text: '', attachments: [
    { id: 'img_good', filename: 'image', size: 0, url: '', content_type: 'image/unknown', resourceKey: 'img_good', messageId: 'om_source' },
    { id: 'img_bad', filename: 'image', size: 0, url: '', content_type: 'image/unknown', resourceKey: 'img_bad', messageId: 'om_source' }] };
  await assert.rejects(bridge.downloadImages(message), /超过/); assert.deepEqual(readdirSync(config.attachmentsDir), []);
  assert.deepEqual(await bridge.downloadImages({ ...message, attachments: [{ ...message.attachments[0]!, content_type: 'application/octet-stream' }] }), []);
});
test('Feishu SDK startup waits for core recovery and force-closes on shutdown', async t => {
  const { config, cleanup } = setup(t); let ready = 0, closed = false;
  const bridge = new FeishuTransport(config, async () => {}, { onReady: async () => { ready++; },
    socketFactory: parameters => ({ start: async () => { parameters.onReady?.(); }, close: () => { closed = true; } }) });
  await bridge.start(); assert.equal(ready, 1); await bridge.close(); assert.equal(closed, true);
});

test('飞书实际发送路径使用卡片展示命令和模型回复，生命周期只通知就绪时的当前用户', async t => {
  const { config, cleanup } = setup(t); const messages: any[] = [];
  const http = (async (url: any, options: any) => {
    if (String(url).includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    if (String(url).includes('/messages?')) messages.push(JSON.parse(options.body));
    return response({ code: 0, data: {} });
  }) as any;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: http }); cleanup(() => bridge.close());
  const header = '[Codex · 6.1-sol · 极高 · 1234]';
  await bridge.sendText('oc_chat', header + '\n\n**完成**\n```ts\nconst x = 1;\n```', { repeatHeader: header });
  assert.equal(messages[0].msg_type, 'interactive');
  const card = JSON.parse(messages[0].content); assert.equal(card.header.template, 'green');
  assert.equal(card.header.title.content, 'Codex · 6.1-sol · 极高 · 1234'); assert.match(card.body.elements[0].content, /```ts/);
  await bridge.onBridgeLifecycle({ phase: 'recovering', recipient: { userId: prefix + 'ou_owner', channelId: prefix + 'oc_chat' } });
  await bridge.onBridgeLifecycle({ phase: 'ready', recipient: { userId: prefix + 'ou_outside', channelId: prefix + 'oc_chat' } });
  await bridge.onBridgeLifecycle({ phase: 'ready' }); assert.equal(messages.length, 1);
  await bridge.onBridgeLifecycle({ phase: 'ready', reason: 'restart', recipient: { userId: prefix + 'ou_owner', channelId: prefix + 'oc_chat' } });
  assert.equal(messages.length, 2); assert.equal(messages[1].receive_id, 'oc_chat');
  const readyCard = JSON.parse(messages[1].content);
  assert.equal(readyCard.header.title.content, '【桥】已重启');
  assert.match(JSON.stringify(readyCard.body), /可以继续。/);
  assert(!/机器人：|Profile：|默认 Agent：|\/help|连接与恢复/.test(JSON.stringify(readyCard)), '启动通知只给必要状态');
  assert.equal(JSON.parse(messages[1].content).header.template, 'orange', '系统成功通知也使用黄框，模型回复保留绿框');
});
test('Feishu recovery spans equal timestamps across pages without losing lower opaque IDs or replaying duplicates', async t => {
  const { root, config, cleanup } = setup(t), handled: string[] = [];
  const make = (id: string): IncomingDM => ({ id: prefix + '1700000000000|' + id, userId: prefix + 'ou_owner', channelId: prefix + 'oc_chat', text: id, attachments: [] });
  const ingress = new DurableIngress(root, { allowedUserIds: config.allowedUserIds, handle: async message => { handled.push(message.id); }, hasMessage: () => false }); cleanup(() => ingress.close());
  ingress.seedChannel({ userId: prefix + 'ou_owner', channelId: prefix + 'oc_chat', cursor: make('om_z').id });
  await ingress.recover(async (_channel, options) => options.pageToken === 'next'
    ? { messages: [make('om_a')], oldestId: make('om_a').id, newestId: make('om_a').id, hasMore: false }
    : { messages: [make('om_z')], oldestId: make('om_z').id, newestId: make('om_z').id, hasMore: true, pageToken: 'next' });
  ingress.start(); await ingress.whenIdle(); assert.deepEqual(handled, [make('om_a').id, make('om_z').id]);
  await ingress.receive(make('om_a')); await ingress.whenIdle(); assert.equal(handled.length, 2);
});

test('飞书收件回执不阻塞收件，快速完成等待处理中表情，去重并只清理自己的表情', async t => {
  const { config, cleanup } = setup(t); config.features = { reactions: true };
  const requests: Array<{ method: string; emoji?: string; path: string }> = [];
  let finishTyping!: () => void, received = 0, capture = true;
  const gate = new Promise<void>(resolve => { finishTyping = resolve; });
  const http = (async (url: any, options: any) => {
    const path = new URL(String(url)).pathname;
    if (path.includes('/auth/')) return response({ code: 0, tenant_access_token: 'private-token' });
    const emoji = options.body ? JSON.parse(options.body).reaction_type?.emoji_type : undefined;
    requests.push({ method: options.method, emoji, path });
    if (emoji === 'Status_PrivateMessage') { await gate; return response({ code: 0, data: { reaction_id: 'own-typing' } }); }
    return response({ code: 0, data: { reaction_id: 'done' } });
  }) as any;
  const bridge = new FeishuTransport(config, async () => { received++; }, { fetch: http, onReceive: () => capture }); cleanup(() => bridge.close());
  await bridge.receiveEvent(event()); assert.equal(received, 1);
  const source = { id: prefix + '1700000000000|om_z', channelId: prefix + 'oc_chat' };
  const completed = bridge.markReplyDelivered([source, source]);
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(requests.map(item => item.emoji), ['Status_PrivateMessage']);
  finishTyping(); await completed;
  assert.deepEqual(requests.map(item => [item.method, item.emoji]), [['POST', 'Status_PrivateMessage'], ['POST', 'CheckMark'], ['DELETE', undefined]]);
  assert(requests[2]!.path.endsWith('/own-typing'));
  const before = requests.length; await bridge.receiveEvent(event()); capture = false; await bridge.receiveEvent(event('om_replayed'));
  await bridge.markReplyDelivered([{ ...source, id: 'feishu:cli_other|1700000000000|om_other' }]);
  assert.equal(requests.length, before);
});

test('飞书重启后找回自己的处理中表情，送达失败时保留处理中，不影响消息处理', async t => {
  const { config, cleanup } = setup(t); config.features = { reactions: true };
  const deleted: string[] = [], logs: string[] = []; let failDone = false;
  const http = (async (url: any, options: any) => {
    const path = new URL(String(url)).pathname;
    if (path.includes('/auth/')) return response({ code: 0, tenant_access_token: 'private-token' });
    if (options.method === 'GET') return response({ code: 0, data: { items: [
      { reaction_id: 'ours', operator: { operator_type: 'app', operator_id: config.applicationId }, reaction_type: { emoji_type: 'Status_PrivateMessage' } },
      { reaction_id: 'user', operator: { operator_type: 'user', operator_id: 'ou_owner' }, reaction_type: { emoji_type: 'Status_PrivateMessage' } },
      { reaction_id: 'other-bot', operator: { operator_type: 'app', operator_id: 'cli_other' }, reaction_type: { emoji_type: 'Status_PrivateMessage' } },
    ] } });
    if (options.method === 'DELETE') deleted.push(path.split('/').at(-1)!);
    if (failDone && options.method === 'POST') return response({ code: 999, msg: 'private-token' }, 403);
    return response({ code: 0, data: {} });
  }) as any;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: http, logger: log => logs.push(log) }); cleanup(() => bridge.close());
  const source = { id: prefix + '1700000000000|om_old', channelId: prefix + 'oc_chat' };
  await bridge.markReplyDelivered([source]); assert.deepEqual(deleted, ['ours']);
  failDone = true; await bridge.markReplyDelivered([{ ...source, id: prefix + '1700000000000|om_failed' }]); assert.deepEqual(deleted, ['ours']);
  assert.deepEqual(logs, ['FEISHU_RECEIPT_FAILED']); assert(!JSON.stringify(logs).includes('private-token'));
});


test('主控普通飞书私聊不发收件或完成表情，重启靠持久正文分类；命令与群保持', async t => {
  const { config, cleanup } = setup(t); config.controllerMode = true; config.groupMode = true; config.features = { reactions: true };
  const requests: Array<{ path: string; method: string; emoji?: string }> = [], accepted: IncomingDM[] = [];
  const http = (async (url: any, options: any) => {
    const path = new URL(String(url)).pathname;
    if (path.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    const emoji = options.body ? JSON.parse(options.body).reaction_type?.emoji_type : undefined;
    requests.push({ path, method: options.method, emoji });
    return response({ code: 0, data: { reaction_id: 'own-' + path.split('/')[4], items: [], has_more: false } });
  }) as any;
  const first = new FeishuTransport(config, async message => { accepted.push(message); }, { fetch: http }); cleanup(() => first.close());
  await first.receiveEvent(event('om_plain', { content: '{"text":"普通消息"}' }));
  assert.equal(accepted.length, 1); assert.equal(requests.length, 0);
  const saved = { id: accepted[0]!.id, channelId: accepted[0]!.channelId, text: accepted[0]!.text, isGroup: false };
  await first.close();
  const restored = new FeishuTransport(config, async message => { accepted.push(message); }, { fetch: http }); cleanup(() => restored.close());
  await restored.markReplyDelivered([saved]); assert.equal(requests.length, 0, '完成出口不依赖进程内收件记录');
  await restored.receiveEvent(event('om_command'));
  await restored.markReplyDelivered([{ id: prefix + '1700000000000|om_command', channelId: prefix + 'oc_chat', text: '/status', isGroup: false }]);
  await restored.receiveEvent(event('om_public', { chat_type: 'group', content: '{"text":"群消息"}' }));
  await restored.markReplyDelivered([{ id: prefix + '1700000000000|om_public', channelId: prefix + 'oc_chat', text: '群消息', isGroup: true }]);
  assert.equal(requests.filter(item => item.emoji === 'Status_PrivateMessage').length, 2);
  assert.equal(requests.filter(item => item.emoji === 'CheckMark').length, 2);
  assert(requests.every(item => !item.path.includes('om_plain')));
});

test('飞书直接执行普通私聊与缺正文的旧完成调用保留表情', async t => {
  const { config, cleanup } = setup(t); config.controllerMode = false; config.features = { reactions: true };
  const emojis: string[] = [];
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (url: any, options: any) => {
    if (String(url).includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    const emoji = options.body ? JSON.parse(options.body).reaction_type?.emoji_type : undefined;
    if (emoji) emojis.push(emoji);
    return response({ code: 0, data: { reaction_id: 'ours', items: [], has_more: false } });
  }) as any }); cleanup(() => bridge.close());
  await bridge.receiveEvent(event('om_direct', { content: '{"text":"普通消息"}' }));
  await bridge.markReplyDelivered([{ id: prefix + '1700000000000|om_direct', channelId: prefix + 'oc_chat', text: '普通消息', isGroup: false }]);
  assert.deepEqual(emojis, ['Status_PrivateMessage', 'CheckMark']);
  config.controllerMode = true;
  await bridge.markReplyDelivered([{ id: prefix + '1700000000000|om_legacy', channelId: prefix + 'oc_chat' }]);
  assert.equal(emojis.at(-1), 'CheckMark');
});

test('飞书群入口显式启用后向Host提交全部真人，实体提及和回复链保留原始平台身份', async t => {
  const { config, cleanup } = setup(t); config.groupMode = true;
  const accepted: IncomingDM[] = [], captured: IncomingDM[] = [];
  const bridge = new FeishuTransport(config, async message => { accepted.push(message); }, { onReceive: message => { captured.push(message); } }); cleanup(() => bridge.close());
  const group = event('om_group', { chat_type: 'group', chat_id: 'oc_raw', content: JSON.stringify({ text: '@_user_1 /group start' }),
    mentions: [{ key: '@_user_1', name: '同名显示名', id: { open_id: 'ou_realBot' } }, { key: '@_user_2', id: { open_id: 'ou_realBot' } }, { key: '@_user_3', id: { user_id: 'unmapped' } }], parent_id: 'om_parent' });
  await bridge.receiveEvent(group); await bridge.receiveEvent(group);
  assert.equal(accepted.length, 1); assert.equal(captured.length, 1);
  assert.equal(accepted[0]!.text, '/group start');
  assert.equal(accepted[0]!.channelId, prefix + 'oc_raw');
  assert.deepEqual(accepted[0]!.space, { kind: 'group', spaceId: 'oc_raw', mentionedUserIds: ['ou_realBot'], replyToMessageId: 'om_parent' });
  const bot = event('om_bot', { chat_type: 'group' }); bot.event.sender.sender_type = 'app'; await bridge.receiveEvent(bot);
  const outsider = event('om_outsider', { chat_type: 'group' }); outsider.event.sender.sender_id.open_id = 'ou_outsider'; await bridge.receiveEvent(outsider);
  const foreign = event('om_foreign', { chat_type: 'group' }); foreign.header.app_id = 'cli_other'; await bridge.receiveEvent(foreign);
  assert.equal(accepted.length, 2); assert.equal(accepted[1]!.source?.authorType, 'user');
  await bridge.receiveEvent(event('om_plain', { chat_type: 'group', content: '{"text":"@同名显示名 /new"}' }));
  assert.deepEqual(accepted[2]!.space?.mentionedUserIds, []); assert.equal(accepted[2]!.text, '@同名显示名 /new');
  await bridge.receiveEvent(event('om_p2p', { mentions: [{ key: '@_user_1', id: { open_id: 'ou_realBot' } }] }));
  assert.equal(accepted[3]!.space, undefined, '启用群功能不改变私聊事件归属');
});

test('飞书群信息须逐应用验证is_in_chat，名称和数量不代替在群证明', async t => {
  const { config, cleanup } = setup(t); const urls: string[] = []; let inside = false;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    const url = String(input); urls.push(url);
    if (url.includes('/auth/')) return response({ code: 0, tenant_access_token: 'private-token' });
    if (url.endsWith('/bot/v3/info')) return response({ code: 0, data: { bot: { app_name: 'Bot', open_id: 'ou_bot' } } });
    return response({ code: 0, data: url.endsWith('/is_in_chat') ? { is_in_chat: inside } : { chat_mode: 'group', name: '相同群名', owner_id: 'ou_owner', owner_id_type: 'open_id', user_count: '1' } });
  }) as any }); cleanup(() => bridge.close());
  await bridge.verifyIdentity(); assert.equal(bridge.botUser?.id, 'ou_bot');
  assert.deepEqual(await bridge.getGroupInfo('oc_appSpecific'), { spaceId: 'oc_appSpecific', name: '相同群名', ownerId: 'ou_owner', memberCount: 1, botIsMember: false });
  inside = true; assert.equal((await bridge.getGroupInfo('oc_appSpecific')).botIsMember, true);
  assert(urls.some(url => url.endsWith('/members/is_in_chat')));
  await assert.rejects(bridge.getGroupInfo('../oc_other'), /无效/);
});

test('飞书群真人成员分页使用open_id，不能把不完整结果当完整或推导机器人集合', async t => {
  const { config, cleanup } = setup(t); const urls: string[] = []; let limited = false;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    const url = new URL(String(input)); urls.push(url.toString());
    if (url.pathname.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    assert.equal(url.searchParams.get('member_id_type'), 'open_id');
    return response({ code: 0, data: url.searchParams.get('page_token') === 'next&opaque'
      ? { items: [{ member_id_type: 'open_id', member_id: 'ou_owner', name: '可改名' }], has_more: false }
      : { items: [{ member_id_type: 'open_id', member_id: 'ou_other' }], has_more: true, page_token: 'next&opaque', trigger_security_conf_limit: limited } });
  }) as any }); cleanup(() => bridge.close());
  const first = await bridge.listGroupMembers('oc_chat', { limit: 1 });
  assert.deepEqual(first, { members: [{ id: 'ou_other', idType: 'open_id', isBot: false }], hasMore: true, pageToken: 'next&opaque', verification: 'verified', scope: 'humans' });
  assert.deepEqual(await bridge.getGroupMember('oc_chat', 'ou_owner'), { id: 'ou_owner', idType: 'open_id', isBot: false });
  assert.equal(await bridge.getGroupMember('oc_chat', 'ou_missing'), null);
  assert(urls.some(url => url.includes('page_token=next%26opaque')));
  limited = true; assert.equal((await bridge.listGroupMembers('oc_chat')).verification, 'unknown');
  await assert.rejects(bridge.getGroupMember('oc_chat', 'ou_missing'), /无法确认/);
});

test('飞书群查询拒绝权限错误、无在群字段和缺少后续游标，不泄漏原始响应', async t => {
  const { config, cleanup } = setup(t); let mode = 'permission';
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    const url = String(input);
    if (url.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    if (mode === 'permission') return response({ code: 99991672, msg: 'private-token' }, 403);
    if (url.endsWith('/is_in_chat')) return response({ code: 0, data: {} });
    if (url.includes('/members?')) return response({ code: 0, data: { items: [], has_more: true } });
    return response({ code: 0, data: { chat_mode: 'group', name: '同名群' } });
  }) as any }); cleanup(() => bridge.close());
  await assert.rejects(bridge.getGroupInfo('oc_chat'), error => error instanceof Error && /99991672/.test(error.message) && !/private-token/.test(error.message));
  mode = 'partial'; await assert.rejects(bridge.getGroupInfo('oc_chat'), /无法确认/);
  await assert.rejects(bridge.listGroupMembers('oc_chat'), /返回格式/);
});


test('飞书群历史恢复只返回负责人真人，保持原消息、实体提及、回复与群空间，分页边界包含Bot', async t => {
  const { config, cleanup } = setup(t); config.groupMode = true;
  config.externalAllowedUserIds = ['ou_owner', 'ou_other'];
  const queries: URL[] = [], paths: string[] = [];
  const item = (id: string, sender: Record<string, unknown>, changes: Record<string, unknown> = {}) => ({
    message_id: id, chat_id: 'oc_chat', create_time: '1700000000123', msg_type: 'text', sender,
    body: { content: '{"text":"@_user_1 /status"}' }, mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id', name: '可改名' }], parent_id: 'om_parent', ...changes,
  });
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    const url = new URL(String(input)); paths.push(url.pathname);
    if (url.pathname.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    if (url.pathname.endsWith('/is_in_chat')) return response({ code: 0, data: { is_in_chat: true } });
    if (url.pathname.endsWith('/members')) return response({ code: 0, data: { items: [{ member_id: 'ou_owner', member_id_type: 'open_id' }], has_more: false } });
    if (url.pathname.endsWith('/messages')) {
      queries.push(url);
      return response({ code: 0, data: { has_more: true, page_token: 'next&opaque', items: [
        item('om_z', { id: 'cli_other', id_type: 'app_id', sender_type: 'app' }, { body: { content: 'invalid JSON ignored' } }),
        item('om_y', { id: 'ou_other', id_type: 'open_id', sender_type: 'user' }, { body: { content: 'invalid JSON ignored' } }),
        item('om_x', { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' }),
        item('om_x', { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' }),
        item('om_a', { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' }, { deleted: true }),
      ] } });
    }
    return response({ code: 0, data: { chat_mode: 'group' } });
  }) as any }); cleanup(() => bridge.close());
  await assert.rejects(bridge.readGroupHistory('oc_chat'), /明确/);
  const page = await bridge.readGroupHistory('oc_chat', { ownerUserId: 'ou_owner', since: prefix + '1700000000123|om_old', pageToken: 'previous&opaque', limit: 100 });
  assert.equal(page.messages.length, 1); assert.equal(page.messages[0]!.id, prefix + '1700000000123|om_x');
  assert.deepEqual(page.messages[0]!.space, { kind: 'group', spaceId: 'oc_chat', mentionedUserIds: ['ou_bot'], replyToMessageId: 'om_parent' });
  assert.equal(page.messages[0]!.text, '/status'); assert.equal(page.messages[0]!.userId, prefix + 'ou_owner');
  assert.equal(page.oldestId, prefix + '1700000000123|om_a'); assert.equal(page.newestId, prefix + '1700000000123|om_z');
  assert.equal(page.pageToken, 'next&opaque'); assert.equal(page.hasMore, true);
  assert.equal(queries[0]!.searchParams.get('start_time'), '1699999999');
  assert.equal(queries[0]!.searchParams.get('page_token'), 'previous&opaque');
  assert.equal(queries[0]!.searchParams.get('page_size'), '50');
  assert(paths.every(path => !/resources|reactions/.test(path)), '恢复只取元数据，不下载非负责人附件、不做收件反馈');
});

test('飞书群历史成员撤销、群地址错配和分页损坏均拒绝，默认关闭时不发请求', async t => {
  const { config, cleanup } = setup(t); let calls = 0, mode = 'outside';
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    calls++; const url = new URL(String(input));
    if (url.pathname.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    if (url.pathname.endsWith('/is_in_chat')) return response({ code: 0, data: { is_in_chat: mode !== 'outside' } });
    if (url.pathname.endsWith('/members')) return response({ code: 0, data: { items: mode === 'owner-removed' ? [] : [{ member_id: 'ou_owner', member_id_type: 'open_id' }], has_more: false } });
    if (url.pathname.endsWith('/messages')) return response({ code: 0, data: mode === 'bad-page' ? { items: [], has_more: true } : { items: [{ message_id: 'om_wrong', create_time: '1700000000000', chat_id: 'oc_other' }], has_more: false } });
    return response({ code: 0, data: { chat_mode: 'group' } });
  }) as any }); cleanup(() => bridge.close());
  await assert.rejects(bridge.readGroupHistory('oc_chat'), /未启用/); assert.equal(calls, 0);
  config.groupMode = true; await assert.rejects(bridge.readGroupHistory('oc_chat'), /失效/);
  mode = 'owner-removed'; await assert.rejects(bridge.readGroupHistory('oc_chat'), /失效/);
  mode = 'wrong-space'; await assert.rejects(bridge.readGroupHistory('oc_chat'), /其他群/);
  mode = 'bad-page'; await assert.rejects(bridge.readGroupHistory('oc_chat'), /分页格式/);
  const before = calls;
  await assert.rejects(bridge.readGroupHistory('oc_chat', { since: 'feishu:cli_other|1700000000000|om_wrong' }), /不属于/);
  await assert.rejects(bridge.readGroupHistory('oc_chat', { ownerUserId: 'ou_other' }), /已授权/);
  assert.equal(calls, before);
});

test('飞书跨应用提及观察只读绑定原消息、群、时间和真人作者，按实体token归一化正文', async t => {
  const { config, cleanup } = setup(t); config.groupMode = true;
  const paths: string[] = [];
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any, options: any) => {
    const url = new URL(String(input)); paths.push(url.pathname);
    if (url.pathname.includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    assert.equal(options.method, 'GET'); assert.equal(url.pathname, '/open-apis/im/v1/messages/om_source');
    return response({ code: 0, data: { items: [{ message_id: 'om_source', chat_id: 'oc_chat', create_time: '1700000000123', msg_type: 'text',
      sender: { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' }, body: { content: '{"text":"@_user_1 @_user_2 question"}' },
      mentions: [{ key: '@_user_1', id: 'ou_bot_in_this_app', id_type: 'open_id', name: 'renamable' },
        { key: '@_user_2', id: 'ou_bot_in_this_app', id_type: 'open_id', name: 'renamable' }] }] } });
  }) as any }); cleanup(() => bridge.close());
  const view = await bridge.readGroupMentionView('oc_chat', '1700000000123|om_source');
  assert.equal(view.messageId, 'om_source'); assert.equal(view.spaceId, 'oc_chat'); assert.equal(view.senderId, 'ou_owner');
  assert.equal(view.payloadHash, groupMessagePayloadHash({ text: 'question', attachments: [] }));
  assert.deepEqual(view.mentions, [{ key: '@_user_1', id: 'ou_bot_in_this_app' }, { key: '@_user_2', id: 'ou_bot_in_this_app' }]);
  assert.equal(paths.length, 2);
});

test('飞书提及观察拒绝错误消息、群、时间、非真人、失效或重复token，关闭时不请求', async t => {
  const { config, cleanup } = setup(t); let mode = 'message', calls = 0;
  const bridge = new FeishuTransport(config, async () => {}, { fetch: (async (input: any) => {
    calls++; if (String(input).includes('/auth/')) return response({ code: 0, tenant_access_token: 'token' });
    const item: any = { message_id: 'om_source', chat_id: 'oc_chat', create_time: '1700000000123', msg_type: 'text',
      sender: { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' }, body: { content: '{"text":"@_user_1 q"}' },
      mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id' }] };
    if (mode === 'message') item.message_id = 'om_other';
    if (mode === 'space') item.chat_id = 'oc_other';
    if (mode === 'time') item.create_time = '1700000000999';
    if (mode === 'app') item.sender.sender_type = 'app';
    if (mode === 'id-type') item.sender.id_type = 'union_id';
    if (mode === 'deleted') item.deleted = true;
    if (mode === 'token') item.mentions.push({ ...item.mentions[0], id: 'ou_other' });
    if (mode === 'mention-type') item.mentions[0].id_type = 'union_id';
    return response({ code: 0, data: { items: [item] } });
  }) as any }); cleanup(() => bridge.close());
  await assert.rejects(bridge.readGroupMentionView('oc_chat', '1700000000123|om_source'), /无效/); assert.equal(calls, 0);
  config.groupMode = true;
  for (mode of ['message', 'space', 'time', 'app', 'id-type', 'deleted', 'token', 'mention-type']) await assert.rejects(bridge.readGroupMentionView('oc_chat', '1700000000123|om_source'), /无效|无法核对/);
});
