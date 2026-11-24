import type { FeedbackBatch, FeedbackRead } from './controller-feedback.js';
import type { DispatchFailureBatch } from './dispatch-failures.js';

export type AgentName = 'codex' | 'claude';
export const workerAgents = ['codex', 'claude', 'dsh'] as const;
export type WorkerAgentName = typeof workerAgents[number];
export const workerImageInput = { codex: true, claude: true, dsh: false } satisfies Record<WorkerAgentName, boolean>;
export function isWorkerAgent(value: unknown): value is WorkerAgentName { return workerAgents.some(agent => agent === value); }
export type ControllerAgentName = AgentName | 'external';
export type ControllerBackend = { kind: 'native'; agent: AgentName } | { kind: 'external'; endpointId: string };
export type SessionVisibility = 'hidden' | 'visible';
export type BridgePlatform = 'discord' | 'feishu';
export interface Conversation<T extends WorkerAgentName | 'external' = ControllerAgentName> {
  id: string;
  userId: string;
  agent: T;
  /** Opaque real backend session identity; native CLI IDs or externally registered session IDs. */
  nativeId: string | null;
  /** Explicit per-conversation selection; null leaves the CLI default unchanged. */
  model?: string | null;
  /** Explicit default follows current CLI settings even when resuming; absent preserves legacy native behavior. */
  modelPolicy?: 'cli-default';
  /** Immutable registered launch route; absent means ordinary user configuration. */
  preset?: import('./presets/types.js').PresetBinding;
  /** Most recently reported effective model, separate from aliases/selections. */
  actualModel?: string | null;
  /** Most recently reported reasoning effort; null means the CLI did not confirm it. */
  actualEffort?: string | null;
  /** Explicit per-conversation effort; null uses the CLI default. */
  effort?: string | null;
  /** Current controller only; null/absent preserves native speed settings. */
  fastMode?: boolean | null;
  title: string;
  controllerMode?: boolean;
  contextSeed?: string | null;
  cwd: string;
  /** Explicit /cwd selection survives shared-workspace relocation. */
  cwdExplicit?: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface AgentCommand { command: string; args: string[] }
export interface BridgeConfig {
  controllerId?: string;
  controllerBackend?: ControllerBackend;
  controllerUserId?: string;
  channelOwnerUserId?: string;
  channelProxyUrl?: string | null;
  channelDataDir?: string;
  responseWaitMs?: number | null;
  /** Runtime identity is stable across profile/display-name changes. */
  botId?: string;
  /** Human names only; never identity, authorization, or routing selectors. */
  aliases?: string[];
  ownerPrincipalId?: string;
  ownerUserId?: string;
  contextWorkspace?: string;
  workingCwd?: string;
  groupMode?: boolean;
  /** 跨 Bot 后台互通开关；缺省保留旧部署行为，false 时仅允许公开协作。 */
  internalBotCommunicationEnabled?: boolean;
  platform?: BridgePlatform;
  profile?: string;
  applicationId?: string;
  appSecret?: string;
  scopePrefix?: string;
  externalAllowedUserIds?: string[];
  features?: { reactions?: boolean; nativeCommands?: boolean; presence?: boolean };
  token: string;
  allowedUserIds: string[];
  defaultAgent: AgentName;
  workspace: string;
  proxyUrl: string | null;
  commands: Record<AgentName, AgentCommand>;
  dataDir: string;
  attachmentsDir: string;
  logsDir: string;
  maxImageBytes: number;
  /** Incoming downloads; independent of outgoing platform upload limits. */
  incomingAttachmentLimits?: import('./incoming-files.js').IncomingFileLimits;
  /** Short coordinating turns with independently running execution agents. */
  controllerMode?: boolean;
  /** Outgoing ordinary files; resolved from platform defaults and API limits. */
  maxFileBytes?: number;
  /** Bridge worker defaults when parent model inheritance does not apply; independent of a remote CLI's default. */
  defaultModels?: Partial<Record<AgentName, string>>;
  modelOptions?: Partial<Record<AgentName, string[]>>;
}
export type EffortCapability = {
  status: 'supported'; levels: [string, ...string[]];
  source: string; modelId: string | null; resolvedModel?: string; cliVersion?: string;
} | {
  status: 'unsupported' | 'unknown'; levels: [];
  source: string; modelId: string | null; resolvedModel?: string; cliVersion?: string;
};
export interface AgentModel {
  id: string; displayName: string; description?: string; isDefault?: boolean;
  /** Only an explicit CLI resolution may associate an alias with another ID. */
  resolvedModel?: string; effortCapability?: EffortCapability;
  /** Compatibility with older metadata adapters; normalized before use. */
  supportedEfforts?: string[];
}
export interface AgentModelInfo { models: AgentModel[]; defaultModel: string | null; source?: string; cliVersion?: string }
export type AgentInput = { type: 'text'; text: string } | { type: 'localImage'; path: string };
export interface AgentSupplement { id: string; input: AgentInput[]; source?: AgentTurn['source'] }
export type SteerResult = { status: 'accepted' } | { status: 'queued'; reason?: string; unsupported?: boolean } | { status: 'uncertain'; reason: string };
export interface AgentActivityMetadata {
  at: string;
  type: 'reasoning' | 'message' | 'tool-started' | 'tool-completed';
  itemId?: string;
  toolName?: string;
  status?: 'completed' | 'failed' | 'cancelled' | 'unknown';
}
export interface AgentToolActivity { itemId: string; toolName: string; startedAt: string }
export interface AgentExecutionProgress {
  observed: true; sequence: number; stage: 'reasoning' | 'message' | 'tool' | 'between-tools';
  lastActivity: AgentActivityMetadata; activeTools: AgentToolActivity[]; lastTool?: AgentActivityMetadata;
}
export interface AgentActivity extends AgentActivityMetadata {
  /** Owned remote snapshot; polling never creates a fresh native activity timestamp. */
  snapshot?: AgentExecutionProgress;
}
export interface EffortConfiguration {
  value: string;
  source: 'argument' | 'environment' | 'user-settings' | 'project-settings' | 'local-settings' | 'session-settings';
  /** False means the bridge did not pass this setting to the launched backend. */
  applied?: boolean;
  reason?: string;
}
export interface EffortMetadata {
  requested: string | null;
  configuration: EffortConfiguration | null;
  capability: EffortCapability;
  actual: string | null;
}
export interface ControllerActionCheck { name: string; args: Record<string, unknown>; callId: string }
export interface PrivateInputMessage {
  id: string; userId: string; channelId: string; text: string; imagePaths: string[]; source?: ChatInputSource;
}
export interface PrivateInputBatch { version: number; messages: PrivateInputMessage[] }
export interface PrivateInputCheckResult { refreshRequired: boolean; input?: PrivateInputBatch }
export interface AgentTurn<T extends WorkerAgentName | 'external' = ControllerAgentName> {
  deliveryRequirement?: 'private' | 'group' | 'none';
  conversation: Conversation<T>;
  /** The real source of this input, never the last contacted destination. */
  source?: { messageId: string; userId: string; channelId: string; original?: ChatInputSource };
  text: string;
  imagePaths: string[];
  /** 连续消息保留文字与图片的交错顺序。 */
  input?: AgentInput[];
  /** Bridge-scoped registration capability; passed to CLI tools through the environment. */
  taskContextPath?: string;
  /** Stable dispatch identity for remote request deduplication and reconnect. */
  dispatchId?: string;
  /** Reattach to a previously dispatched remote job; never submit a fresh task. */
  recovering?: boolean;
  /** Bounded recovery for private owner inputs and completed private worker reports; never replay unknown execution. */
  controllerRecovery?: boolean;
  /** Durable lifecycle evidence; called before the corresponding transport operation. */
  onControllerState?: (state: import('./controller-lifecycle.js').ControllerTurnState) => void;
  /** app-server 确认活动 turn 后通知桥尝试补充。 */
  onReady?: () => void;
  /** Bridge child accepts supplements through its current native transport. */
  acceptSupplements?: boolean;
  signal: AbortSignal;
  onProgress: (text: string) => void;
  /** Native lifecycle metadata only, without arguments, command text or output. */
  onActivity?: (activity: AgentActivity) => void;
  onRetirementFailure?: (failure: import('./agents/process.js').AgentRetirementFailure) => void;
  onNativeId?: (nativeId: string) => void;
  /** Only this explicit channel may publish coordinating-agent output. */
  onPublicMessage?: (text: string, attachmentPaths?: string[], messageKey?: string, targetId?: string, finish?: boolean) => Promise<void>;
  /** Complete a verified same-group public collaboration delivery without sending another message. */
  onPublicDeliveryComplete?: () => Promise<void>;
  /** Automatically supplied bounded active-group evidence; never a fresh request. */
  chatScene?: string;
  /** Compact current-chat unfinished index, evidence only; details via knowledge tools. */
  taskChecklist?: string;
  /** 当前会话、聊天与主控代次内的程序错误回执；不构成新授权。 */
  bridgeFeedback?: FeedbackBatch;
  dispatchFailures?: DispatchFailureBatch;
  onReadBridgeFeedback?: (options: FeedbackRead) => FeedbackBatch;
  /** Frozen per-event audience and host causal identity; never inferred from last contact. */
  groupContext?: { eventId: string; rootId: string; botId: string; spaceId: string; generation: number; bindingEpoch: number; originChannelId: string; principalId: string; scene: string; eventKind?: 'worker-result' | 'wake' | 'group-event'; dispatchFailureReviewId?: string };
  onSilent?: () => Promise<void>;
  /** 程序现场检查；返回的增量只是原授权下的证据，不是新用户请求。 */
  onSceneCheck?: (input: ControllerActionCheck) => Promise<{ refreshRequired: boolean; scene?: string }>;
  /** 已验证同一主人在本私聊的新输入；这是新授权，不是群现场只读证据。 */
  onPrivateInputCheck?: (input: ControllerActionCheck) => Promise<PrivateInputCheckResult>;
  preparing?: boolean;
  /** Disposable evidence-only execution: restricted filesystem tools, no inherited MCP/plugins. */
  readOnly?: boolean;
  /** Standalone background input, never a human authorization. */
  event?: { kind: 'worker-result' | 'worker-progress' | 'wake' | 'workspace-context' | 'group-event' | 'executor-message' | 'recovery' | 'controller-input'; toolName?: string; text: string; introductionRequested?: boolean };
  /** Optional explicit worker effort inherited from the coordinating turn. */
  effort?: string;
  onModel?: (model: string) => void;
  onReasoningEffort?: (effort: string | null) => void;
  /** Captured on the execution machine at launch; separate from native confirmation. */
  onEffortConfiguration?: (configuration: EffortConfiguration | null) => void;
  /** Adapter-owned evidence, shared by controllers, workers and every presentation. */
  onEffortMetadata?: (metadata: EffortMetadata) => void;
}
export interface AgentResult {
  nativeId: string; text: string; controlledOutput?: boolean; postDeliveryError?: string;
  /** 原生轮已完成；false 只表示 CLI 仍在收尾，不改变本轮结果。缺省兼容旧适配器。 */
  processStopped?: boolean;
  stopEvidence?: import('./agents/process.js').AgentStopEvidence;
  cleanupError?: string;
}
export type StoppedDispatch =
  | { status: 'completed'; result: AgentResult }
  | { status: 'failed' | 'cancelled'; message: string }
  | { status: 'uncertain' };

export type WorkerTurn = AgentTurn<WorkerAgentName | 'external'>;

export interface AgentAdapter<T extends WorkerAgentName | 'external' = ControllerAgentName> {
  run(turn: AgentTurn<T>): Promise<AgentResult>;
  /** External durable waiting is not an active local operation. */
  isWaiting?(conversationId: string): boolean;
  suspend?(conversationId: string): Promise<void>;
  /** queued 必须表示尚未提交或收到明确拒绝；不确定结果禁止自动重发。 */
  steer?(conversationId: string, supplement: AgentSupplement): Promise<SteerResult>;
  interrupt(conversationId: string, dispatchId?: string): Promise<void>;
  /** Read-only reconciliation; true only after target-native exit was confirmed. */
  confirmStopped?(conversationId: string, dispatchId?: string, onFailure?: AgentTurn['onRetirementFailure']): Promise<boolean>;
  /** Recover a target-owned terminal receipt for an already submitted dispatch. */
  observeStoppedDispatch?(conversationId: string, dispatchId: string): Promise<StoppedDispatch | null>;
  close(): Promise<void>;
  /** Metadata only: never sends a user prompt or starts a generated turn. */
  getModelInfo?(cwd: string, context?: Pick<Conversation, 'id' | 'nativeId'> & Partial<Pick<Conversation, 'preset'>>): Promise<AgentModelInfo>;
  /** Persist the target-owned preset snapshot before scheduling or starting work. */
  preparePreset?(workerId: string, nativeId: string | null): Promise<void>;
}
export type WorkerAdapter = AgentAdapter<WorkerAgentName | 'external'>;

export interface BridgeMessage {
  /** Actual platform sender and region, separate from the owner's internal authorization route. */
  source?: ChatInputSource;
  groupContext?: AgentTurn['groupContext'];
  id: string;
  userId: string;
  channelId: string;
  text: string;
  imagePaths: string[];
}
export interface OutgoingImage {
  filename: string;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: Uint8Array;
  description?: string;
}
export interface OutgoingFile {
  filename: string;
  contentType: string;
  data: Uint8Array;
  description?: string;
}
export interface ReplyOptions { deliveryKey?: string; presentation?: import('./presentation.js').BridgePresentation; repeatHeader?: string; images?: OutgoingImage[]; files?: OutgoingFile[]; signal?: AbortSignal }
export interface ReplySink {
  sendText(channelId: string, text: string, options?: ReplyOptions): Promise<void>;
  /** Registered background agents on the latest ordinary message; zero removes the counter. */
  setTaskCount?(message: Pick<BridgeMessage, 'id' | 'channelId'>, count: number): Promise<void>;
  /** Best effort indication on the original messages, after successful reply delivery. */
  markReplyDelivered?(messages: Array<Pick<BridgeMessage, 'id' | 'channelId'> & { text?: string; isGroup?: boolean }>): Promise<void>;
}
export interface DiscordAttachment {
  id: string;
  filename: string;
  url: string;
  size: number;
  content_type?: string;
  /** Feishu IM resource reference; never a cloud-drive token. */
  resourceKey?: string;
  messageId?: string;
}
export interface GroupMessageSpace {
  kind: 'group'; spaceId: string; mentionedUserIds: string[]; replyToMessageId?: string;
}
export interface GroupSpaceInfo { spaceId: string; name?: string; ownerId?: string; guildId?: string; memberCount?: number; botIsMember?: boolean }
export interface GroupMember { id: string; idType: 'open_id' | 'user_id' | 'union_id' | 'discord'; isBot?: boolean }
export interface GroupMembersPage { members: GroupMember[]; hasMore: boolean; pageToken?: string; verification: 'verified' | 'unknown'; reason?: string; scope?: 'humans' | 'channel' }
export interface ChatInputSource {
  /** Set only by the authorized workspace shortcut expansion; saved slash text remains literal input. */
  shortcutId?: string;
  messageId: string; userId: string; channelId: string;
  space?: GroupMessageSpace;
  authorType?: 'user' | 'bot' | 'system' | 'unknown';
  authorName?: string; time?: string;
}
export interface IncomingDM {
  forwarded?: import('./forwarded.js').ForwardedContent;
  source?: ChatInputSource;
  space?: GroupMessageSpace;
  id: string;
  userId: string;
  channelId: string;
  text: string;
  attachments: DiscordAttachment[];
  /** Gateway interaction credentials stay in memory and never enter the session store. */
  interaction?: { id: string; token: string; applicationId: string };
}
