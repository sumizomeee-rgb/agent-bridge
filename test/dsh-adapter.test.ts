import assert from 'node:assert/strict';
import test from 'node:test';
import { DshAdapter } from '../src/agents/dsh.js';
import { JsonLineProcess } from '../src/agents/process.js';
import type { AgentTurn } from '../src/types.js';

test('DSH consumes stdin, resumes the same native ID and rejects a failed terminal result', async () => {
  const script = [
    'const args = process.argv.slice(1);',
    'if (args.includes("--dump-config")) { console.log(JSON.stringify([{id:"agent-default-model",config:{provider:"fixture-provider",model:"fixture-model"}}])); process.exit(0); }',
    'if (args.includes("--patch")) { const patch=JSON.parse(require("node:fs").readFileSync(args[args.indexOf("--patch")+1],"utf8")); if (JSON.stringify(patch[0].config)!==JSON.stringify({provider:"fixture-provider",model:"fixture-model",reasoningEffort:"high"})) throw new Error("DSH effort overlay changed the route"); }',
    'if (args[args.indexOf("--permission-mode") + 1] !== "danger-full-access" || args[args.indexOf("--approval-policy") + 1] !== "never") throw new Error("Unexpected DSH launch permissions");',
    'const sessionId = args[args.indexOf("--session-id") + 1] || "new-session";',
    'const emit = value => console.log(JSON.stringify(value));',
    'let text = "";',
    'process.stdin.setEncoding("utf8").on("data", part => text += part);',
    'process.stdin.on("end", () => {',
    '  emit({type:"session", sessionId});',
    '  if (text === "fail") {',
    '    emit({type:"final", sessionId, text:"", reason:{kind:"error", error:{code:"GATEWAY", message:"request rejected"}}});',
    '    process.exitCode = 1;',
    '  } else {',
    '    emit({type:"final", sessionId, text, reason:{kind:"completed"}});',
    '  }',
    '});',
  ].join('\n');
  const dsh = new DshAdapter({ command: process.execPath, args: ['-e', script, '--'] }, {},
    (command, args, cwd, env) => new JsonLineProcess(command, args, cwd, env));
  const turn: AgentTurn<'dsh'> = {
    conversation: { id: 'worker', userId: 'owner', agent: 'dsh', nativeId: 'native-session',
      cwd: process.cwd(), title: 'DSH', createdAt: 'now', updatedAt: 'now' },
    text: 'fail', imagePaths: [], signal: new AbortController().signal, onProgress() {},
  };
  try {
    await assert.rejects(dsh.run(turn), /GATEWAY: request rejected/);
    const result = await dsh.run({ ...turn, effort: 'high', text: '--字面命令参数\n正文' });
    assert.equal(result.nativeId, 'native-session');
    assert.equal(result.text, '--字面命令参数\n正文');
  } finally { await dsh.close(); }
});
