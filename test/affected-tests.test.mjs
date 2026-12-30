import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'affected-tests.mjs');
const fx = (n) => path.join(HERE, 'fixtures', n);

function run(repo, ...args) {
  const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--json', ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* usage errors print no JSON */ }
  return { code: r.status, json, stderr: r.stderr };
}

const names = (j) => j.selected.map((s) => s.test).sort();

test('unity: type narrowing selects the fixture that mentions the changed type', () => {
  const r = run(fx('unity'), '--files', 'Assets/Core/Widget.cs');
  assert.equal(r.code, 0);
  assert.deepEqual(names(r.json), ['Game.Tests.WidgetTests']);
  assert.deepEqual(r.json.unmatched, []);
});

test('unity: GUID references resolve (Tests -> Game -> Core)', () => {
  const r = run(fx('unity'), '--files', 'Assets/Game/Hero.cs');
  assert.equal(r.code, 0);
  assert.equal(r.json.selected.length, 1);
  assert.equal(r.json.selected[0].kind, 'assembly');
  assert.equal(r.json.selected[0].test, 'Tests');
});

test('unity: assembly-only fallback when no test mentions the type', () => {
  const r = run(fx('unity'), '--files', 'Assets/Core/Other.cs');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.selected.map((s) => [s.test, s.kind]), [['Tests', 'assembly']]);
  assert.match(r.json.selected[0].reasons[0], /assembly-only/);
});

test('unity: a changed test file selects its own fixture', () => {
  const r = run(fx('unity'), '--files', 'Assets/Tests/WidgetTests.cs');
  assert.deepEqual(names(r.json), ['Game.Tests.WidgetTests']);
});

test('unity: source in an assembly no test reaches is unmatched -> exit 1', () => {
  const r = run(fx('unity'), '--files', 'Assets/Isolated/Alone.cs');
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.unmatched, ['Assets/Isolated/Alone.cs']);
});

test('unity: map edge merges with provider output', () => {
  const r = run(fx('unity'), '--files', 'Assets/Data/rules.json', 'Assets/Core/Widget.cs');
  assert.equal(r.code, 0);
  assert.deepEqual(names(r.json), ['Game.Tests.DataTests', 'Game.Tests.WidgetTests']);
});

test('unity: ignored files select nothing and exit 0', () => {
  const r = run(fx('unity'), '--files', 'Assets/Notes.md');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.selected, []);
  assert.deepEqual(r.json.ignored, ['Assets/Notes.md']);
});

test('unity: run command is rendered with the selection', () => {
  const r = run(fx('unity'), '--files', 'Assets/Core/Widget.cs');
  assert.deepEqual(r.json.runs[0].args, ['-File', 'run.ps1', '-Fixture', 'Game.Tests.WidgetTests']);
});

test('dotnet: ProjectReference closure + type narrowing, filter per test project', () => {
  const r = run(fx('dotnet'), '--files', 'src/Lib/Calc.cs');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.selected.map((s) => [s.project, s.test]), [['tests/Lib.Tests/Lib.Tests.csproj', 'Lib.Tests.CalcTests']]);
  assert.deepEqual(r.json.runs[0].args, ['test', 'tests/Lib.Tests/Lib.Tests.csproj', '--filter', 'FullyQualifiedName~Lib.Tests.CalcTests']);
});

test('dotnet: unreferenced-by-tests project is unmatched', () => {
  const r = run(fx('dotnet'), '--files', 'src/App/Program.cs');
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.unmatched, ['src/App/Program.cs']);
});

test('dotnet: assembly-only fallback names the test project', () => {
  const r = run(fx('dotnet'), '--files', 'src/Lib/Misc.cs');
  assert.deepEqual(r.json.selected.map((s) => [s.test, s.kind]), [['Lib.Tests', 'assembly']]);
});

test('js: reverse import closure reaches the test', () => {
  const r = run(fx('js'), '--files', 'src/a.js');
  assert.equal(r.code, 0);
  assert.deepEqual(names(r.json), ['test/b.test.js']);
});

test('js: a deleted file still selects its importers', () => {
  const r = run(fx('js'), '--files', 'src/gone.js');
  assert.equal(r.code, 0);
  assert.deepEqual(names(r.json), ['test/c.test.js']);
});

test('js: source without any test -> exit 1; --run refuses to run', () => {
  const r = run(fx('js'), '--files', 'src/lonely.js');
  assert.equal(r.code, 1);
  const r2 = run(fx('js'), '--run', '--files', 'src/lonely.js');
  assert.equal(r2.code, 1);
});

test('js: map edge and ignore', () => {
  const r = run(fx('js'), '--files', 'data/x.json', 'docs/old.md');
  assert.equal(r.code, 0);
  assert.deepEqual(names(r.json), ['test/data.test.js']);
  assert.deepEqual(r.json.ignored, ['docs/old.md']);
});

test('--files works without git; absolute paths are made relative', () => {
  const r = run(fx('js'), '--files', path.join(fx('js'), 'src', 'a.js'));
  assert.deepEqual(names(r.json), ['test/b.test.js']);
});

test('usage and config errors exit 2', () => {
  assert.equal(run(fx('js'), '--bogus').code, 2);
  assert.equal(run(fx('js'), '--staged', '--files', 'a').code, 2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-'));
  try {
    assert.equal(run(tmp, '--files', 'a.js').code, 2); // missing config
    fs.mkdirSync(path.join(tmp, '.agents'));
    fs.writeFileSync(path.join(tmp, '.agents', 'affected-tests.json'), '{ not json');
    assert.equal(run(tmp, '--files', 'a.js').code, 2);
    fs.writeFileSync(path.join(tmp, '.agents', 'affected-tests.json'), '{"providers":["nope"]}');
    assert.equal(run(tmp, '--files', 'a.js').code, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('git base mode: changed + untracked files are selected', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-git-'));
  try {
    fs.cpSync(fx('js'), tmp, { recursive: true });
    const g = (...a) => assert.equal(spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: tmp }).status, 0);
    g('init', '-q'); g('add', '.'); g('commit', '-q', '-m', 'init');
    fs.appendFileSync(path.join(tmp, 'src', 'a.js'), '\n// touched\n');
    fs.writeFileSync(path.join(tmp, 'src', 'new.js'), 'export const n = 1;');
    const r = run(tmp);
    assert.deepEqual(r.json.changed.sort(), ['src/a.js', 'src/new.js']);
    assert.deepEqual(names(r.json), ['test/b.test.js']);
    assert.deepEqual(r.json.unmatched, ['src/new.js']);
    assert.equal(r.code, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('map target "cmd: ..." becomes a run of its own and needs no run template', () => {
  const r = run(fx('js'), '--files', 'py/x.py');
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.runs, [{ command: 'python', args: ['-m', 'unittest', 'discover'] }]);
  assert.deepEqual(r.json.selected.map((s) => s.kind), ['command']);
});

test('unity: helper classes in a test file are not reported as fixtures', () => {
  const r = run(fx('unity'), '--files', 'Assets/Tests/HelperTests.cs');
  assert.deepEqual(names(r.json), ['Game.Tests.HelperTests']);
});

test('run.separate passes every test as its own argument; the examples are valid configs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-sep-'));
  try {
    fs.mkdirSync(path.join(tmp, '.agents')); fs.mkdirSync(path.join(tmp, 'src')); fs.mkdirSync(path.join(tmp, 'test'));
    fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'export const a = 1;');
    for (const n of ['one', 'two']) fs.writeFileSync(path.join(tmp, 'test', `${n}.test.js`), "import '../src/a.js';");
    fs.copyFileSync(path.join(HERE, '..', 'examples', 'javascript.json'), path.join(tmp, '.agents', 'affected-tests.json'));
    const r = run(tmp, '--files', 'src/a.js');
    assert.deepEqual(r.json.runs, [{ command: 'node', args: ['--test', 'test/one.test.js', 'test/two.test.js'] }]);
    for (const example of ['unity', 'dotnet']) {
      fs.copyFileSync(path.join(HERE, '..', 'examples', `${example}.json`), path.join(tmp, '.agents', 'affected-tests.json'));
      assert.notEqual(run(tmp, '--files', 'src/a.js').code, 2, example);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the printed command quotes arguments a shell would interpret', () => {
  const r = spawnSync(process.execPath, [CLI, '--repo', fx('dotnet'), '--files', 'src/Lib/Calc.cs', 'src/Lib/Misc.cs'], { encoding: 'utf8' });
  assert.match(r.stdout, /run: dotnet test tests\/Lib\.Tests\/Lib\.Tests\.csproj --filter FullyQualifiedName~Lib\.Tests\.CalcTests/);
});
