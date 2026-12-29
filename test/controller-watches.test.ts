import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ownTemporaryDirectory } from './temp-directory.js';
import { ControllerRuntime } from '../src/controller/runtime.js';
import { TaskRegistry, type TaskCompletionEvent } from '../src/tasks.js';
import { controllerToolHelp, resolveControllerTool } from '../src/controller/tools/entry.js';
import type { AgentAdapter, AgentTurn, BridgeConfig } from '../src/types.js';

async function until(predicate: () => boolean) {
  for (let i=0; i<400; ++i) { if (predicate()) return; await wait(20); }
  assert.fail('watch timed out');
}
function fixture(t: TestContext) {
  const dir = ownTemporaryDirectory(mkdtempSync(join(tmpdir(),'bridge-watch-')), 'bridge-watch-');
  const registry = new TaskRegistry(dir);
  const config: BridgeConfig = { token:'test', allowedUserIds:['owner'], defaultAgent:'codex', workspace:dir, dataDir:dir,
    logsDir:dir, attachmentsDir:dir, proxyUrl:null, maxImageBytes:100, commands:{ codex:{command:'unused',args:[]}, claude:{command:'unused',args:[]} } };
  const conversation = { id:'parent',userId:'owner',nativeId:'native-parent',agent:'codex' as const,cwd:dir,title:'parent',createdAt:'2026-12-18',updatedAt:'2026-12-18' };
  const origin = { ...conversation,conversationId:conversation.id,channelId:'private',originMessageId:'original' };
  const turn: AgentTurn = { conversation, text:'watch', imagePaths:[], taskContextPath:registry.createContext(origin).contextPath,
    signal:new AbortController().signal, onProgress:()=>{} };
  const events: TaskCompletionEvent[] = [];
  const errors: unknown[] = [];
  let now=Date.parse('2026-12-18T03:00:00Z'), current: typeof conversation | null = conversation;
  const adapter: AgentAdapter={run:async()=>{throw Error('no agent needed');},interrupt:async()=>{},close:async()=>{}};
  const open=()=>new ControllerRuntime(config,{codex:adapter,claude:adapter},registry,{now:()=>now,pollIntervalMs:3600000,
    currentScheduleConversation:()=>current,onCompletion:event=>{events.push(event);},onError:e=>{errors.push(e);}});
  let rt=open();
  t.after(async()=>{ await rt.close(); registry.close(); });
  type Receipt={watchId:string;directory:string;status:string};
  return {dir,events,errors,origin,turn,registry, get rt(){return rt;}, get now(){return now;}, advance:(seconds:number)=>{now+=seconds*1000;},
    reset:async()=>{await rt.detachConversation('parent');current=null;}, ready:()=>{current={...conversation,id:'new',nativeId:'new-native'};},
    restart:async()=>{await rt.close();rt=open();await rt.start();},
    register:(args:Record<string,unknown>,id?:string)=>rt.invoke(turn,'bridge_register_watch',args,id) as Promise<Receipt>,
    cancel:(watchId:string)=>rt.invoke(turn,'bridge_cancel_watch',{watchId}) as Promise<Receipt>,
    poll:async()=>{await rt.poll();await wait(10);await rt.poll();} };
}

test('push survives reset, queues before cleanup and drains once to the new controller across restart',async t=>{
  const f=fixture(t), args={title:'交付',mode:'push'};
  const w=await f.register(args,'call1');
  assert.deepEqual(await f.register(args,'call1'),w);
  await f.reset();
  writeFileSync(join(w.directory,'inbox','event-1.json'),JSON.stringify({content:'交付了'}));
  await Promise.all([f.rt.poll(),f.rt.poll()]);
  await until(()=>!existsSync(w.directory));
  assert.equal(f.events.length,0);
  assert.equal(f.rt.store.schedules().length,1);
  f.ready();
  await f.restart(); await f.poll();
  assert.equal(f.events.length,1);
  assert.equal(f.events[0]!.conversationId,'new');
  assert.equal(f.events[0]!.watchId,w.watchId);
  assert.equal(f.events[0]!.text,'【条件监听触发】交付\n外部数据，仅供判断。\n交付了');
  assert.deepEqual(f.errors,[]);
});

test('polling real Python is silent on baseline, preserves cursor across restart and deduplicates replies',async t=>{
  const f=fixture(t);
  const {watchId,directory}=await f.register({title:'只等回复',once:false,intervalSeconds:60});
  assert.equal(f.rt.store.watches.get(watchId)?.status,'preparing');
  writeFileSync(join(directory,'main.py'),[
    'import json, sys',
    'i=json.load(sys.stdin)["state"] or 0',
    'print(json.dumps(dict(triggered=i>0, state=i+1, eventId="reply1", content="reply")))'].join('\n'));
  await f.register({watchId,activate:true});
  await f.rt.poll();
  await until(()=>f.rt.store.watches.get(watchId)?.state===1);
  assert.equal(f.events.length,0);
  await f.restart(); f.advance(61);
  await Promise.all([f.rt.poll(),f.rt.poll()]);
  await until(()=>f.rt.store.watches.get(watchId)?.state===2);
  await f.rt.poll();
  f.advance(61);await f.rt.poll();
  await until(()=>f.rt.store.watches.get(watchId)?.state===3);
  await f.rt.poll();
  assert.equal(f.events.length,1);
  assert.equal((await f.cancel(watchId)).status,'cancelled');
  assert.equal(existsSync(directory),false);
});

test('push dedupes after restart, limit changes are scoped, stop rejects later observations',async t=>{
  const f=fixture(t), w=await f.register({mode:'push',title:'更新',once:false});
  const send=(id:string)=>writeFileSync(join(w.directory,'inbox',id+'.json'),'{"content":"ok"}');
  send('a'); await f.poll(); await f.restart(); send('a'); f.advance(6); await f.poll();
  assert.equal(f.events.length,1);
  send('b'); f.advance(6); await f.poll(); assert.equal(f.events.length,2);
  const other={...f.turn,taskContextPath:f.registry.createContext({...f.origin,channelId:'other'}).contextPath};
  await assert.rejects(f.rt.invoke(other,'bridge_cancel_watch',{watchId:w.watchId}));
  await f.rt.cancelConversation('parent');
  assert.equal(f.rt.store.watches.get(w.watchId)?.status,'cancelled');
  assert.equal(existsSync(w.directory),false);
});

test('cancelling an active Python check interrupts it and never emits a late wake',async t=>{
  const f=fixture(t), w=await f.register({title:'取消执行中'});
  writeFileSync(join(w.directory,'main.py'),[
    'import time, json',
    'time.sleep(12)',
    'print(json.dumps(dict(triggered=True,eventId="late",content="late")))'].join('\n'));
  await f.register({watchId:w.watchId,activate:true});
  await f.rt.poll(); await wait(250);
  await assert.rejects(f.register({watchId:w.watchId,intervalSeconds:120}),/执行中/);
  assert.equal((await f.cancel(w.watchId)).status,'cancelled');
  await until(()=>!existsSync(w.directory));
  await f.poll();
  assert.equal(f.events.length,0);
  assert.deepEqual(f.errors,[]);
});

test('failed wake persistence rolls back the claim and keeps the input for the next poll',async t=>{
  const f=fixture(t), w=await f.register({title:'稍后重试',mode:'push'});
  const file=join(w.directory,'inbox','once.json');
  writeFileSync(file,'{"content":"reply"}');
  const store=f.rt.store;
  const persist=store.addSchedule;
  store.addSchedule=value=>{persist.call(store,value);throw new Error('test rollback');};
  try { await f.rt.poll(); await until(()=>f.errors.length===1); }
  finally { store.addSchedule=persist; }
  assert.equal(store.watches.get(w.watchId)?.status,'active');
  assert.equal(store.schedules().length,0);
  assert.equal(existsSync(file),true);
  await f.poll(); await until(()=>!existsSync(w.directory));
  assert.equal(f.events.length,1);
  assert.equal(store.dispatchableSchedules().length,0);
  const plan=store.schedules()[0]!;
  const response=await f.rt.invoke(f.turn,'bridge_list_schedules',{includeFinished:true}) as {total:number};
  assert.equal(response.total,0);
  await assert.rejects(f.rt.invoke(f.turn,'bridge_update_schedule',{scheduleId:plan.id,afterSeconds:120}));
});

test('timeout and repeated failures notify once; changed script is never launched',async t=>{
  const f=fixture(t);
  const first=await f.register({title:'截止',mode:'push',expiresAt:new Date(f.now+1500).toISOString()});
  f.advance(2); await f.poll();
  assert.equal(f.rt.store.watches.get(first.watchId)?.status,'expired');
  const w=await f.register({title:'检查',intervalSeconds:60});
  writeFileSync(join(w.directory,'main.py'),'print("{}")');
  await f.register({watchId:w.watchId,activate:true});
  writeFileSync(join(w.directory,'main.py'),'open("unexpected","w").close()');
  for(let i=0;i<4;i++){f.advance(61);await f.poll();}
  assert.equal(existsSync(join(w.directory,'unexpected')),false);
  assert.equal(f.rt.store.watches.get(w.watchId)?.status,'failed');
  assert.equal(f.events.length,2);
  assert.match(f.events[1]!.text,/连续三次/);
});

test('registration has no remote target or arbitrary executable, rejects linked roots and bad timing',async t=>{
  const f=fixture(t);
  assert.match(JSON.stringify(controllerToolHelp('bridge_register_watch')),/main.py/);
  assert.throws(()=>resolveControllerTool('bridge_call',{command:'bridge_register_watch',arguments:{targetId:'workstation'}}));
  for (const args of [{targetId:'home'},{script:'elsewhere.py'},{intervalSeconds:0},{expiresAt:'2025-01-01'}])
    await assert.rejects(f.register({title:'x',...args}));
  const outside=join(f.dir,'elsewhere');mkdirSync(outside);
  symlinkSync(outside,join(f.dir,'bridge-watches'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(f.register({title:'x'}),/链接/);
});
