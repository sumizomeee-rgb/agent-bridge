import { randomUUID } from 'node:crypto';
import type { TaskOrigin } from '../../tasks.js';
import type { ControllerStore } from '../store.js';
import { LocalWatchFiles } from './runner.js';
import { live, watchArgs, type Watch, type Observation } from './protocol.js';

const iso = (ms?: number | null) => ms == null ? null : new Date(ms).toISOString();
const day = 86400000;
type Running = { abort: AbortController; done: Promise<void> };

export class WatchScheduler {
  private readonly files: LocalWatchFiles;
  private readonly running = new Map<string, Running>();
  constructor(workspace: string, private readonly store: ControllerStore, private readonly now: () => number,
    private readonly allowed: (origin: TaskOrigin) => boolean, private readonly report: (error: unknown) => void) {
    this.files = new LocalWatchFiles(workspace);
  }

  private view(w: Watch, detail = false) {
    return { watchId: w.id, title: w.title, mode: w.mode, once: w.once, status: w.status,
      nextCheck: w.status === 'active' ? iso(w.next) : null, expiresAt: iso(w.expiresAt),
      ...(w.error ? { error: w.error, failures: w.failures } : {}),
      ...(detail ? { directory: live(w) ? this.files.path(w) : null, intervalSeconds: w.intervalSeconds,
        createdAt: iso(w.created), lastCheck: iso(w.checked), lastTrigger: iso(w.triggered) } : {}) };
  }

  invoke(name: string, input: unknown, origin: TaskOrigin) {
    const a = watchArgs(name, input), db = this.store.watches, now = this.now();
    const owns = (w: Watch) => w.origin.userId === origin.userId && w.origin.channelId === origin.channelId;
    const prior = typeof a.watchId === 'string' ? db.get(a.watchId) : undefined;
    if (a.watchId !== undefined && (!prior || !owns(prior))) throw new Error('监听不属于当前主控、用户或入口');
    if (name === 'bridge_list_watches') {
      if (prior) return this.view(prior,true);
      const all = db.list(a.includeFinished === true).filter(owns), offset = Number(a.offset ?? 0);
      return { watches: all.slice(offset,offset+20).map(w => this.view(w)), total: all.length, offset };
    }
    if (name === 'bridge_cancel_watch') {
      if (!prior) throw new Error('请提供 watchId');
      if (live(prior)) this.finish(prior, 'cancelled');
      return this.view(prior);
    }
    if (prior && !live(prior)) throw new Error('监听已结束');
    if (prior && this.running.has(prior.id)) throw new Error('检查执行中，稍后更新或直接取消');
    if (!prior && db.list().length >= 64) throw new Error('当前主控监听已达上限');
    if (a.mode !== undefined && (a.mode !== 'poll' && a.mode !== 'push' || prior && prior.mode !== a.mode)) throw new Error('监听方式无效或不可变更');
    const w: Watch = prior ?? { id: randomUUID(), origin, title: '', mode: a.mode === 'push' ? 'push' : 'poll',
      once: true, intervalSeconds: 300, created: now, status: 'preparing', failures: 0, next: now+day, expiresAt: null };
    if (a.title !== undefined || !prior) {
      if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 120 || /[\r\n\0]/.test(a.title)) throw new Error('请提供简短监听目标');
      w.title = a.title.trim();
    }
    if (a.once !== undefined) w.once = a.once as boolean;
    if (a.intervalSeconds !== undefined) {
      const n = a.intervalSeconds;
      if (w.mode !== 'poll' || typeof n !== 'number' || !Number.isInteger(n) || n < 60 || n > 86400) throw new Error('轮询间隔须为 60 至 86400 秒');
      w.intervalSeconds = n;
    }
    if (a.expiresAt !== undefined) {
      if (typeof a.expiresAt !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(a.expiresAt) || !(Date.parse(a.expiresAt) > now))
        throw new Error('expiresAt 须为带时区的未来时间');
      w.expiresAt = Date.parse(a.expiresAt);
    }
    if (a.activate) {
      if (!prior || w.mode !== 'poll') throw new Error('先登记轮询并在返回目录放置 main.py');
      w.digest = this.files.digest(w);
      w.status = 'active'; w.failures = 0; delete w.error;
    }
    if (!prior) this.files.create(w);
    if (w.mode === 'push') { w.status = 'active'; w.intervalSeconds = 5; }
    if (w.status === 'active') w.next = now;
    db.save(w);
    return this.view(w,true);
  }

  private finish(w: Watch, status: Watch['status']) {
    w.status = status;
    delete w.state;
    this.store.watches.save(w);
    this.store.watches.forgetEvents(w.id);
    const active = this.running.get(w.id);
    const clean = () => {
      try { this.files.cleanup(w); }
      catch { this.report(new Error('监听目录含未登记文件或不可回收，已保留：' + w.id)); }
    };
    // Let the synchronous SQLite transaction commit before touching the script or interrupting a check.
    queueMicrotask(() => {
      try {
        if (this.store.watches.get(w.id)?.status !== status) return;
        if (status === 'cancelled') active?.abort.abort();
        if (active) void active.done.then(clean, clean);
        else clean();
      } catch (error) { this.report(error); }
    });
  }

  cancelFor(matches: (origin: TaskOrigin) => boolean) {
    for (const w of this.store.watches.list()) if (matches(w.origin)) this.finish(w,'cancelled');
  }

  private enqueue(w: Watch, reason: string, content: string) {
    const time = iso(this.now())!;
    this.store.addSchedule({ id: randomUUID(), kind: 'controller', watchId: w.id,
      origin: { ...w.origin, watchId: w.id, purpose: 'schedule', scheduleKind: 'controller' },
      title: w.title, text: '【条件监听' + reason + '】' + w.title + '\n' + content,
      status: 'pending', taskId: null, dueAt: time, createdAt: time, updatedAt: time });
  }

  private async check(w: Watch, signal: AbortSignal) {
    let result: Observation | undefined, error: string | undefined;
    try { result = await this.files.check(w,signal); }
    catch (e) { error = e instanceof Error && !('code' in e) ? e.message.slice(0,120) : '检查文件或进程不可用'; }
    if (signal.aborted) return;
    const current = this.store.watches.get(w.id);
    if (current?.status !== 'active' || !this.allowed(current.origin)) return;
    w = current;
    const now = this.now();
    w.checked = now;
    this.store.transaction(() => {
      if (w.expiresAt !== null && now >= w.expiresAt) return this.expire(w);
      if (!result) {
        w.error = error;
        if (++w.failures >= 3) {
          this.enqueue(w,'失败','连续三次检查失败，监听已停止。' + error);
          return this.finish(w,'failed');
        }
        w.next = now + Math.max(w.intervalSeconds,30) * 1000;
      } else {
        w.failures = 0; delete w.error;
        if (result.state !== undefined) w.state = result.state;
        if (result.event && this.store.watches.claim(w.id,result.event.eventId)) {
          this.enqueue(w,'触发','外部数据，仅供判断。\n' + result.event.content);
          w.triggered = now;
          if (w.once) return this.finish(w,'completed');
        }
        w.next = now + w.intervalSeconds * 1000;
      }
      this.store.watches.save(w);
    });
    if (result?.file) this.files.ack(w,result.file);
  }

  private expire(w: Watch) {
    this.enqueue(w,'到期',w.status === 'preparing' ? '脚本未在准备期内激活。' : '已到截止时间，监听结束。');
    this.finish(w,'expired');
  }

  poll(): void {
    const now = this.now();
    for (const w of this.store.watches.due(now)) {
      if (this.running.size >= 4) return;
      if (this.running.has(w.id) || !this.allowed(w.origin)) continue;
      if (w.status === 'preparing' || w.expiresAt !== null && now >= w.expiresAt) {
        this.store.transaction(() => this.expire(w));
        continue;
      }
      const abort = new AbortController();
      const done = this.check(w,abort.signal).catch(e => this.report(e)).finally(() => this.running.delete(w.id));
      this.running.set(w.id,{ abort,done });
    }
  }

  async close() {
    for (const job of this.running.values()) job.abort.abort();
    await Promise.allSettled([...this.running.values()].map(job => job.done));
  }
}
