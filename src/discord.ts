import { randomUUID } from 'node:crypto';
import { BotConnectionError, temporaryHttpStatus, temporaryNetworkError } from './bot-connection.js';
import { receiveIncomingFiles, type IncomingFile } from './incoming-files.js';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { fetch, FormData, ProxyAgent, type Dispatcher } from 'undici';
import WebSocket from 'ws';
import type { BridgeConfig, BridgeMessage, DiscordAttachment, IncomingDM, OutgoingFile, OutgoingImage, ReplyOptions, GroupSpaceInfo, GroupMember, GroupMembersPage } from './types.js';
import { SLASH_COMMANDS, GROUP_SLASH_COMMANDS, slashText, type SlashInteraction } from './slash.js';
import { splitOverviewMessage, type WorkCounts } from './overview.js';
import { discordPresentationPages, presentationText } from './presentation.js';
import { bridgeNotice } from './notices.js';
import { BRIDGE_LIFECYCLE_COPY, type BridgeLifecycleEvent } from './lifecycle.js';
import { discordReplyHeader } from './reply.js';
import { shouldShowMessageReceipts, type ReceiptMessage } from './receipt-policy.js';
import type { DMHistoryOptions, DMHistoryPage } from './ingress.js';
import { historyOptions, historyPage, type ConversationHistoryOptions, type ConversationHistoryPage, type ConversationHistoryMessage } from './group-history.js';

import { discordForwarded } from './discord-forward.js';
import { copyForwarded, renderForwarded, type ForwardedContent } from './forwarded.js';

/** Overrides are for isolated tests; ordinary startup uses Discord's public endpoints. */
export interface DiscordTransportOptions {
  restBaseUrl?: string;
  gatewayUrl?: string;
  fetch?: typeof fetch;
  webSocketFactory?: (url: string, options: WebSocket.ClientOptions) => WebSocket;
  random?: () => number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  readyTimeoutMs?: number;
  identifyIntervalMs?: number;
  invalidSessionDelayMs?: number;
  maxImages?: number;
  presenceWindowMs?: number;
  presenceCoalesceMs?: number;
  maxTotalImageBytes?: number;
  logger?: (message: string) => void;
  /** Synchronous ordinary-DM journal hook, before receipts or queued preparation. */
  onReceive?: (message: IncomingDM) => boolean | void;
  /** Called on both READY and RESUMED; initial start waits for recovery to finish. */
  onReady?: () => Promise<void>;
}

export type BridgePresence = 'idle' | 'draining' | 'recovering' | 'failed';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{1,20}$/.test(value);
const imageTypes: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
};
const fatalGatewayCodes = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const cdnHosts = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const taskNumberEmoji = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];
const taskCountEmoji = new Set([...taskNumberEmoji, '🔟', '➕'].map(emoji => emoji.replaceAll('\ufe0f', '')));
const mib = 1024 * 1024;
const outgoingBatchBytes = 24 * mib; // Leave room below Discord's 25 MiB request limit.
interface PreparedAttachment { filename: string; blob: Blob; description?: string }

class DiscordRestError extends Error {
  constructor(public readonly status: number, public readonly code?: number) { super(`Discord REST 请求失败（HTTP ${status}）。`); }
}

class DiscordInteractionNetworkError extends Error {
  constructor(public readonly timedOut: boolean) { super('Discord 交互网络请求失败。'); }
}

export class ImagePreparationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : '图片准备失败。', { cause });
    this.name = 'ImagePreparationError';
  }
}

export function ingressFailureText(error: unknown): string {
  if (!(error instanceof ImagePreparationError)) return '这条消息处理失败，请稍后再试。';
  // 只向用户展示已知的附件错误，网络异常可能包含签名下载地址。
  const detail = /^(?:图片下载失败（HTTP \d+）。|图片实际大小超过上限。|图片大小超过上限或附件信息无效。|单条消息的图片(?:数量|总大小)超过上限。|附件不是支持的图片格式（PNG、JPEG、WebP、GIF），或图片内容已损坏。)$/.test(error.message)
    ? error.message : '图片下载或准备失败，请稍后再试。';
  return `桥已收到这条消息的附件，但图片未能交给模型：${detail}`;
}

function isImageAttachment(attachment: DiscordAttachment): boolean {
  const mediaType = attachment.content_type?.split(';')[0]?.trim().toLowerCase();
  const extension = attachment.filename.split('.').at(-1)?.toLowerCase();
  // 声明仅用于挑选候选附件；接受与扩展名以实际内容为准。
  return Boolean(mediaType?.startsWith('image/') ||
    (extension && ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(extension)));
}

function detectedImageExtension(header: Buffer): string | null {
  return Object.values(imageTypes).find(extension => validImage(header, extension)) ?? null;
}

function attachmentUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !cdnHosts.has(url.hostname) || url.username ||
      url.password || (url.port && url.port !== '443') ||
      !/^\/(?:attachments|ephemeral-attachments)\//.test(url.pathname)) {
    throw new Error('图片下载地址必须是 Discord 的 HTTPS 附件地址。');
  }
  return url;
}

function validImage(header: Buffer, extension: string): boolean {
  switch (extension) {
    case 'jpg': return header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    case 'png': return header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'gif': return ['GIF87a', 'GIF89a'].includes(header.subarray(0, 6).toString('ascii'));
    case 'webp': return header.subarray(0, 4).toString('ascii') === 'RIFF' &&
      header.subarray(8, 12).toString('ascii') === 'WEBP';
    default: return false;
  }
}

function safeOutgoingFilename(filename: unknown): filename is string {
  return typeof filename === 'string' && filename.length > 0 && filename.length <= 200
    && filename === filename.trim() && !/[\x00-\x1f\x7f/\\:*?"<>|]/.test(filename)
    && !filename.endsWith('.') && filename !== '.' && filename !== '..'
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename);
}

function prepareOutgoingAttachments(images: OutgoingImage[], files: OutgoingFile[],
  maxImageBytes: number, maxFileBytes: number): PreparedAttachment[][] {
  if (!Array.isArray(images) || !Array.isArray(files)) throw new Error('回复附件列表无效。');
  if (images.length + files.length > 10) {
    throw new Error(files.length ? '单次回复最多发送 10 个附件（图片与文件合计）。' : '单次回复最多发送 10 张图片。');
  }
  const perImageLimit = Math.min(maxImageBytes, 10 * mib);
  const perFileLimit = Math.min(maxFileBytes, outgoingBatchBytes);
  const attachments = [...images, ...files];
  let totalBytes = 0;
  // Validate the entire logical reply before copying bytes or sending any text.
  for (const [index, attachment] of attachments.entries()) {
    const isImage = index < images.length;
    if (!attachment || !safeOutgoingFilename(attachment.filename)) {
      throw new Error('回复附件的文件名无效，必须是安全的文件名。');
    }
    if (typeof attachment.contentType !== 'string' || attachment.contentType.length > 255
      || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(attachment.contentType)) {
      throw new Error('回复附件的 MIME 类型无效。');
    }
    const extension = isImage ? imageTypes[attachment.contentType] : undefined;
    if (isImage) {
      const filenameExtension = attachment.filename.split('.').at(-1)?.toLowerCase();
      if (!extension || (filenameExtension === 'jpeg' ? 'jpg' : filenameExtension) !== extension) {
        throw new Error('回复图片仅支持扩展名与类型一致的 JPG、PNG、WebP 和 GIF。');
      }
    }
    if (!(attachment.data instanceof Uint8Array) || (isImage && attachment.data.byteLength === 0)
      || attachment.data.byteLength > (isImage ? perImageLimit : perFileLimit)) {
      throw new Error(isImage ? '回复图片为空或大小超过上限。' : '回复文件为空或大小超过上限。');
    }
    totalBytes += attachment.data.byteLength;
    if (totalBytes > 100 * mib) throw new Error('单次回复的附件总大小超过 100 MiB。');
    if (isImage && !validImage(Buffer.from(attachment.data.buffer, attachment.data.byteOffset,
      Math.min(attachment.data.byteLength, 12)), extension!)) {
      throw new Error('回复图片内容不是声明的图片格式。');
    }
    if (attachment.description !== undefined && (typeof attachment.description !== 'string'
      || attachment.description.length > 1024 || attachment.description.includes('\0'))) {
      throw new Error('回复附件说明无效或超过 1024 字。');
    }
  }
  const batches: PreparedAttachment[][] = [];
  let batch: PreparedAttachment[] = [];
  let batchBytes = 0;
  for (const attachment of attachments) {
    if (batch.length && batchBytes + attachment.data.byteLength > outgoingBatchBytes) {
      batches.push(batch); batch = []; batchBytes = 0;
    }
    // A Blob snapshots the supplied view so queued sends and retries are immutable.
    batch.push({ filename: attachment.filename,
      blob: new Blob([new Uint8Array(attachment.data)], { type: attachment.contentType }),
      ...(attachment.description === undefined ? {} : { description: attachment.description }) });
    batchBytes += attachment.data.byteLength;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function chunks(text: string, limit = 2000): string[] {
  const result: string[] = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + limit, text.length);
    // Discord's limit counts UTF-16 units; avoid splitting a surrogate pair.
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    result.push(text.slice(offset, end));
    offset = end;
  }
  return result;
}

function waitForSend(job: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return job;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    void job.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(error); });
  });
}

export class DiscordTransport {
  public botUser: { id: string; username: string } | null = null;
  private readonly httpFetch: typeof fetch;
  private readonly restBase: string;
  private readonly allowedUsers: Set<string>;
  private readonly shutdown = new AbortController();
  private readonly restDispatcher: Dispatcher | undefined;
  private readonly cdnDispatcher: Dispatcher | undefined;
  private readonly gatewayAgent: HttpsProxyAgent<string> | undefined;
  private readonly sendQueues = new Map<string, Promise<void>>();
  private readonly channelWaitUntil = new Map<string, number>();
  private readonly seenMessages = new Set<string>();
  private readonly knownDMChannels = new Set<string>();
  private readonly pendingReceipts = new Map<string, Promise<void>>();
  private readonly taskReactionQueues = new Map<string, Promise<void>>();
  private readonly taskReactions = new Map<string, Set<string>>();
  private readonly seenInteractions = new Set<string>();
  private readonly deliveryQueues = new Map<string, Promise<void>>();
  private applicationId: string | undefined;
  private globalWaitUntil = 0;
  private ws: WebSocket | undefined;
  private gatewayUrl: string | undefined;
  private resumeUrl: string | undefined;
  private sessionId: string | undefined;
  private sequence: number | null = null;
  private heartbeat: NodeJS.Timeout | undefined;
  private protocolTimer: NodeJS.Timeout | undefined;
  private identifyTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private readyTimer: NodeJS.Timeout | undefined;
  private presenceTimer: NodeJS.Timeout | undefined;
  private desiredPresence: BridgePresence = 'recovering';
  private lastPresence: string | undefined;
  private workCounts: WorkCounts = { running: 0, queued: 0 };
  private restartNotice = true;
  private workPresenceTimer: NodeJS.Timeout | undefined;
  private gatewayReady = false;
  private readonly presenceTimes: number[] = [];
  private heartbeatAcknowledged = true;
  private reconnectAttempt = 0;
  private nextReconnectDelay: number | undefined;
  private lastIdentifyAt = 0;
  private connecting = false;
  private closed = false;
  private startPromise: Promise<void> | undefined;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((error: Error) => void) | undefined;

  constructor(
    private readonly config: BridgeConfig,
    private readonly onMessage: (message: IncomingDM) => Promise<void>,
    private readonly options: DiscordTransportOptions = {},
  ) {
    this.httpFetch = options.fetch ?? fetch;
    this.restBase = (options.restBaseUrl ?? 'https://discord.com/api/v10').replace(/\/$/, '');
    this.gatewayUrl = options.gatewayUrl;
    this.allowedUsers = new Set(config.allowedUserIds);
    if (!Number.isSafeInteger(config.maxImageBytes) || config.maxImageBytes <= 0) {
      throw new Error('maxImageBytes 必须是正整数。');
    }
    if (config.maxFileBytes !== undefined && (!Number.isSafeInteger(config.maxFileBytes) || config.maxFileBytes <= 0)) {
      throw new Error('maxFileBytes 必须是正整数。');
    }
    // REST, Gateway and CDN each explicitly use the configured proxy.
    if (config.proxyUrl) {
      this.restDispatcher = new ProxyAgent(config.proxyUrl);
      this.cdnDispatcher = new ProxyAgent(config.proxyUrl);
      this.gatewayAgent = new HttpsProxyAgent(config.proxyUrl);
    }
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Discord transport 已关闭。'));
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.readyTimer = setTimeout(() => this.fail(new BotConnectionError('等待 Discord READY 超时。')),
      this.options.readyTimeoutMs ?? 120_000);
    void this.connect();
    return this.startPromise;
  }

  isIdle(): boolean { return this.sendQueues.size === 0; }

  async onBridgeLifecycle(event: BridgeLifecycleEvent): Promise<void> {
    this.setPresence(event.phase === 'ready' ? 'idle' : event.phase);
  }

  /** Discord 生命周期通过在线状态呈现，不发私聊广播。 */
  setPresence(phase: BridgePresence): void {
    this.desiredPresence = phase;
    clearTimeout(this.workPresenceTimer); this.workPresenceTimer = undefined;
    this.flushPresence();
  }

  /** 全桥数量只发布汇总，永不包含用户、电脑或任务名称。 */
  setWorkCounts(counts: WorkCounts): void {
    if (this.closed || !Number.isSafeInteger(counts.running) || counts.running < 0
      || !Number.isSafeInteger(counts.queued) || counts.queued < 0) return;
    if (counts.running === this.workCounts.running && counts.queued === this.workCounts.queued) return;
    this.workCounts = { running: counts.running, queued: counts.queued };
    if (this.desiredPresence !== 'idle' || this.workPresenceTimer) return;
    this.workPresenceTimer = setTimeout(() => {
      this.workPresenceTimer = undefined; this.flushPresence();
    }, this.options.presenceCoalesceMs ?? 250);
  }

  private flushPresence(): void {
    if (this.config.features?.presence === false) return;
    const state = this.desiredPresence === 'idle'
      ? [this.restartNotice ? BRIDGE_LIFECYCLE_COPY.restart : '', this.workCounts.running ? `运行助手${this.workCounts.running}` : '',
        this.workCounts.queued ? `等待${this.workCounts.queued}轮` : ''].filter(Boolean).join(' · ') || '空闲'
      : BRIDGE_LIFECYCLE_COPY[this.desiredPresence];
    const payload = { since: null, activities: [{ name: 'Bridge', type: 4, state }],
      status: this.desiredPresence === 'idle' ? 'online' : this.desiredPresence === 'failed' ? 'dnd' : 'idle', afk: false };
    const signature = JSON.stringify(payload);
    if (this.closed || !this.gatewayReady || !this.ws || this.ws.readyState !== WebSocket.OPEN
      || this.lastPresence === signature) return;
    const now = Date.now(); const window = this.options.presenceWindowMs ?? 20_000;
    while (this.presenceTimes.length && this.presenceTimes[0]! <= now - window) this.presenceTimes.shift();
    if (this.presenceTimes.length >= 5) {
      if (!this.presenceTimer) this.presenceTimer = setTimeout(() => {
        this.presenceTimer = undefined; this.flushPresence();
      }, Math.max(1, this.presenceTimes[0]! + window - now));
      return;
    }
    clearTimeout(this.presenceTimer); this.presenceTimer = undefined;
    this.sendPacket(this.ws, 3, payload);
    this.presenceTimes.push(now); this.lastPresence = signature;
  }

  async sendText(channelId: string, text: string, options?: ReplyOptions): Promise<void> {
    if (!snowflake(channelId)) throw new Error('无效的 Discord channelId。');
    if (this.closed) throw new Error('Discord transport 已关闭。');
    const signal = options?.signal;
    signal?.throwIfAborted();
    const attachmentBatches = prepareOutgoingAttachments(options?.images ?? [], options?.files ?? [],
      this.config.maxImageBytes, this.config.maxFileBytes ?? 20 * mib);
    const caption = options?.files?.length ? '附件' : '图片';
    if (!text.length && !attachmentBatches.length) return;
    const rawPrefix = options?.repeatHeader ? `${options.repeatHeader}\n\n` : '';
    const prefix = options?.repeatHeader ? `${discordReplyHeader(options.repeatHeader)}\n\n` : '';
    if (prefix && (prefix.length >= 1998 || (text.length > 0 && !text.startsWith(rawPrefix)))) throw new Error('回复头过长或与正文不一致。');
    const parts = options?.presentation ? discordPresentationPages(options.presentation)
      : prefix ? chunks(text.slice(rawPrefix.length), 2000 - prefix.length).map(part => `${prefix}${part}`)
      : splitOverviewMessage(text) ?? chunks(text);
    const previous = this.sendQueues.get(channelId) ?? Promise.resolve();
    const job = previous.catch(() => undefined).then(async () => {
      signal?.throwIfAborted();
      for (let index = 0; index < Math.max(parts.length, attachmentBatches.length); index++) {
        signal?.throwIfAborted();
        const attachments = attachmentBatches[index];
        const content = parts[index] ?? `${prefix}${chunks(`${caption} ${index + 1}/${attachmentBatches.length}`, 2000 - prefix.length)[0]}`;
        // A nonce prevents duplicate delivery if a server retries a message internally.
        await this.rest(`/channels/${channelId}/messages`, 'POST', {
          content, allowed_mentions: { parse: [] },
          nonce: randomUUID().replaceAll('-', '').slice(0, 24), enforce_nonce: true,
          ...(attachments ? { attachments: attachments.map((attachment, id) => ({ id, filename: attachment.filename,
            ...(attachment.description === undefined ? {} : { description: attachment.description }) })) } : {}),
        }, channelId, attachments, signal);
      }
    });
    this.sendQueues.set(channelId, job);
    // An aborted caller returns immediately, but its slot still waits for the prior
    // job so later replies cannot overtake an upload already running on this channel.
    void job.finally(() => {
      if (this.sendQueues.get(channelId) === job) this.sendQueues.delete(channelId);
    }).catch(() => undefined);
    await waitForSend(job, signal);
  }

  /** Read-only recovery endpoint. Raw page bounds retain bot-message positions. */
  async readDMHistory(channelId: string, options: DMHistoryOptions = {}): Promise<DMHistoryPage> {
    if (!snowflake(channelId) || (options.after !== undefined && !snowflake(options.after)) ||
        (options.before !== undefined && !snowflake(options.before)) || (options.after && options.before)) {
      throw new Error('Discord 私聊历史游标无效。');
    }
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Discord 历史页面大小无效。');
    if (!this.knownDMChannels.has(channelId)) {
      const channel = await this.rest(`/channels/${channelId}`, 'GET');
      if (!record(channel) || channel.type !== 1 || !Array.isArray(channel.recipients) ||
          !channel.recipients.some(user => record(user) && user.bot !== true &&
            snowflake(user.id) && this.allowedUsers.has(user.id))) {
        throw new Error('只允许补取已授权用户的普通私聊。');
      }
      this.knownDMChannels.add(channelId);
    }
    const query = new URLSearchParams({ limit: String(limit),
      ...(options.after ? { after: options.after } : {}),
      ...(options.before ? { before: options.before } : {}) });
    const result = await this.rest(`/channels/${channelId}/messages?${query}`, 'GET');
    if (!Array.isArray(result) || result.length > limit) throw new Error('Discord 私聊历史返回格式无效。');
    const ids = result.flatMap(item => record(item) && snowflake(item.id) ? [item.id] : [])
      .sort((left, right) => BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0);
    if (ids.length !== result.length) throw new Error('Discord 私聊历史消息标识无效。');
    const messages = result.flatMap(item => {
      if (!record(item) || item.channel_id !== channelId) return [];
      const message = this.parseIncoming(item);
      return message ? [message] : [];
    });
    return { messages, oldestId: ids[0] ?? null, newestId: ids.at(-1) ?? null, hasMore: result.length === limit };
  }

  async readGroupHistory(spaceId: string, options: DMHistoryOptions & { ownerUserId?: string; includeObservers?: boolean } = {}): Promise<DMHistoryPage> {
    if (this.config.groupMode !== true || !snowflake(spaceId) || (options.after !== undefined && !snowflake(options.after))
      || (options.before !== undefined && !snowflake(options.before)) || (options.after && options.before)) throw new Error('Discord 群历史未启用或游标无效。');
    const owner = options.ownerUserId ?? (this.allowedUsers.size === 1 ? [...this.allowedUsers][0] : undefined);
    if (!owner || !this.allowedUsers.has(owner)) throw new Error('Discord 群历史需要明确的已授权负责人账号。');
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Discord 群历史页面大小无效。');
    const info = await this.getGroupInfo(spaceId);
    if (info.botIsMember !== true || !await this.getGroupMember(spaceId, owner)) throw new Error('Discord 群历史访问权已失效。');
    const query = new URLSearchParams({ limit: String(limit), ...(options.after ? { after: options.after } : {}), ...(options.before ? { before: options.before } : {}) });
    const result = await this.rest(`/channels/${spaceId}/messages?${query}`, 'GET');
    if (!Array.isArray(result) || result.length > limit || result.some(item => !record(item) || !snowflake(item.id) || item.channel_id !== spaceId
      || (item.guild_id != null && item.guild_id !== info.guildId))) throw new Error('Discord 群历史返回格式或群身份无效。');
    const ids = result.map(item => String(item.id)).sort((left, right) => BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0);
    const messages = new Map<string, IncomingDM>();
    for (const item of result) {
      if (!record(item.author) || (!options.includeObservers && item.author.id !== owner)) continue;
      const message = this.parseIncoming({ ...item, guild_id: info.guildId });
      if (message && !messages.has(message.id)) messages.set(message.id, message);
    }
    return { messages: [...messages.values()], oldestId: ids[0] ?? null, newestId: ids.at(-1) ?? null, hasMore: result.length === limit };
  }

  async readConversationHistory(spaceId: string, options: ConversationHistoryOptions = {}): Promise<ConversationHistoryPage> {
    if (this.config.groupMode !== true || !snowflake(spaceId)) throw new Error('Discord 群历史未启用或群标识无效。');
    const { limit, start, end } = historyOptions(options);
    const owner = options.ownerUserId ?? (this.allowedUsers.size === 1 ? [...this.allowedUsers][0] : undefined);
    if (!owner || !this.allowedUsers.has(owner)) throw new Error('Discord 群历史需要明确的已授权负责人账号。');
    if (options.pageToken && !snowflake(options.pageToken)) throw new Error('Discord 群历史内部游标无效。');
    const info = await this.getGroupInfo(spaceId);
    if (info.botIsMember !== true || !await this.getGroupMember(spaceId, owner)) throw new Error('Discord 群历史访问权已失效。');
    const endSnowflake = end === undefined ? undefined : String(BigInt(Math.max(0, end - 1420070400000)) << 22n);
    const before = options.pageToken ?? endSnowflake;
    const query = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
    const result = await this.rest(`/channels/${spaceId}/messages?${query}`, 'GET');
    if (!Array.isArray(result) || result.length > limit || result.some(item => !record(item) || !snowflake(item.id) || item.channel_id !== spaceId || (item.guild_id != null && item.guild_id !== info.guildId))) throw new Error('Discord 群历史返回格式或群身份无效。');
    const messages = new Map<string, ConversationHistoryMessage>();
    let oldest: string | undefined, reachedStart = false;
    for (const item of result) {
      if (!oldest || BigInt(item.id) < BigInt(oldest)) oldest = item.id;
      const timestamp = Date.parse(item.timestamp);
      if (!Number.isFinite(timestamp)) throw new Error('Discord 群历史消息时间无效。');
      if (start !== undefined && timestamp < start) { reachedStart = true; continue; }
      if (end !== undefined && timestamp >= end) continue;
      const author = record(item.author) ? item.author : {};
      const mentions = Array.isArray(item.mentions) ? item.mentions.flatMap((m: unknown) => record(m) && snowflake(m.id) ? [{ id: m.id, ...(typeof m.username === 'string' ? { name: m.username } : {}) }] : []) : [];
      const attachments = Array.isArray(item.attachments) ? item.attachments.flatMap((a: unknown) => record(a) && typeof a.id === 'string' ? [{ id: a.id, ...(typeof a.filename === 'string' ? { name: a.filename } : {}), ...(typeof a.content_type === 'string' ? { contentType: a.content_type } : {}), ...(typeof a.size === 'number' && Number.isSafeInteger(a.size) && a.size >= 0 ? { size: a.size } : {}) }] : []) : [];
      const forwarded = discordForwarded(item);
      if (forwarded) for (const child of forwarded.messages) for (const file of child.attachments) attachments.push({ id: file.id, name: file.filename, ...(file.content_type ? { contentType: file.content_type } : {}), size: file.size });
      const message: ConversationHistoryMessage = { id: item.id, author: { id: snowflake(author.id) ? author.id : 'unknown', type: item.webhook_id != null || author.bot === true ? 'bot' : author.system === true ? 'system' : snowflake(author.id) ? 'user' : 'unknown', ...(typeof author.username === 'string' ? { name: author.username } : {}) }, time: new Date(timestamp).toISOString(), text: [typeof item.content === 'string' ? item.content : '', forwarded ? renderForwarded(forwarded) : ''].filter(Boolean).join('\n\n'), mentions, attachments,
        ...(forwarded && forwarded.status !== 'complete' ? { truncated: true as const } : {}),
        ...(record(item.message_reference) && item.message_reference.type !== 1 && snowflake(item.message_reference.message_id) ? { replyToMessageId: item.message_reference.message_id } : {}) };
      messages.set(message.id, message);
    }
    const hasMore = result.length === limit && !reachedStart;
    return historyPage(spaceId, options, [...messages.values()], hasMore, hasMore ? oldest : undefined, ['Discord 按消息 ID 向前翻页，时间范围在本地精确筛选；满页仅表示可能还有更早记录。', '缺 MESSAGE_CONTENT intent 时正文/附件可能为空；不将空内容当作完整群历史。']);
  }
  private async groupAccess(spaceId: string, userId: string): Promise<{ channel: RecordValue; allowed: boolean; isBot?: boolean }> {
    if (!snowflake(spaceId) || !snowflake(userId)) throw new Error('Discord 群或账号标识无效。');
    const channel = await this.rest(`/channels/${spaceId}`, 'GET');
    if (!record(channel) || channel.id !== spaceId || !snowflake(channel.guild_id) || ![0, 5, 10, 11, 12].includes(Number(channel.type))) throw new Error('Discord Space 必须是文本频道或已有话题。');
    const guildId = channel.guild_id, thread = [10, 11, 12].includes(Number(channel.type));
    const [guild, roles, member, parent] = await Promise.all([
      this.rest(`/guilds/${guildId}`, 'GET'), this.rest(`/guilds/${guildId}/roles`, 'GET'),
      this.rest(`/guilds/${guildId}/members/${userId}`, 'GET'),
      thread && snowflake(channel.parent_id) ? this.rest(`/channels/${channel.parent_id}`, 'GET') : Promise.resolve(channel),
    ]);
    if (!record(guild) || !Array.isArray(roles) || !record(member) || !record(member.user) || member.user.id !== userId || !Array.isArray(member.roles)
      || !record(parent) || parent.guild_id !== guildId || !Array.isArray(parent.permission_overwrites)) throw new Error('Discord 频道权限事实不完整。');
    const bits = (value: unknown): bigint => { if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Discord 权限位无效。'); return BigInt(value); };
    const everyone = roles.find(role => record(role) && role.id === guildId);
    if (!record(everyone)) throw new Error('Discord 缺少默认角色权限。');
    let permission = bits(everyone.permissions);
    const memberRoles = new Set(member.roles);
    for (const role of roles) if (record(role) && memberRoles.has(role.id)) permission |= bits(role.permissions);
    const administrator = guild.owner_id === userId || (permission & 8n) !== 0n;
    if (administrator) permission = (1n << 63n) - 1n;
    else {
      const overwrites = parent.permission_overwrites;
      for (const overwrite of overwrites) if (record(overwrite) && overwrite.type === 0 && overwrite.id === guildId) permission = (permission & ~bits(overwrite.deny)) | bits(overwrite.allow);
      let deny = 0n, allow = 0n;
      for (const overwrite of overwrites) if (record(overwrite) && overwrite.type === 0 && memberRoles.has(overwrite.id)) { deny |= bits(overwrite.deny); allow |= bits(overwrite.allow); }
      permission = (permission & ~deny) | allow;
      for (const overwrite of overwrites) if (record(overwrite) && overwrite.type === 1 && overwrite.id === userId) permission = (permission & ~bits(overwrite.deny)) | bits(overwrite.allow);
    }
    const required = 1024n | 65536n | (thread ? 1n << 38n : 2048n);
    let allowed = (permission & required) === required;
    if (member.communication_disabled_until && Date.parse(String(member.communication_disabled_until)) > Date.now()) allowed = false;
    if (thread && record(channel.thread_metadata) && (channel.thread_metadata.archived === true || channel.thread_metadata.locked === true)) allowed = false;
    if (allowed && channel.type === 12 && !administrator && (permission & (1n << 34n)) === 0n) {
      const threadMember = await this.rest(`/channels/${spaceId}/thread-members/${userId}`, 'GET');
      allowed = record(threadMember) && threadMember.user_id === userId;
    }
    return { channel, allowed, ...(typeof member.user.bot === 'boolean' ? { isBot: member.user.bot } : {}) };
  }

  async getGroupInfo(spaceId: string): Promise<GroupSpaceInfo> {
    if (!this.botUser) await this.verifyIdentity();
    const { channel, allowed } = await this.groupAccess(spaceId, this.botUser!.id);
    return { spaceId, guildId: String(channel.guild_id), botIsMember: allowed,
      ...(typeof channel.name === 'string' ? { name: channel.name } : {}) };
  }
  async getGroupMember(spaceId: string, userId: string): Promise<GroupMember | null> {
    const access = await this.groupAccess(spaceId, userId);
    return access.allowed ? { id: userId, idType: 'discord', ...(access.isBot == null ? {} : { isBot: access.isBot }) } : null;
  }
  async listGroupMembers(_spaceId: string, _options: { pageToken?: string; limit?: number } = {}): Promise<GroupMembersPage> {
    return { members: [], hasMore: false, verification: 'unknown', scope: 'channel', reason: '服务器成员列表不能证明频道或话题的完整可见成员；请逐账号核实频道权限。' };
  }

  async syncSlashCommands(): Promise<void> {
    if (this.closed) throw new Error('Discord transport 已关闭。');
    if (!this.applicationId) {
      const application = await this.rest('/applications/@me', 'GET');
      if (!record(application) || !snowflake(application.id)) throw new Error('Discord 没有返回有效应用标识。');
      this.applicationId = application.id;
    }
    await this.rest(`/applications/${this.applicationId}/commands`, 'PUT', SLASH_COMMANDS);
  }

  /** Guild-specific menus avoid global duplicate names with different DM/group arguments. */
  async syncGroupSlashCommands(guildId: string): Promise<void> {
    if (this.config.groupMode !== true || !snowflake(guildId)) throw new Error('Discord 群命令未启用或服务器标识无效。');
    if (!this.applicationId) await this.verifyIdentity();
    await this.rest(`/applications/${this.applicationId}/guilds/${guildId}/commands`, 'PUT', GROUP_SLASH_COMMANDS);
  }

  async verifyIdentity(): Promise<string> {
    const readIdentity = (path: string) => this.rest(path, 'GET').catch((error: unknown) => {
      if (error instanceof DiscordRestError ? temporaryHttpStatus(error.status) : temporaryNetworkError(error)) {
        throw new BotConnectionError('Discord 身份验证暂时不可用。', { cause: error });
      }
      throw error;
    });
    const application = await readIdentity('/applications/@me');
    if (!record(application) || !snowflake(application.id)) throw new Error('Discord 没有返回有效应用标识。');
    this.applicationId = application.id;
    const user = await readIdentity('/users/@me');
    if (!record(user) || !snowflake(user.id) || user.bot !== true || typeof user.username !== 'string') throw new Error('Discord 没有返回有效机器人账号身份。');
    this.botUser = { id: user.id, username: user.username };
    return application.id;
  }

  async sendInteractionText(interaction: SlashInteraction, text: string, options?: ReplyOptions): Promise<void> {
    if (!snowflake(interaction.id) || !snowflake(interaction.applicationId) || !interaction.token || interaction.token.length > 4096) {
      throw new Error('无效的 Discord 交互回复信息。');
    }
    const parts = options?.presentation ? discordPresentationPages(options.presentation) : splitOverviewMessage(text) ?? chunks(text || '命令已完成。');
    const endpoint = `/webhooks/${interaction.applicationId}/${encodeURIComponent(interaction.token)}`;
    for (let index = 0; index < parts.length; index++) {
      await this.interactionRest(index === 0 ? `${endpoint}/messages/@original` : endpoint,
        index === 0 ? 'PATCH' : 'POST', { content: parts[index], allowed_mentions: { parse: [] } });
    }
  }

  async readForwardedContent(message: IncomingDM): Promise<ForwardedContent | undefined> { return copyForwarded(message.forwarded); }

  async downloadFiles(message: IncomingDM, imagePaths: string[] = []): Promise<IncomingFile[]> {
    return receiveIncomingFiles(this.config, message, imagePaths, async item => {
      let url = attachmentUrl(item.url);
      for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await this.httpFetch(url, { dispatcher: this.cdnDispatcher, redirect: 'manual',
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]) });
        if (![301, 302, 303, 307, 308].includes(response.status)) return response;
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || redirects === 3) throw new Error('附件接收失败：下载重定向无效。');
        url = attachmentUrl(new URL(location, url).toString());
      }
      throw new Error('附件接收失败：下载重定向无效。');
    });
  }
  async downloadImages(message: IncomingDM): Promise<string[]> {
    try { return await this.prepareImages(message); }
    catch (error) { throw new ImagePreparationError(error); }
  }

  private async prepareImages(message: IncomingDM): Promise<string[]> {
    if (this.closed) throw new Error('Discord transport 已关闭。');
    const images = message.attachments.filter(isImageAttachment)
      .map(attachment => ({ attachment, url: attachmentUrl(attachment.url) }));
    const maxTotal = this.options.maxTotalImageBytes ?? Math.min(this.config.maxImageBytes * 10, 100 * 1024 * 1024);
    if (images.length > (this.options.maxImages ?? 10)) throw new Error('单条消息的图片数量超过上限。');
    let declaredBytes = 0;
    for (const { attachment } of images) {
      if (!Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > this.config.maxImageBytes) {
        throw new Error('图片大小超过上限或附件信息无效。');
      }
      declaredBytes += attachment.size;
    }
    if (declaredBytes > maxTotal) throw new Error('单条消息的图片总大小超过上限。');
    const downloaded: string[] = [];
    let actualTotal = 0;
    try {
      if (images.length) await mkdir(this.config.attachmentsDir, { recursive: true });
      for (const image of images) {
        const result = await this.downloadImage(image.url, maxTotal - actualTotal);
        actualTotal += result.bytes;
        downloaded.push(result.path);
      }
      return downloaded;
    } catch (error) {
      await Promise.all(downloaded.map(path => unlink(path).catch(() => undefined)));
      throw error;
    }
  }

  /** Final replies are already delivered; reaction updates are best effort and independent. */
  async markReplyDelivered(messages: ReadonlyArray<ReceiptMessage>): Promise<void> {
    const unique = new Map(messages.filter(message => shouldShowMessageReceipts(this.config, message))
      .map(message => [`${message.channelId}:${message.id}`, message]));
    await Promise.all([...unique].map(async ([key, message]) => {
      if (this.closed || !snowflake(message.channelId) || !snowflake(message.id) || this.seenInteractions.has(message.id)) return;
      try {
        // A fast reply must not race a slow initial PUT and leave the hourglass behind.
        await this.pendingReceipts.get(key);
        if (this.closed) return;
        const endpoint = `/channels/${message.channelId}/messages/${message.id}/reactions`;
        // Keep the pending marker if adding the completion marker fails.
        await this.rest(`${endpoint}/${encodeURIComponent('✅')}/@me`, 'PUT',
          undefined, undefined, undefined, AbortSignal.timeout(5000));
        await this.rest(`${endpoint}/${encodeURIComponent('⏳')}/@me`, 'DELETE',
          undefined, undefined, undefined, AbortSignal.timeout(5000));
      } catch { if (!this.closed) this.log('完成表情更新失败，已发送的回复不受影响。'); }
    }));
  }

  /** Counts belong to registered background tasks, independently of reply delivery. */
  async setTaskCount(message: Pick<BridgeMessage, 'id' | 'channelId'>, count: number): Promise<void> {
    if (this.closed || !snowflake(message.channelId) || !snowflake(message.id)
      || this.seenInteractions.has(message.id) || !Number.isSafeInteger(count) || count < 0) return;
    const key = `${message.channelId}:${message.id}`;
    const previous = this.taskReactionQueues.get(key) ?? Promise.resolve();
    const update = previous.catch(() => undefined).then(async () => {
      try {
        // Keep task markers behind the initial receipt; final ✅ does not clear them.
        await this.pendingReceipts.get(key);
        if (this.closed) return;
        const endpoint = `/channels/${message.channelId}/messages/${message.id}/reactions`;
        let current = this.taskReactions.get(key);
        if (!current) {
          // Reconcile our own persisted reactions after restart, without touching users'.
          const data = await this.rest(`/channels/${message.channelId}/messages/${message.id}`, 'GET',
            undefined, undefined, undefined, AbortSignal.timeout(5000));
          current = new Set<string>();
          if (record(data) && Array.isArray(data.reactions)) {
            for (const reaction of data.reactions) {
              if (record(reaction) && reaction.me === true && record(reaction.emoji)
                && typeof reaction.emoji.name === 'string'
                && taskCountEmoji.has(reaction.emoji.name.replaceAll('\ufe0f', ''))) {
                current.add(reaction.emoji.name);
              }
            }
          }
          this.taskReactions.set(key, current);
        }
        const wanted = count === 0 ? [] : count < 10 ? [taskNumberEmoji[count - 1]!]
          : count === 10 ? ['🔟'] : ['🔟', '➕'];
        const desired = new Set(wanted.map(emoji => emoji.replaceAll('\ufe0f', '')));
        for (const emoji of wanted) {
          if ([...current].some(existing => existing.replaceAll('\ufe0f', '') === emoji.replaceAll('\ufe0f', ''))) continue;
          await this.rest(`${endpoint}/${encodeURIComponent(emoji)}/@me`, 'PUT',
            undefined, undefined, undefined, AbortSignal.timeout(5000));
          current.add(emoji);
        }
        for (const emoji of current) {
          if (desired.has(emoji.replaceAll('\ufe0f', ''))) continue;
          await this.rest(`${endpoint}/${encodeURIComponent(emoji)}/@me`, 'DELETE',
            undefined, undefined, undefined, AbortSignal.timeout(5000));
          current.delete(emoji);
        }
        // Bound completed-message state while keeping active task markers reconcilable.
        if (current.size === 0 && this.taskReactions.size > 5000) this.taskReactions.delete(key);
      } catch { if (!this.closed) this.log('任务数量表情更新失败，对话和任务继续处理。'); }
    });
    this.taskReactionQueues.set(key, update);
    await update;
    if (this.taskReactionQueues.get(key) === update) this.taskReactionQueues.delete(key);
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.abort();
    this.pendingReceipts.clear();
    this.taskReactionQueues.clear();
    this.taskReactions.clear();
    this.clearConnectionTimers();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.readyTimer);
    clearTimeout(this.presenceTimer); this.presenceTimer = undefined;
    clearTimeout(this.workPresenceTimer); this.workPresenceTimer = undefined;
    this.rejectReady?.(new Error('Discord transport 已关闭。'));
    this.rejectReady = undefined;
    this.resolveReady = undefined;
    this.ws?.terminate();
    this.ws = undefined;
    this.gatewayAgent?.destroy();
    await Promise.allSettled([
      this.restDispatcher?.destroy(), this.cdnDispatcher?.destroy(),
    ]);
  }

  private log(message: string): void {
    (this.options.logger ?? console.log)(`[Discord] ${message}`);
  }

  private fail(error: Error): void {
    this.log(error.message);
    this.rejectReady?.(error);
    this.rejectReady = undefined;
    void this.close();
  }

  private async connect(): Promise<void> {
    if (this.closed || this.connecting) return;
    this.connecting = true;
    try {
      if (!this.gatewayUrl) {
        const data = await this.rest('/gateway/bot', 'GET');
        if (!record(data) || typeof data.url !== 'string') throw new Error('无效的 Gateway 地址。');
        const url = new URL(data.url);
        if (url.protocol !== 'wss:' || !url.hostname.endsWith('.discord.gg')) throw new Error('无效的 Gateway 地址。');
        this.gatewayUrl = data.url;
      }
      if (this.closed) return;
      const url = new URL(this.sessionId && this.resumeUrl ? this.resumeUrl : this.gatewayUrl);
      url.searchParams.set('v', '10');
      url.searchParams.set('encoding', 'json');
      const socket = (this.options.webSocketFactory ?? ((address, settings) => new WebSocket(address, settings)))(
        url.toString(), { agent: this.gatewayAgent, handshakeTimeout: 30_000, maxPayload: 2 * 1024 * 1024 },
      );
      this.ws = socket;
      socket.on('message', raw => {
        if (this.ws !== socket || this.closed) return;
        try { this.packet(socket, JSON.parse(raw.toString()) as unknown); }
        catch { this.log('Gateway 消息格式异常，重新连接。'); this.reconnect(socket); }
      });
      socket.on('error', () => {
        if (this.ws === socket && !this.closed) this.log('Gateway 连接出错，等待重新连接。');
      });
      socket.on('close', code => {
        if (this.ws !== socket) return;
        this.ws = undefined;
        this.clearConnectionTimers();
        if (this.closed) return;
        if (fatalGatewayCodes.has(code)) {
          this.fail(new Error(`Discord Gateway 拒绝连接（${code}），请检查 Bot 凭据和配置。`));
          return;
        }
        if ([1000, 1001, 4007, 4009].includes(code)) this.clearSession();
        this.scheduleReconnect();
      });
      this.protocolTimer = setTimeout(() => this.reconnect(socket), 30_000);
    } catch (error) {
      if (error instanceof DiscordRestError && [401, 403].includes(error.status)) {
        this.fail(new Error(`Discord 身份验证失败（HTTP ${error.status}），请检查 Bot 凭据。`));
      } else if (!this.closed) { this.log('Discord 连接失败，将自动重试。'); this.scheduleReconnect(); }
    } finally { this.connecting = false; }
  }

  private clearSession(): void {
    this.sessionId = undefined;
    this.resumeUrl = undefined;
    this.sequence = null;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const base = this.options.reconnectBaseMs ?? 1000;
    const cap = this.options.reconnectMaxMs ?? 30_000;
    const random = (this.options.random ?? Math.random)();
    const wait = this.nextReconnectDelay ?? Math.min(cap, base * 2 ** Math.min(this.reconnectAttempt++, 10)) * (0.8 + random * 0.4);
    this.nextReconnectDelay = undefined;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, wait);
  }

  private reconnect(socket: WebSocket, wait?: number): void {
    if (this.ws !== socket || this.closed) return;
    this.nextReconnectDelay = wait;
    this.clearConnectionTimers();
    socket.terminate(); // Keep the resumable session; codes 1000/1001 would invalidate it.
  }

  private clearConnectionTimers(): void {
    clearTimeout(this.heartbeat);
    clearTimeout(this.protocolTimer);
    clearTimeout(this.identifyTimer);
    this.heartbeat = undefined;
    this.protocolTimer = undefined;
    this.identifyTimer = undefined;
    this.gatewayReady = false; this.lastPresence = undefined;
    clearTimeout(this.presenceTimer); this.presenceTimer = undefined;
    clearTimeout(this.workPresenceTimer); this.workPresenceTimer = undefined;
  }

  private sendPacket(socket: WebSocket, op: number, data: unknown): void {
    if (this.ws === socket && !this.closed && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ op, d: data }));
    }
  }

  private packet(socket: WebSocket, value: unknown): void {
    if (!record(value) || typeof value.op !== 'number') return;
    if (value.op === 11) { this.heartbeatAcknowledged = true; return; }
    if (value.op === 1) {
      this.heartbeatAcknowledged = false;
      this.sendPacket(socket, 1, this.sequence);
      return;
    }
    if (value.op === 7) { this.reconnect(socket); return; }
    if (value.op === 9) {
      if (value.d !== true) this.clearSession();
      this.reconnect(socket, this.options.invalidSessionDelayMs ?? 1000 + (this.options.random ?? Math.random)() * 4000);
      return;
    }
    if (value.op === 10) {
      if (!record(value.d) || typeof value.d.heartbeat_interval !== 'number' ||
          !Number.isFinite(value.d.heartbeat_interval) || value.d.heartbeat_interval <= 0) {
        this.reconnect(socket); return;
      }
      this.clearConnectionTimers();
      this.heartbeatAcknowledged = true;
      const interval = value.d.heartbeat_interval;
      const beat = () => {
        if (this.ws !== socket || this.closed) return;
        if (!this.heartbeatAcknowledged) { this.reconnect(socket); return; }
        this.heartbeatAcknowledged = false;
        this.sendPacket(socket, 1, this.sequence);
        this.heartbeat = setTimeout(beat, interval);
      };
      this.heartbeat = setTimeout(beat, interval * (this.options.random ?? Math.random)());
      const identify = () => {
        if (this.sessionId && this.sequence !== null) {
          this.sendPacket(socket, 6, { token: this.config.token, session_id: this.sessionId, seq: this.sequence });
        } else {
          this.lastIdentifyAt = Date.now();
          this.sendPacket(socket, 2, {
            token: this.config.token, intents: this.config.groupMode === true ? 4096 | 1 | 512 | 32768 : 4096,
            properties: { os: process.platform, browser: 'discord-agent-bridge', device: 'discord-agent-bridge' },
          });
        }
      };
      const identifyWait = this.sessionId ? 0 : Math.max(0, this.lastIdentifyAt + (this.options.identifyIntervalMs ?? 5000) - Date.now());
      this.identifyTimer = setTimeout(identify, identifyWait);
      this.protocolTimer = setTimeout(() => this.reconnect(socket), 60_000 + identifyWait);
      return;
    }
    if (value.op !== 0) return;
    if (typeof value.s === 'number' && Number.isSafeInteger(value.s) && value.s >= 0) this.sequence = value.s;
    if (!record(value.d)) return;
    if (value.t === 'READY') {
      const user = value.d.user;
      if (typeof value.d.session_id !== 'string' || !record(user) || !snowflake(user.id) || typeof user.username !== 'string') {
        this.reconnect(socket); return;
      }
      this.sessionId = value.d.session_id;
      if (typeof value.d.resume_gateway_url === 'string') {
        const resume = new URL(value.d.resume_gateway_url);
        if (this.options.gatewayUrl || (resume.protocol === 'wss:' && resume.hostname.endsWith('.discord.gg'))) {
          this.resumeUrl = resume.toString();
        }
      }
      this.botUser = { id: user.id, username: user.username };
      if (record(value.d.application) && snowflake(value.d.application.id)) this.applicationId = value.d.application.id;
      this.log(`已连接：${user.username}（${user.id}）。`);
      this.ready();
    } else if (value.t === 'RESUMED') {
      this.log('会话已续接。');
      this.ready();
    } else if (value.t === 'MESSAGE_CREATE') {
      this.incoming(value.d);
    } else if (value.t === 'INTERACTION_CREATE') {
      const data = value.d; const startedAt = Date.now();
      const name = record(data.data) && typeof data.data.name === 'string' && /^[a-z]{1,32}$/.test(data.data.name) ? data.data.name : 'unknown';
      void this.incomingInteraction(data).catch(error => {
        const detail = error instanceof DiscordRestError ? `reason=http status=${error.status}${error.code == null ? '' : ` code=${error.code}`}`
          : error instanceof DiscordInteractionNetworkError ? `reason=${error.timedOut ? 'timeout' : 'network'}` : 'reason=unknown';
        // Never log response messages, URLs, exceptions or interaction tokens.
        this.log(`斜杠命令处理失败；stage=ack command=${name} interaction=${snowflake(data.id) ? data.id : 'unknown'} elapsed_ms=${Date.now() - startedAt} ${detail}`);
      });
    }
  }

  private ready(): void {
    clearTimeout(this.readyTimer);
    clearTimeout(this.protocolTimer);
    this.reconnectAttempt = 0;
    this.gatewayReady = true; this.flushPresence();
    // Invoke synchronously so recovery can pause its queue before another Gateway DM.
    let recovery: Promise<void>;
    try { recovery = this.options.onReady?.() ?? Promise.resolve(); }
    catch (error) { recovery = Promise.reject(error); }
    void recovery.then(() => {
      if (this.closed) return;
      this.resolveReady?.();
      this.resolveReady = undefined;
      this.rejectReady = undefined;
    }, () => {
      if (this.closed) return;
      this.log('私聊历史补取失败，已持久保存的新消息等待恢复。');
      if (this.rejectReady) this.fail(new Error('Discord 私聊历史补取失败。'));
      else if (this.ws) this.reconnect(this.ws);
    });
  }

  /** Only live, authorized human input clears the startup receipt; background results and reconnects do not. */
  private consumeRestartNotice(): void {
    if (!this.restartNotice) return;
    this.restartNotice = false; this.flushPresence();
  }

  private incoming(data: RecordValue): void {
    const message = this.parseIncoming(data);
    if (!message || this.seenMessages.has(message.id)) return;
    const captured = this.options.onReceive?.(message);
    this.seenMessages.add(message.id);
    this.consumeRestartNotice();
    if (!message.space) this.knownDMChannels.add(message.channelId);
    // 收件反馈独立发送，不阻塞附件准备、Agent 或 Gateway 心跳。
    const receiptKey = `${data.channel_id}:${data.id}`;
    const receipt = captured === false || this.config.features?.reactions === false || !shouldShowMessageReceipts(this.config, message)
      ? Promise.resolve() : this.rest(`/channels/${data.channel_id}/messages/${data.id}/reactions/${encodeURIComponent('⏳')}/@me`,
      'PUT', undefined, undefined, undefined, AbortSignal.timeout(5000))
      .then(() => {})
      .catch(() => { if (!this.closed) this.log('收件表情添加失败，消息继续处理。'); });
    this.pendingReceipts.set(receiptKey, receipt);
    void receipt.then(() => { if (this.pendingReceipts.get(receiptKey) === receipt) this.pendingReceipts.delete(receiptKey); });
    if (this.seenMessages.size > 5000) this.seenMessages.delete(this.seenMessages.values().next().value!);
    // Agent turns must never block Gateway heartbeats or subsequent incoming commands.
    void this.deliverInOrder(message).catch(async () => {
      this.log('私聊消息处理失败。');
      if (!this.closed) {
        const view = bridgeNotice('messageFailed');
        await this.sendText(message.channelId, presentationText(view), { presentation: view }).catch(() => this.log('错误反馈发送失败。'));
      }
    });
  }

  private parseIncoming(data: RecordValue): IncomingDM | null {
    const author = data.author;
    if ((data.guild_id != null && !(this.config.groupMode === true && snowflake(data.guild_id))) || data.webhook_id != null || !record(author) || author.bot === true || author.system === true ||
        !snowflake(author.id) || (data.guild_id == null && !this.allowedUsers.has(author.id)) || !snowflake(data.id) ||
        !snowflake(data.channel_id)) return null;
    const attachments: DiscordAttachment[] = [];
    if (Array.isArray(data.attachments)) {
      for (const item of data.attachments) {
        if (record(item) && typeof item.id === 'string' && typeof item.filename === 'string' &&
            typeof item.url === 'string' && typeof item.size === 'number') {
          attachments.push({ id: item.id, filename: item.filename, url: item.url, size: item.size,
            ...(typeof item.content_type === 'string' ? { content_type: item.content_type } : {}) });
        }
      }
    }
    const mentionedUserIds = Array.isArray(data.mentions) ? [...new Set(data.mentions.flatMap(item => record(item) && snowflake(item.id) ? [item.id] : []))] : [];
    let text = typeof data.content === 'string' ? data.content : '';
    if (data.guild_id != null) {
      let match: RegExpExecArray | null;
      while ((match = /^\s*<@!?(\d{1,20})>\s*/.exec(text)) && mentionedUserIds.includes(match[1]!)) text = text.slice(match[0].length);
    }
    const source = data.guild_id != null ? { messageId: data.id, userId: author.id, channelId: data.channel_id, authorType: 'user' as const, ...(typeof author.username === 'string' ? { authorName: author.username } : {}), ...(typeof data.timestamp === 'string' && Number.isFinite(Date.parse(data.timestamp)) ? { time: new Date(data.timestamp).toISOString() } : {}) } : undefined;
    const forwarded = discordForwarded(data);
    return { id: data.id, userId: author.id, channelId: data.channel_id, text, attachments, ...(forwarded ? { forwarded } : {}), ...(source ? { source } : {}),
      ...(data.guild_id != null ? { space: { kind: 'group' as const, spaceId: data.channel_id, mentionedUserIds,
        ...(record(data.message_reference) && data.message_reference.type !== 1 && snowflake(data.message_reference.message_id) ? { replyToMessageId: data.message_reference.message_id } : {}) } } : {}) };
  }

  private async incomingInteraction(data: RecordValue): Promise<void> {
    if (data.type !== 2 || !snowflake(data.id) || !snowflake(data.application_id)
      || typeof data.token !== 'string' || !data.token || data.token.length > 4096
      || this.seenInteractions.has(data.id)) return;
    this.seenInteractions.add(data.id);
    if (this.seenInteractions.size > 5000) this.seenInteractions.delete(this.seenInteractions.values().next().value!);
    const endpoint = `/interactions/${data.id}/${encodeURIComponent(data.token)}/callback`;
    const reject = (content: string) => this.interactionRest(endpoint, 'POST',
      { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } }, true);
    const guild = this.config.groupMode === true && snowflake(data.guild_id) && data.context === 0;
    const user = guild && record(data.member) ? data.member.user : data.user;
    const channel = record(data.channel) ? data.channel : undefined;
    const channelId = snowflake(data.channel_id) ? data.channel_id : channel?.id;
    const botDM = data.context === 1 || (data.context == null && channel?.type === 1);
    if ((!guild && (data.guild_id != null || !botDM || (channel?.type != null && channel.type !== 1)))
      || (guild && channel?.type != null && ![0, 5, 10, 11, 12].includes(Number(channel.type)))
      || !record(user) || user.bot === true || user.system === true || !snowflake(user.id) || !this.allowedUsers.has(user.id)
      || !snowflake(channelId) || (this.applicationId && data.application_id !== this.applicationId)) {
      await reject(this.config.groupMode === true ? '这些命令仅供已授权真人在机器人私聊或启用的工作群中使用。' : '这些命令仅供已授权用户在机器人的私聊中使用。'); return;
    }
    const parsed = slashText(data.data, guild ? 'group' : 'dm');
    if ('error' in parsed) { await reject(parsed.error); return; }
    this.consumeRestartNotice();
    const interaction: SlashInteraction = { id: data.id, token: data.token, applicationId: data.application_id };
    const message: IncomingDM & { interaction: SlashInteraction } = {
      id: data.id, userId: user.id, channelId, text: parsed.text, attachments: [], interaction,
      ...(guild ? { space: { kind: 'group' as const, spaceId: channelId, mentionedUserIds: this.botUser ? [this.botUser.id] : [] } } : {}),
    };
    let acknowledged!: Promise<void>;
    // Reserve the arrival position before starting the network request, so text cannot overtake it.
    const delivered = this.deliverInOrder(message, () => acknowledged);
    void delivered.catch(() => undefined);
    // ACK bypasses the ordinary channel queue/rate-limit wait: Discord requires it within 3 seconds.
    // No command may mutate state until this response succeeds.
    acknowledged = this.interactionRest(endpoint, 'POST', { type: 5 }, true);
    void acknowledged.catch(() => undefined);
    await acknowledged;
    try { await delivered; }
    catch {
      this.log('斜杠命令执行失败。');
      if (!this.closed) {
        const view = bridgeNotice('commandFailed');
        await this.sendInteractionText(interaction, presentationText(view), { presentation: view })
          .catch(() => this.log('斜杠命令错误反馈发送失败。'));
      }
    }
  }

  private deliverInOrder(message: IncomingDM, before: () => Promise<void> = () => Promise.resolve()): Promise<void> {
    const previous = this.deliveryQueues.get(message.userId) ?? Promise.resolve();
    let handled: Promise<void> = Promise.resolve();
    const delivered = previous.catch(() => undefined).then(async () => {
      await before();
      if (this.closed) return;
      // Preserve onMessage invocation order; its own OrderedInbox controls preparation/processing.
      handled = Promise.resolve().then(() => this.onMessage(message));
      void handled.catch(() => undefined);
    });
    this.deliveryQueues.set(message.userId, delivered);
    return delivered.finally(() => {
      if (this.deliveryQueues.get(message.userId) === delivered) this.deliveryQueues.delete(message.userId);
    }).then(() => handled);
  }

  /** Interaction callback/webhook tokens authorize these requests; never attach the bot credential. */
  private async interactionRest(path: string, method: 'POST' | 'PATCH', body: unknown, initial = false): Promise<void> {
    for (let attempt = 0; attempt < (initial ? 1 : 10); attempt++) {
      if (this.closed) throw new Error('Discord transport 已关闭。');
      let response;
      const timeout = AbortSignal.timeout(initial ? 2000 : 30_000);
      try {
        response = await this.httpFetch(`${this.restBase}${path}`, {
          method, dispatcher: this.restDispatcher, redirect: 'error',
          signal: AbortSignal.any([this.shutdown.signal, timeout]),
          headers: { 'content-type': 'application/json', 'user-agent': 'DiscordBot (https://github.com/discord/discord-api-docs, 0.1.0)' },
          body: JSON.stringify(body),
        });
      } catch { throw new DiscordInteractionNetworkError(timeout.aborted); }
      let data: unknown;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok) {
        if (response.status === 429 && !initial) {
          const seconds = record(data) && typeof data.retry_after === 'number' ? data.retry_after : Number(response.headers.get('retry-after'));
          if (!Number.isFinite(seconds) || seconds < 0 || seconds > 300) throw new Error('Discord 交互限流等待时间无效。');
          await delay(Math.max(50, seconds * 1000), undefined, { signal: this.shutdown.signal });
          continue;
        }
        const code = record(data) && typeof data.code === 'number' && Number.isSafeInteger(data.code) && data.code > 0 ? data.code : undefined;
        throw new DiscordRestError(response.status, code);
      }
      return;
    }
    throw new Error('Discord 交互持续限流，请稍后重试。');
  }

  private async rest(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: unknown, channelId?: string,
    attachments?: PreparedAttachment[], turnSignal?: AbortSignal): Promise<unknown> {
    const cancel = turnSignal ? AbortSignal.any([this.shutdown.signal, turnSignal]) : this.shutdown.signal;
    let localWaitUntil = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (this.closed) throw new Error('Discord transport 已关闭。');
      cancel.throwIfAborted();
      const wait = Math.max(this.globalWaitUntil, localWaitUntil, channelId ? this.channelWaitUntil.get(channelId) ?? 0 : 0) - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: cancel });
      cancel.throwIfAborted();
      let form: FormData | undefined;
      if (attachments?.length) {
        // Rebuild multipart for every attempt; a consumed request body is never reused.
        form = new FormData();
        form.set('payload_json', JSON.stringify(body));
        attachments.forEach((attachment, index) => form!.append(`files[${index}]`, attachment.blob, attachment.filename));
      }
      const requestSignal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
      const response = await this.httpFetch(`${this.restBase}${path}`, {
        method, dispatcher: this.restDispatcher,
        signal: requestSignal, redirect: 'error',
        headers: { authorization: `Bot ${this.config.token}`, ...(form ? {} : { 'content-type': 'application/json' }),
          'user-agent': 'DiscordBot (https://github.com/discord/discord-api-docs, 0.1.0)' },
        ...(body === undefined ? {} : { body: form ?? JSON.stringify(body) }),
      });
      let data: unknown;
      try { data = await response.json(); } catch { data = null; }
      requestSignal.throwIfAborted();
      if (response.status === 429) {
        const retryHeader = response.headers.get('retry-after');
        const seconds = record(data) && typeof data.retry_after === 'number' ? data.retry_after :
          retryHeader === null ? NaN : Number(retryHeader);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 300) throw new Error('Discord 限流等待时间无效。');
        const until = Date.now() + Math.max(50, seconds * 1000);
        if (record(data) && data.global === true) this.globalWaitUntil = Math.max(this.globalWaitUntil, until);
        else if (channelId) this.channelWaitUntil.set(channelId, until);
        else localWaitUntil = until;
        continue;
      }
      if (!response.ok) throw new DiscordRestError(response.status);
      if (channelId && response.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(response.headers.get('x-ratelimit-reset-after'));
        if (Number.isFinite(reset) && reset > 0 && reset <= 300) this.channelWaitUntil.set(channelId, Date.now() + reset * 1000);
      }
      return data;
    }
    throw new Error('Discord 多次限流，请稍后再试。');
  }

  private async downloadImage(url: URL, remaining: number): Promise<{ path: string; bytes: number }> {
    let response: Awaited<ReturnType<typeof fetch>> | undefined;
    for (let redirects = 0; redirects <= 3; redirects++) {
      response = await this.httpFetch(url, { dispatcher: this.cdnDispatcher,
        signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60_000)]), redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || redirects === 3) throw new Error('图片下载重定向过多或无效。');
      url = attachmentUrl(new URL(location, url).toString());
    }
    if (!response?.ok || !response.body) {
      await response?.body?.cancel();
      throw new Error(`图片下载失败（HTTP ${response?.status ?? 0}）。`);
    }
    const limit = Math.min(this.config.maxImageBytes, remaining);
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > limit) {
      await response.body.cancel();
      throw new Error('图片实际大小超过上限。');
    }
    const stem = join(this.config.attachmentsDir, randomUUID());
    const temporary = `${stem}.part`;
    let file;
    try { file = await open(temporary, 'wx'); }
    catch (error) { await response.body.cancel(); throw error; }
    let bytes = 0;
    let header = Buffer.alloc(0);
    let complete = false;
    try {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          const buffer = Buffer.from(part.value);
          bytes += buffer.length;
          if (bytes > limit) throw new Error('图片实际大小超过上限。');
          if (header.length < 12) header = Buffer.concat([header, buffer.subarray(0, 12 - header.length)]);
          await file.writeFile(buffer);
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      const extension = detectedImageExtension(header);
      if (!extension) throw new Error('附件不是支持的图片格式（PNG、JPEG、WebP、GIF），或图片内容已损坏。');
      const path = `${stem}.${extension}`;
      await file.close();
      await rename(temporary, path);
      complete = true;
      return { path, bytes };
    } finally {
      if (!complete) { await file.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
    }
  }
}
