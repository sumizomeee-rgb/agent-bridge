import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BotConnectionError } from '../src/bot-connection.js';
import type { BotRuntime } from '../src/bot-runtime.js';
import { BotStartup } from '../src/bot-startup.js';
import type { BridgeConfig } from '../src/types.js';

const config = (botId: string) => ({ botId, token: 'fixture-secret' }) as BridgeConfig;

function fixture(scenarios: Array<{ verify?: Error; start?: Error; close?: Error }>, delays = [1, 1]) {
  const logs: string[] = [], events: string[] = [];
  const bots = new Map<string, BotRuntime>(), failures = new Map<string, string>();
  const host: ConstructorParameters<typeof BotStartup>[0] = {
    bots, failures,
    hooks() { throw new Error('unexpected platform connection'); },
    attach(bot) {
      assert(!bots.has(bot.config.botId!));
      bots.set(bot.config.botId!, bot);
    },
    async detachStoppedBot(bot) {
      await bot.close();
      bots.delete(bot.config.botId!);
    },
    async prepareRecoveryBot(bot) { events.push('prepare:' + bot.config.botId); return true; },
    async recover() { events.push('recover'); },
  };
  let created = 0;
  const startup = new BotStartup(host, line => logs.push(line), { delays,
    createBot(selected) {
      const attempt = ++created, scenario = scenarios[attempt - 1] ?? {};
      return {
        config: selected,
        async verify() { events.push('verify:' + attempt); if (scenario.verify) throw scenario.verify; },
        async start() { events.push('start:' + attempt); if (scenario.start) throw scenario.start; },
        async close() { events.push('close:' + attempt); if (scenario.close) throw scenario.close; },
        async publishReadyLifecycle() { events.push('online:' + attempt); },
      } as BotRuntime;
    },
  });
  return { startup, logs, events, bots, failures };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('retry was not observed');
    await delay(5);
  }
}

test('temporary auth and gateway failures retry with fresh instances and keep an unrelated bot online', async () => {
  const f = fixture([{ verify: new BotConnectionError('network timeout fixture-secret') }, { start: new BotConnectionError('gateway timeout') }]);
  const unaffected = { config: config('discord:other') } as BotRuntime;
  f.bots.set('discord:other', unaffected);
  const selected = config('feishu:retry');
  assert.equal(await f.startup.verify(selected), undefined);
  assert.equal(f.startup.hasRetries, true);
  f.startup.scheduleRetries();
  await until(() => f.events.includes('online:3'));
  assert.equal(f.bots.get('discord:other'), unaffected);
  assert.equal(f.failures.has('feishu:retry'), false);
  assert.equal(f.startup.hasRetries, false);
  assert.deepEqual(f.events, ['verify:1', 'close:1', 'verify:2', 'prepare:feishu:retry', 'start:2', 'close:2', 'verify:3', 'prepare:feishu:retry', 'start:3', 'recover', 'online:3']);
  assert(f.logs.every(line => !line.includes('fixture-secret')));
  await f.startup.close();
});

test('permanent startup errors never queue a retry', async () => {
  const f = fixture([{ verify: new Error('wrong application identity') }]);
  await f.startup.verify(config('feishu:wrong'));
  assert.equal(f.startup.hasRetries, false);
  f.startup.scheduleRetries();
  assert.deepEqual(f.events, ['verify:1']);
  await f.startup.close();
});

test('retry refuses to replace a bot whose resources could not be closed', async () => {
  const f = fixture([{ verify: new BotConnectionError('temporary'), close: new Error('close unconfirmed') }]);
  await f.startup.verify(config('feishu:blocked'));
  const original = f.bots.get('feishu:blocked');
  f.startup.scheduleRetries();
  await until(() => f.logs.some(line => line.startsWith('BOT_RETRY_BLOCKED')));
  assert.equal(f.bots.get('feishu:blocked'), original);
  assert.deepEqual(f.events, ['verify:1', 'close:1']);
  assert.equal(f.startup.hasRetries, false);
  await f.startup.close();
});

test('maintenance discards delayed retries, and exhausted retries stay bounded', async () => {
  const failure = { verify: new BotConnectionError('temporary') };
  const drained = fixture([failure], [30]);
  await drained.startup.verify(config('feishu:drained'));
  drained.startup.scheduleRetries();
  drained.startup.pause();
  await delay(45);
  assert.deepEqual(drained.events, ['verify:1']);
  assert.equal(drained.startup.isIdle(), true);
  const exhausted = fixture([failure, failure], [1]);
  await exhausted.startup.verify(config('feishu:exhausted'));
  exhausted.startup.scheduleRetries();
  await until(() => exhausted.logs.some(line => line.startsWith('BOT_RETRY_EXHAUSTED')));
  assert.deepEqual(exhausted.events, ['verify:1', 'close:1', 'verify:2']);
  assert.equal(exhausted.startup.hasRetries, false);
  await exhausted.startup.close();
});
