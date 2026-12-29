import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseTargetRegistry } from '../src/remote/catalog.js';
import { parseCapabilityRegistry } from '../src/capabilities.js';
import { renderHarnessReferences, harnessText } from '../src/harness.js';

const project = fileURLToPath(new URL('../..', import.meta.url));
const script = join(project, 'init-workspace.ps1');
const templates = ['MEMORY.md', 'README.md', 'bridge-prompts.json', 'bridge-computers/registry.json', 'bridge-computers/example.json', 'bridge-agent-presets/registry.json', 'bridge-agent-presets/example.json', 'bridge-agent-presets/private/profiles.json', 'bridge-agent-presets/private/credentials.json', 'bridge-capabilities/registry.json', 'bridge-capabilities/example.json', 'bridge-registry/config.json', 'bridge-registry/controllers/README.md', 'bridge-registry/controllers/config.example.json', 'bridge-registry/channels/lark/README.md', 'bridge-registry/channels/lark/bots/README.md', 'bridge-registry/channels/discord/README.md', 'bridge-registry/channels/discord/bots/README.md', 'bridge-local/README.md'];
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windowsOnly = { skip: process.platform !== 'win32' };

test('workspace capability skeleton and inactive example use the current registry schema', () => {
  const skeleton = parseCapabilityRegistry(JSON.parse(readFileSync(join(project, 'workspace-template', 'bridge-capabilities/registry.json'), 'utf8')));
  assert.deepEqual(skeleton, []);
  const example = parseCapabilityRegistry(JSON.parse(readFileSync(join(project, 'workspace-template', 'bridge-capabilities/example.json'), 'utf8')));
  assert.equal(example.length, 3);
  assert.ok(example.every(item => !item.acceptance), 'An untested example must not claim an accepted capability.');
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bridge-workspace-init-'));
  return { root, cleanup() {
    const absolute = realpathSync(root), temporaryRoot = realpathSync(tmpdir());
    assert.ok(absolute.startsWith(temporaryRoot + sep), 'Cleanup remains inside the temporary test directory.');
    rmSync(absolute, { recursive: true });
  } };
}
function run(path: string, cwd: string, entry = script) {
  // The script must work before a project runtime is restored, with no Node on PATH.
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'Path';
  const env = { ...process.env, [pathKey]: dirname(powershell) };
  return spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', entry, '-Path', path],
    { cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
}
function requireSuccess(result: ReturnType<typeof run>) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test('workspace initializer generates usable templates from another working directory without a Node runtime', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const workspace = join(root, '上下文 空间', '新工作区[原样]');
    requireSuccess(run(workspace, root));
    assert.deepEqual(readdirSync(workspace).sort(), [...new Set([...templates.map(file => file.split('/')[0]!), 'bridge-watches', 'tmp'])].sort());
    for (const file of templates) assert.deepEqual(readFileSync(join(workspace, file)), file === 'README.md'
      ? Buffer.from(renderHarnessReferences(readFileSync(join(project, 'workspace-template', file), 'utf8')))
      : readFileSync(join(project, 'workspace-template', file)));
    assert.deepEqual(parseTargetRegistry(JSON.parse(readFileSync(join(workspace, 'bridge-computers/registry.json'), 'utf8').replace(/^\uFEFF/, ''))), []);
    assert.deepEqual(parseCapabilityRegistry(JSON.parse(readFileSync(join(workspace, 'bridge-capabilities/registry.json'), 'utf8'))), []);
    assert.deepEqual(readdirSync(join(workspace, 'tmp')), []);
    assert.deepEqual(readdirSync(join(workspace, 'bridge-watches')), []);
    assert.equal(existsSync(join(workspace, '.local')), false);
    assert.ok(readFileSync(join(workspace, 'README.md'), 'utf8').trim());
    assert.deepEqual(JSON.parse(readFileSync(join(workspace, 'bridge-agent-presets/private/profiles.json'), 'utf8')), { version: 1, profiles: [] });
    assert.deepEqual(JSON.parse(readFileSync(join(workspace, 'bridge-agent-presets/private/credentials.json'), 'utf8')), { version: 1, credentials: {} });
    assert.equal(existsSync(join(workspace, 'AGENTS.md')), false, 'New skeleton has only README, MEMORY and platform Markdown.');
    assert.match(readFileSync(join(workspace, 'MEMORY.md'), 'utf8'), /README\.md/);
  } finally { cleanup(); }
});

test('workspace initializer preserves edited files byte for byte and adds only missing templates on repeated runs', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const workspace = join(root, '已有 工作区');
    mkdirSync(workspace);
    const custom = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('用户工作习惯\r\n保留原样\r\n')]);
    writeFileSync(join(workspace, 'README.md'), custom);
    mkdirSync(join(workspace, 'bridge-capabilities'));
    const capabilities = Buffer.from('{\r\n  \"version\": 1, \"capabilities\": [], \"note\": \"用户维护\"\r\n}\r\n');
    writeFileSync(join(workspace, 'bridge-capabilities/registry.json'), capabilities);
    writeFileSync(join(workspace, 'private.txt'), 'existing unrelated context');
    mkdirSync(join(workspace, 'tmp'), { recursive: true });
    writeFileSync(join(workspace, 'tmp', 'keep.txt'), 'unfinished task evidence');
    mkdirSync(join(workspace, 'bridge-registry', 'channels', 'lark'), { recursive: true });
    writeFileSync(join(workspace, 'bridge-registry', 'channels', 'lark', 'README.md'), custom);
    const privateRoot = join(workspace, 'bridge-agent-presets', 'private'); mkdirSync(privateRoot, { recursive: true });
    const privateConfig = Buffer.from('{\r\n  "version": 1, "profiles": [], "note": "保留用户配置"\r\n}\r\n');
    const credentials = Buffer.from('{\r\n  "version": 1, "credentials": {"fixture": {"apiKey": "fixture-only"}}\r\n}\r\n');
    writeFileSync(join(privateRoot, 'profiles.json'), privateConfig); writeFileSync(join(privateRoot, 'credentials.json'), credentials);
    requireSuccess(run(workspace, root));
    assert.deepEqual(readFileSync(join(privateRoot, 'profiles.json')), privateConfig);
    assert.deepEqual(readFileSync(join(privateRoot, 'credentials.json')), credentials);
    const before = new Map([...templates, 'private.txt'].map(file => [file, readFileSync(join(workspace, file))]));
    requireSuccess(run(workspace, root));
    assert.deepEqual(readFileSync(join(workspace, 'README.md')), custom);
    assert.deepEqual(readFileSync(join(workspace, 'bridge-capabilities/registry.json')), capabilities);
    assert.deepEqual(readFileSync(join(workspace, 'bridge-registry', 'channels', 'lark', 'README.md')), custom);
    assert.equal(readFileSync(join(workspace, 'tmp', 'keep.txt'), 'utf8'), 'unfinished task evidence');
    for (const [file, bytes] of before) assert.deepEqual(readFileSync(join(workspace, file)), bytes);
  } finally { cleanup(); }
});

test('workspace initializer relocates with its templates to a project path containing Chinese characters and spaces', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const relocated = join(root, '迁移项目 空格');
    mkdirSync(join(relocated, 'workspace-template'), { recursive: true });
    copyFileSync(script, join(relocated, 'init-workspace.ps1'));
    mkdirSync(join(relocated, 'harness'));
    const customFollowup = '迁移后的提示词表仍是生成 README 的唯一正文来源。';
    writeFileSync(join(relocated, 'harness/prompts.toml'), readFileSync(join(project, 'harness/prompts.toml'), 'utf8')
      .replace(harnessText('workspace.proactive_followup'), customFollowup));
    for (const file of templates) {
      const destination = join(relocated, 'workspace-template', file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(project, 'workspace-template', file), destination);
    }
    assert.ok(!existsSync(join(relocated, '.local')));
    assert.ok(!existsSync(join(relocated, 'node_modules')));
    const workspace = join(root, '目标 工作区');
    requireSuccess(run(workspace, root, join(relocated, 'init-workspace.ps1')));
    assert.deepEqual(readFileSync(join(workspace, 'README.md')), readFileSync(join(relocated, 'workspace-template', 'README.md')));
    assert.ok(readFileSync(join(workspace, 'README.md'), 'utf8').includes('{{include:bridge/tool-index}}'));
    assert.ok(!readFileSync(join(workspace, 'README.md'), 'utf8').includes('{{harness.'));
    assert.deepEqual(parseTargetRegistry(JSON.parse(readFileSync(join(workspace, 'bridge-computers/registry.json'), 'utf8').replace(/^\uFEFF/, ''))), []);
  } finally { cleanup(); }
});

test('workspace initializer rejects relative paths, drive/share roots and a file used as the workspace', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const file = join(root, 'existing-file.txt'); writeFileSync(file, 'keep');
    const rootPath = resolve(root).slice(0, 3);
    for (const path of ['relative-workspace', '\\root-relative-workspace', 'C:drive-relative-workspace', rootPath,
      rootPath + '.', rootPath + 'never-created\\..', '\\\\server\\share', '\\\\server\\share\\never-created\\..', file]) {
      const result = run(path, root);
      assert.equal(result.error, undefined, result.error?.message);
      assert.notEqual(result.status, 0, `Expected rejection: ${path}\n${result.stdout}${result.stderr}`);
    }
    assert.deepEqual(readdirSync(root), ['existing-file.txt']);
    assert.equal(readFileSync(file, 'utf8'), 'keep');
  } finally { cleanup(); }
});

test('workspace initializer fails before copying templates when a destination filename is already a directory', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const workspace = join(root, 'collision'); mkdirSync(join(workspace, 'bridge-computers/registry.json'), { recursive: true });
    const result = run(workspace, root);
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readdirSync(workspace), ['bridge-computers']);
    assert.deepEqual(readdirSync(join(workspace, 'bridge-computers')), ['registry.json']);
  } finally { cleanup(); }
});


test('平台文档父路径被文件占用时，在复制任何模板前失败', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const workspace = join(root, '平台目录碰撞'); mkdirSync(workspace);
    writeFileSync(join(workspace, 'bridge-registry'), '用户已有文件');
    const result = run(workspace, root);
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readdirSync(workspace), ['bridge-registry']);
    assert.equal(readFileSync(join(workspace, 'bridge-registry'), 'utf8'), '用户已有文件');
  } finally { cleanup(); }
});

test('平台文档目标被目录占用时，不生成其他模板', windowsOnly, () => {
  const { root, cleanup } = fixture();
  try {
    const workspace = join(root, '平台文件碰撞');
    mkdirSync(join(workspace, 'bridge-registry', 'channels', 'lark', 'README.md'), { recursive: true });
    const result = run(workspace, root);
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readdirSync(workspace), ['bridge-registry']);
    assert.deepEqual(readdirSync(join(workspace, 'bridge-registry')), ['channels']);
  } finally { cleanup(); }
});


test('临时及交付目录路径被文件占用时提前失败，不生成部分骨架', windowsOnly, () => {
  for (const collision of ['tmp','bridge-watches']) {
    const { root, cleanup } = fixture();
    try {
      const workspace = join(root, '运行目录碰撞');
      mkdirSync(dirname(join(workspace, collision)), { recursive: true });
      writeFileSync(join(workspace, collision), '用户文件');
      const result = run(workspace, root);
      assert.equal(result.error, undefined, result.error?.message);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(readdirSync(workspace), [collision]);
      assert.equal(readFileSync(join(workspace, collision), 'utf8'), '用户文件');
    } finally { cleanup(); }
  }
});


test('legacy root registries require migration before any skeleton is generated', windowsOnly, () => {
  for (const legacy of ['agents.json', 'agents.example.json', 'capabilities.json', 'capabilities.example.json']) {
    const { root, cleanup } = fixture();
    try {
      const workspace = join(root, 'legacy'); mkdirSync(workspace);
      writeFileSync(join(workspace, legacy), 'user registration must survive');
      const result = run(workspace, root);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(readdirSync(workspace), [legacy]);
      assert.equal(readFileSync(join(workspace, legacy), 'utf8'), 'user registration must survive');
    } finally { cleanup(); }
  }
});

test('预设私有目录或配置文件名发生碰撞时，生成前失败并保留原有资料', windowsOnly, () => {
  for (const collision of ['bridge-agent-presets/private', 'bridge-agent-presets/private/credentials.json']) {
    const { root, cleanup } = fixture();
    try {
      const workspace = join(root, '预设目录碰撞'), destination = join(workspace, collision);
      mkdirSync(dirname(destination), { recursive: true });
      if (collision.endsWith('.json')) mkdirSync(destination); else writeFileSync(destination, '用户已有资料');
      const result = run(workspace, root);
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.equal(existsSync(join(workspace, 'README.md')), false);
      assert.equal(existsSync(join(workspace, 'bridge-agent-presets', 'registry.json')), false);
      if (!collision.endsWith('.json')) assert.equal(readFileSync(destination, 'utf8'), '用户已有资料');
    } finally { cleanup(); }
  }
});
