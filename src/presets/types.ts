import type { WorkerAgentName } from '../types.js';

export interface PresetBinding {
  id: string; profileId: string; revision: number; fingerprint: string;
  targetId: string; agent: WorkerAgentName; model: string;
}
export interface DispatchPreset {
  id: string; aliases: string[]; targetId: string; agent: WorkerAgentName; model: string;
  profileId: string; revision: number; enabled: boolean; reason?: string;
}
export interface PresetFilter { targetId?: string; agent?: WorkerAgentName; query?: string }
export type PresetTransport = { kind: 'direct' } | { kind: 'ssh-connect'; sshConfig: string; alias: string; sshCommand?: string };
export const dshProviderApis = ['anthropic-messages', 'openai-responses', 'openai-completions', 'google'] as const;
export type DshProvider = { api: typeof dshProviderApis[number]; reasoning?: false };
export interface LaunchProfile {
  id: string; revision: number; agent: WorkerAgentName; model: string; baseUrl: string;
  credentialId: string; transport: PresetTransport; dsh?: DshProvider;
}
