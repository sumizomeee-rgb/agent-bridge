import { safeError } from './config.js';
import { BotConnectionError } from './bot-connection.js';
import { BotRuntime } from './bot-runtime.js';
import type { HostRuntime } from './host-runtime.js';
import type { BridgeConfig } from './types.js';

const retryDelays = [5_000, 15_000, 45_000];
type Retry = { config: BridgeConfig; attempt: number; after: number };
type StartupHost = Pick<HostRuntime, 'bots' | 'failures' | 'hooks' | 'attach' | 'detachStoppedBot' | 'prepareRecoveryBot' | 'recover'>;

export class BotStartup {
  private readonly pending = new Map<string, Retry>();
  private timer?: ReturnType<typeof setTimeout>;
  private recovering?: Promise<void>;
  private paused = false;

  constructor(private readonly host: StartupHost, private readonly log: (text: string) => void,
    private readonly options: { delays?: readonly number[]; createBot?: (config: BridgeConfig) => BotRuntime; onReady?: () => void } = {}) {}

  get hasRetries(): boolean { return this.pending.size > 0; }
  isIdle(): boolean { return !this.recovering; }

  async verify(config: BridgeConfig): Promise<BotRuntime | undefined> {
    try {
      const bot = this.options.createBot?.(config) ?? new BotRuntime(config, this.host.hooks(config));
      this.host.attach(bot);
      await bot.verify();
      return bot;
    } catch (error) {
      this.fail(config, 'BOT_UNAVAILABLE', error);
      return undefined;
    }
  }

  async start(bot: BotRuntime): Promise<boolean> {
    const id = bot.config.botId!;
    try {
      await bot.start();
    } catch (error) {
      this.fail(bot.config, 'BOT_START_FAILED', error);
      return false;
    }
    this.pending.delete(id);
    this.host.failures.delete(id);
    return true;
  }

  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }

  async close(): Promise<void> {
    this.pause();
    await this.recovering;
  }

  scheduleRetries(): void {
    if (this.paused || this.recovering || this.timer) return;
    const next = [...this.pending.values()].sort((a, b) => a.after - b.after)[0];
    if (!next) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.recovering = this.retry(next).catch(error => this.fail(next.config, 'BOT_RETRY_BLOCKED', error))
        .finally(() => { this.recovering = undefined; this.scheduleRetries(); });
    }, Math.max(0, next.after - Date.now()));
    this.timer.unref();
  }

  private fail(config: BridgeConfig, stage: string, error: unknown): void {
    const id = config.botId!, detail = safeError(error, [config.token, config.appSecret ?? '']);
    this.host.failures.set(id, detail);
    this.log(`${stage} ${id} ${detail}`);
    const attempt = this.pending.get(id)?.attempt ?? 0;
    const delay = (this.options.delays ?? retryDelays)[attempt];
    if (!this.paused && error instanceof BotConnectionError && delay !== undefined) {
      this.pending.set(id, { config, attempt: attempt + 1, after: Date.now() + delay });
      this.log(`BOT_RETRY_SCHEDULED ${id} attempt=${attempt + 1} delayMs=${delay}`);
    } else {
      this.pending.delete(id);
      if (!this.paused && error instanceof BotConnectionError) this.log(`BOT_RETRY_EXHAUSTED ${id}`);
    }
  }

  private async retry({ config, attempt }: Retry): Promise<void> {
    const id = config.botId!, previous = this.host.bots.get(id);
    this.log(`BOT_RETRY_START ${id} attempt=${attempt}`);
    if (previous) await this.host.detachStoppedBot(previous);
    if (this.paused) return;

    const bot = await this.verify(config);
    if (!bot || this.paused) return;
    if (!await this.host.prepareRecoveryBot(bot)) { this.pending.delete(id); return; }
    if (this.paused || !await this.start(bot) || this.paused) return;

    this.log(`BOT_RETRY_READY ${id}`);
    try {
      await this.host.recover();
      if (!this.paused) await bot.publishReadyLifecycle();
    } catch (error) {
      this.log('BOT_RETRY_RECOVERY_FAILED ' + id + ' ' + safeError(error, [config.token, config.appSecret ?? '']));
    }
    if (!this.paused) this.options.onReady?.();
  }
}
