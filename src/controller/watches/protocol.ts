import type { TaskOrigin } from '../../tasks.js';
import { harnessText } from '../../harness.js';

export interface Watch {
  id: string; origin: TaskOrigin; title: string; mode: 'poll' | 'push'; once: boolean;
  status: 'preparing' | 'active' | 'completed' | 'cancelled' | 'expired' | 'failed';
  intervalSeconds: number; expiresAt: number | null; next: number; created: number;
  digest?: string; state?: unknown; failures: number; error?: string; checked?: number; triggered?: number;
}
export const live = (w: Watch) => w.status === 'preparing' || w.status === 'active';
export interface Notice { eventId: string; content: string }
export interface Observation { event?: Notice; state?: unknown; file?: string }

export function parseObservation(raw: string, pushId?: string): Observation {
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw new Error('监听输出不是有效 JSON'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('监听输出应为对象');
  if (!pushId && typeof obj.triggered !== 'boolean') throw new Error('缺少 triggered 布尔值');
  if (!pushId && obj.state !== undefined && Buffer.byteLength(JSON.stringify(obj.state)) > 8192) throw new Error('监听进度超过 8 KiB');
  if (!pushId && !obj.triggered) return { state: obj.state };
  const id = pushId ?? obj.eventId;
  if (typeof id !== 'string' || !id.trim() || Buffer.byteLength(id) > 256 || id.includes('\0')) throw new Error('命中时需提供稳定的 eventId');
  if (typeof obj.content !== 'string' || !obj.content.trim() || obj.content.includes('\0') || Buffer.byteLength(obj.content) > 8192) throw new Error('事件正文为空或超过 8 KiB');
  return { event: { eventId: id, content: obj.content.trim() }, state: pushId ? undefined : obj.state };
}

const id = { type: 'string', maxLength: 36 };
const fields = {
  bridge_register_watch: { watchId: id, title: { type: 'string', maxLength: 120 }, mode: { type: 'string', enum: ['poll','push'] },
    intervalSeconds: { type: 'integer', minimum: 60, maximum: 86400 }, once: { type: 'boolean' },
    expiresAt: { type: 'string' }, activate: { type: 'boolean' } },
  bridge_list_watches: { watchId: id, includeFinished: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 } },
  bridge_cancel_watch: { watchId: id },
};
export const watchTools = Object.entries(fields).map(([name, properties]) => ({
  name, description: harnessText('tools.' + name + '.description'),
  inputSchema: { type: 'object', properties, additionalProperties: false, required: name === 'bridge_cancel_watch' ? ['watchId'] : [] },
}));
export const watchNames = Object.keys(fields);
export function watchArgs(name: string, value: unknown): Record<string, unknown> {
  const schema = fields[name as keyof typeof fields];
  if (!schema || !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(schema,k)))
    throw new Error('监听仅限桥电脑，参数无效');
  const args = value as Record<string, unknown>;
  for (const key of ['once','activate','includeFinished']) if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(key + ' 应为布尔值');
  if (args.watchId !== undefined && typeof args.watchId !== 'string') throw new Error('watchId 无效');
  if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || Number(args.offset) < 0)) throw new Error('offset 无效');
  return args;
}
