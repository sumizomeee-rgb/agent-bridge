import type { PresetBinding } from '../presets/types.js';
import type { AgentStopEvidence } from '../agents/process.js';
import type { SessionVisibility, AgentCommand, AgentInput, WorkerAgentName, AgentResult, AgentSupplement, AgentModelInfo, SteerResult, AgentExecutionProgress, EffortConfiguration, EffortMetadata } from '../types.js';

/** Non-secret snapshot. Native homes, provider credentials and history stay on the target. */
export interface ExecutionTargetBinding {
  /** Frozen at worker creation. Absent preserves existing native session locations. */
  sessionVisibility?: SessionVisibility;
  preset?: PresetBinding;
  id: string;
  label: string;
  transport: 'local' | 'ssh';
  expectedHostname?: string;
  sshConfig?: string;
  alias?: string;
  remoteRoot?: string;
  nodePath?: string;
  agent: WorkerAgentName;
  agentCommand: AgentCommand;
  cwd: string;
}
export interface TargetEngine { agentCommand: AgentCommand; defaultCwd: string }
export interface RemoteTargetRegistration {
  id: string; label: string; expectedHostname: string; sshConfig: string; alias: string;
  allowedUserIds?: string[];
  remoteRoot: string; nodePath: string; engines: Partial<Record<WorkerAgentName, TargetEngine>>;
}
export interface TargetSummary {
  id: string; label: string; transport: 'local' | 'ssh'; engines: WorkerAgentName[];
  expectedHostname?: string;
  /** Registration, not a claim of current connectivity. Probe happens on dispatch. */
  availability: 'local' | 'registered';
}
export interface RemoteDaemonConfig {
  version: 1; expectedHostname: string; proxyPort?: number | null;
  engines: Partial<Record<WorkerAgentName, TargetEngine>>;
}
export interface RemoteDispatch {
  sessionVisibility?: SessionVisibility;
  preset?: PresetBinding;
  dispatchId: string; workerId: string; userId: string; agent: WorkerAgentName; agentCommand: AgentCommand;
  nativeId: string | null; cwd: string; text: string; imagePaths: string[]; input?: AgentInput[];
  model: string | null; effort?: string; acceptSupplements: boolean;
  modelPolicy?: 'cli-default';
}
export interface RemoteArtifact {
  id: string; filename: string; description?: string; image: boolean;
  size: number; sha256: string;
}
export interface RemoteJob {
  dispatchId: string; workerId: string; status: 'running' | 'completed' | 'failed' | 'cancelled' | 'uncertain';
  nativeId: string | null; ready: boolean; actualModel?: string; actualEffort?: string | null;
  effortConfiguration?: EffortConfiguration | null;
  effortMetadata?: EffortMetadata | null;
  result?: AgentResult; artifacts?: RemoteArtifact[]; error?: string; stopped?: boolean; stopEvidence?: AgentStopEvidence; executionError?: string; cleanupError?: string;
  /** Native-owned progress snapshot, distinct from transport query/heartbeat timestamps. */
  progress?: AgentExecutionProgress;
  createdAt: string; updatedAt: string;
}
export interface RemoteClient {
  request<T = unknown>(method: string, args: unknown): Promise<T>;
  close(): Promise<void>;
}
export interface RemoteHandoff { targetId: string; nativeId: string; cwd: string; agent: WorkerAgentName; resumeCommand: string; stopped: true }
export class RemoteDispatchUncertain extends Error {
  readonly processStillRunning = true;
  constructor(message = '远端执行连接断开，任务结果未知；禁止重新派发或续接。', readonly nativeResult?: AgentResult, readonly stopEvidence?: AgentStopEvidence, readonly executionError?: string, readonly cleanupError?: string) { super(message); this.name = 'RemoteDispatchUncertain'; }
}
/** Execution effects still need review, but native exit has positive proof. */
export class RemoteResultUncertain extends Error {
  readonly resultUncertain = true;
  readonly nativeStopped = true;
  constructor(message = '【桥】CLI 已退出，任务结果待核对。', readonly nativeResult?: AgentResult, readonly stopEvidence?: AgentStopEvidence, readonly executionError?: string, readonly cleanupError?: string) { super(message); this.name = 'RemoteResultUncertain'; }
}
export class RemoteArtifactTransferError extends Error {
  readonly nativeStopped: boolean;
  constructor(readonly nativeResult: AgentResult, message: string) {
    super(`远端原生任务已完成；附件传回失败：${message}`); this.name = 'RemoteArtifactTransferError'; this.nativeStopped = nativeResult.processStopped !== false;
  }
}
export type RemoteRequest = { id: string; method: string; args: unknown; token?: string };
export type RemoteResponse = { id: string; result?: unknown; error?: { code: string; message: string } };
export interface RemoteMethods {
  hello: { hostname: string; platform: string; engines: WorkerAgentName[]; version: 1 };
  dispatch: RemoteJob;
  query: RemoteJob;
  steer: SteerResult;
  interrupt: { stopped: true };
  models: AgentModelInfo;
}
export type RemoteSupplement = AgentSupplement & { dispatchId: string };
