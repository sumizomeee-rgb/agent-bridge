import test from 'node:test';
import assert from 'node:assert/strict';
import { RemoteAgentAdapter } from '../src/remote/adapter.js';
import { ControllerRuntime } from '../src/controller/runtime.js';
import { TaskRegistry, type TaskContextFile, type TaskOrigin } from '../src/tasks.js';
import { ownTemporaryDirectory } from './temp-directory.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RemoteJob, ExecutionTargetBinding } from '../src/remote/types.js';
import type { BridgeConfig } from '../src/types.js';

const command = { command: 'never-launched', args: [] };
const config: BridgeConfig = { token: 'unused', allowedUserIds: ['owner'], defaultAgent: 'codex', workspace: '.', proxyUrl: null,
  commands: { codex: command, claude: command }, dataDir: '.', attachmentsDir: '.', logsDir: '.', maxImageBytes: 1 };
const binding: ExecutionTargetBinding = { id: 'remote', label: 'Remote', transport: 'ssh', agent: 'codex', agentCommand: command, cwd: '.' };

test('a fresh remote adapter confirms a supplied persisted dispatch only by matching read-only exit evidence', async () => {
  const calls: Array<{ method: string; args: unknown }> = [];
  let job: RemoteJob = { dispatchId: 'old-dispatch', workerId: 'old-worker', status: 'uncertain', stopped: true,
    nativeId: 'native', ready: false, createdAt: 'now', updatedAt: 'now' };
  const adapter = new RemoteAgentAdapter(binding, config, { clientFactory: () => ({
    async request<T>(method: string, args: unknown) { calls.push({ method, args }); return job as T; }, async close() {},
  }) });
  try {
    assert.equal(await adapter.confirmStopped('old-worker'), false); assert.equal(calls.length, 0);
    assert.equal(await adapter.confirmStopped('old-worker', 'old-dispatch'), true);
    assert.deepEqual(calls, [{ method: 'query', args: { dispatchId: 'old-dispatch' } }]);
    for (const invalid of [{ dispatchId: 'other-dispatch' }, { workerId: 'other-worker' }, { stopped: undefined }, { stopped: false }, { status: 'running' as const }]) {
      const previous = job; job = { ...job, ...invalid };
      assert.equal(await adapter.confirmStopped('old-worker', 'old-dispatch'), false); job = previous;
    }
    assert.ok(calls.every(call => call.method === 'query')); assert.equal(job.status, 'uncertain');
  } finally { await adapter.close(); }
});
test('after SSH loss the original remote result repairs both journals exactly once', async t => {
  const dir = ownTemporaryDirectory(mkdtempSync(join(tmpdir(), 'bridge-remote-result-')), 'bridge-remote-result-');
  const cfg = { ...config, workspace: dir, dataDir: dir };
  const target = { ...binding, cwd: dir, expectedHostname: 'test-host' };
  const registry = new TaskRegistry(dir);
  const methods: string[] = [];
  let reachable = false;
  const origin: TaskOrigin = { conversationId: 'parent', userId: 'owner', channelId: 'dm', originMessageId: 'message',
    nativeId: 'parent-native', agent: 'codex', cwd: dir };
  const workerId = randomUUID(), dispatchId = randomUUID();
  const context = registry.createContext(origin);
  const { taskId } = registry.register(JSON.parse(readFileSync(context.contextPath, 'utf8')) as TaskContextFile, 'original task', dispatchId);
  registry.closeContext(context.contextId);
  assert.equal(registry.acceptObservedResult(taskId, 'failed', 'temporary transport failure'), true);
  const oldEvent = registry.completionForTask(taskId)!;
  assert.equal(registry.claimEvent(oldEvent.id), true);
  registry.markDelivered(oldEvent.id);
  let remote: RemoteJob = { dispatchId, workerId, status: 'running', stopped: false, nativeId: 'original-native',
    ready: true, createdAt: 'now', updatedAt: 'now' };
  const adapter = new RemoteAgentAdapter(target, cfg, { clientFactory: () => ({
    async request<T>(method: string, args: unknown) {
      methods.push(method);
      assert.equal(method, 'query');
      assert.deepEqual(args, { dispatchId });
      if (!reachable) throw new Error('SSH unavailable');
      return remote as T;
    },
    async close() {},
  }) });
  const delivered: string[] = [];
  const runtime = new ControllerRuntime(cfg, { codex: adapter, claude: adapter }, registry, { pollIntervalMs: 60_000,
    targetCatalog: { async listTargets() { return []; }, async resolveTarget() { return target; }, adapterFor() { return adapter; },
      async handoff() { throw new Error('no handoff'); } },
    onCompletion: event => { delivered.push(event.id); },
  });
  t.after(async () => { await runtime.close(); await adapter.close(); registry.close(); });
  runtime.store.addWorker({ id: workerId, origin, agent: 'codex', model: null, actualModel: null, effort: null, cwd: dir,
    title: 'original task', nativeId: 'original-native', imagePaths: [], target, wakeAllowed: true, blocked: true, createdAt: 'now', updatedAt: 'now' });
  runtime.store.addJob({ id: dispatchId, workerId, origin, prompt: 'original prompt', imagePaths: [], status: 'uncertain', taskId,
    result: 'transport failure', cancelReason: null, processStopped: true, createdAt: 'now', updatedAt: 'now' });
  await runtime.start();
  assert.equal(runtime.store.getJob(dispatchId)?.status, 'uncertain');
  reachable = true;
  await runtime.poll();
  assert.equal(runtime.store.getJob(dispatchId)?.status, 'uncertain');
  const report = { nativeId: 'original-native', text: 'final remote result' };
  remote = { ...remote, status: 'completed', stopped: true, result: report };
  await Promise.all([runtime.poll(), runtime.poll()]);
  await runtime.poll();
  assert.deepEqual(runtime.store.getJob(dispatchId)?.nativeResult, { ...report, processStopped: true });
  assert.equal(runtime.store.getJob(dispatchId)?.status, 'completed');
  assert.equal(runtime.store.getWorker(workerId)?.blocked, false);
  assert.equal(registry.getTask(taskId)?.status, 'completed');
  assert.equal(registry.completionById(oldEvent.id)?.status, 'failed');
  assert.equal(registry.completionForTask(taskId)?.displayText, report.text);
  assert.deepEqual(delivered, [taskId]);
  assert.equal(registry.queuedEvents().length, 1);
  assert.deepEqual(methods, ['query', 'query', 'query']);
});

test('remote retirement preserves failure evidence for the identified completed dispatch', async () => {
  let workerId = 'worker';
  const report = { nativeId: 'native', text: 'saved result' };
  const adapter = new RemoteAgentAdapter(binding, config, { clientFactory: () => ({
    async request<T>(method: string, args: unknown) {
      assert.equal(method, 'query'); assert.deepEqual(args, { dispatchId: 'dispatch' });
      return { dispatchId: 'dispatch', workerId, status: 'completed', stopped: false, result: report,
        cleanupError: 'An owned business child is still running.' } as T;
    },
    async close() {},
  }) });
  try {
    const failures: string[] = [];
    const record = (failure: { cleanupError: string }) => { failures.push(failure.cleanupError); };
    assert.equal(await adapter.confirmStopped('worker', 'dispatch', record), false);
    workerId = 'other-worker';
    assert.equal(await adapter.confirmStopped('worker', 'dispatch', record), false);
    assert.deepEqual(failures, ['An owned business child is still running.']);
  } finally { await adapter.close(); }
});

test('ordinary stopped uncertain results preserve native reports without claiming the process still runs', async () => {
  const { RemoteResultUncertain } = await import('../src/remote/types.js');
  const { completedResultFromError } = await import('../src/agents/process.js');
  const report = { nativeId: 'complete-native', text: 'Original report; feature acceptance remains incomplete.' }, methods: string[] = [];
  const adapter = new RemoteAgentAdapter({ ...binding, expectedHostname: 'test-host' }, config, { clientFactory: () => ({
    async request<T>(method: string) {
      methods.push(method);
      if (method === 'hello') return { hostname: 'test-host', version: 1, engines: ['codex'] } as T;
      assert.equal(method, 'query');
      return { dispatchId: 'old-dispatch', workerId: 'old-worker', status: 'uncertain', stopped: true, result: report } as T;
    }, async close() {},
  }) });
  try {
    await assert.rejects(adapter.run({ recovering: true, dispatchId: 'old-dispatch', conversation: { id: 'old-worker', userId: 'owner', agent: 'codex',
      nativeId: report.nativeId, title: 'old', cwd: '.', createdAt: '', updatedAt: '' }, text: 'must not submit', imagePaths: [],
      signal: new AbortController().signal, onProgress() {} }), error => {
      assert(error instanceof RemoteResultUncertain); assert.equal(error.resultUncertain, true); assert.equal('processStillRunning' in error, false);
      assert.deepEqual(completedResultFromError(error), report); return true;
    });
    assert.deepEqual(methods, ['hello', 'query']);
  } finally { await adapter.close(); }
});