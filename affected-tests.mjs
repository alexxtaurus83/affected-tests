#!/usr/bin/env node
// Affected-test selector: changed files -> reverse dependency closure -> tests. Read-only; no project paths live here.
// Design (changed files, dependency edges, "unmatched is an error") credited to genex-desktop (MIT), see THIRD-PARTY-NOTICES.md.
// Exit codes: 0 ok, 1 a changed source file reached no test, 2 usage or config error.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'Library', 'Temp', 'obj', 'bin', 'Logs', 'UserSettings', '.vs']);
const PROVIDERS = ['map', 'unity-asmdef', 'dotnet-csproj', 'js-imports'];
const JS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const NOT_TYPES = new Set(['where', 'new', 'and', 'or', 'not']);

class UsageError extends Error {}

const need = (argv, i, flag) => {
  if (i >= argv.length) throw new UsageError(`${flag} needs a value`);
  return argv[i];
};

function parseArgs(argv) {
  const a = { json: false, run: false, cgc: false, allowUnmatched: false, staged: false, files: null, base: null, repo: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    switch (t) {
      case '--json': a.json = true; break;
      case '--run': a.run = true; break;
      case '--cgc': a.cgc = true; break;
      case '--allow-unmatched': a.allowUnmatched = true; break;
      case '--staged': a.staged = true; break;
      case '--base': a.base = need(argv, ++i, t); break;
      case '--repo': a.repo = path.resolve(need(argv, ++i, t)); break;
      case '--files':
        a.files = [];
        while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) a.files.push(argv[++i]);
        if (a.files.length === 0) throw new UsageError('--files needs at least one path');
        break;
      default: throw new UsageError(`unknown argument ${t}`);
    }
  }
  if ([a.base !== null, a.staged, a.files !== null].filter(Boolean).length > 1) throw new UsageError('use only one of --base, --staged, --files');
  return a;
}

const posix = (p) => p.replace(/\\/g, '/');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length;) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 2;
        if (g[i] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else { re += '[^/]*'; i++; }
    } else if (c === '?') { re += '[^/]'; i++; }
    else if (c === '{') {
      const j = g.indexOf('}', i);
      if (j < 0) throw new UsageError(`unbalanced { in glob ${g}`);
      re += `(?:${g.slice(i + 1, j).split(',').map(esc).join('|')})`;
      i = j + 1;
    } else { re += esc(c); i++; }
  }
  return new RegExp(`^${re}$`);
}

const compile = (globs) => globs.map(globToRe);
const matchAny = (res, f) => res.some((r) => r.test(f));

function loadConfig(repo) {
  const p = path.join(repo, '.agents', 'affected-tests.json');
  if (!fs.existsSync(p)) throw new UsageError(`missing config ${p}`);
  let c;
  try { c = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new UsageError(`bad config JSON in ${p}: ${e.message}`); }
  const known = new Set(['$schema', 'providers', 'sources', 'ignore', 'tests', 'map', 'run']);
  for (const k of Object.keys(c)) if (!known.has(k)) throw new UsageError(`unknown config key "${k}"`);
  c.providers ??= []; c.sources ??= []; c.ignore ??= []; c.tests ??= []; c.map ??= {};
  for (const k of ['providers', 'sources', 'ignore', 'tests']) if (!Array.isArray(c[k])) throw new UsageError(`config "${k}" must be an array`);
  for (const pr of c.providers) if (!PROVIDERS.includes(pr)) throw new UsageError(`unknown provider "${pr}"`);
  if (c.run && (typeof c.run.command !== 'string' || !Array.isArray(c.run.args))) throw new UsageError('config "run" needs command and args[]');
  return c;
}

function walk(root) {
  const out = [];
  const rec = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) rec(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name); }
      else out.push(rel ? `${rel}/${e.name}` : e.name);
    }
  };
  rec(root, '');
  return out;
}

function git(repo, args) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new UsageError(`git ${args.join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

const nameStatus = (out) => out.split('\n').filter(Boolean).map((l) => { const [s, ...p] = l.split('\t'); return { file: posix(p.join('\t')), deleted: s[0] === 'D' }; });

function defaultBase(repo) {
  for (const ref of ['origin/main', 'origin/master']) {
    const r = spawnSync('git', ['merge-base', 'HEAD', ref], { cwd: repo, encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return 'HEAD';
}

function changedFiles(repo, a) {
  const map = new Map();
  let base = null;
  if (a.files) {
    for (const f of a.files) {
      const rel = posix(path.isAbsolute(f) ? path.relative(repo, f) : f).replace(/^\.\//, '');
      map.set(rel, { file: rel, deleted: !fs.existsSync(path.join(repo, rel)) });
    }
  } else if (a.staged) {
    for (const e of nameStatus(git(repo, ['diff', '--cached', '--name-status', '--no-renames', '--relative']))) map.set(e.file, e);
  } else {
    base = a.base ?? defaultBase(repo);
    for (const e of nameStatus(git(repo, ['diff', '--name-status', '--no-renames', '--relative', base]))) map.set(e.file, e);
    for (const f of git(repo, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) map.set(posix(f), { file: posix(f), deleted: false });
  }
  return { base, entries: [...map.values()] };
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

export function declaredTypes(src) {
  const names = new Set();
  for (const m of stripComments(src).matchAll(/\b(?:class|struct|interface|enum|record)\s+([A-Za-z_]\w*)/g)) if (!NOT_TYPES.has(m[1])) names.add(m[1]);
  return [...names];
}

// Method-level test attributes; an optional namespace prefix is valid (`[NUnit.Framework.Test]`). Class-level attributes
// (TestFixture, TestClass) are read separately from the text right before a declaration, so they never count for the previous class.
const TEST_ATTR = /\[\s*(?:[\w.]+\.)?(?:Test|UnityTest|TestCase|TestCaseSource|Theory|Fact|TestMethod)\b/;
const FIXTURE_ATTR = /\[\s*(?:[\w.]+\.)?(?:TestFixture|TestClass)\b/;

// Fixture classes declared in a test file. A class counts when its body (up to the next class declaration) carries a test attribute,
// so helper classes (fakes, stubs) in the same file are not reported. A file without any test attribute falls back to every class.
export function fixturesIn(src) {
  const clean = stripComments(src);
  const ns = /^\s*namespace\s+([\w.]+)/m.exec(clean)?.[1];
  const decls = [];
  for (const m of clean.matchAll(/((?:(?:public|internal|private|protected|sealed|static|abstract|partial|unsafe)\s+)*)class\s+([A-Za-z_]\w*)/g)) {
    // static and abstract classes are not runnable fixtures; private or protected ones are nested helpers of an outer fixture.
    if (/\b(static|abstract|private|protected)\b/.test(m[1]) || NOT_TYPES.has(m[2])) continue;
    decls.push({ name: m[2], start: m.index, end: m.index + m[0].length });
  }
  const full = (d) => (ns ? `${ns}.${d.name}` : d.name);
  const real = decls.filter((d, i) => {
    // Attributes of this class: the text since the previous `;`, `{` or `}`.
    const boundary = Math.max(clean.lastIndexOf(';', d.start - 1), clean.lastIndexOf('{', d.start - 1), clean.lastIndexOf('}', d.start - 1));
    const before = clean.slice(boundary + 1, d.start);
    const body = clean.slice(d.end, i + 1 < decls.length ? decls[i + 1].start : clean.length);
    return FIXTURE_ATTR.test(before) || TEST_ATTR.test(body);
  });
  return (real.length ? real : decls).map(full);
}

const mentions = (src, types) => types.some((t) => new RegExp(`\\b${esc(t)}\\b`).test(src));

function makeCtx(repo, cfg, extra = {}) {
  const cache = new Map();
  const ctx = {
    repo, cfg, allFiles: walk(repo), warnings: [], selected: new Map(), ...extra,
    read(rel) {
      if (!cache.has(rel)) { try { cache.set(rel, fs.readFileSync(path.join(repo, rel), 'utf8')); } catch { cache.set(rel, null); } }
      return cache.get(rel);
    },
    select({ test, kind = 'fixture', project = null }, reason) {
      const key = `${project}|${kind}|${test}`;
      if (!ctx.selected.has(key)) ctx.selected.set(key, { test, kind, project, reasons: new Set() });
      ctx.selected.get(key).reasons.add(reason);
    },
  };
  ctx.fileSet = new Set(ctx.allFiles);
  return ctx;
}

function nearestDir(dirMap, file) {
  for (let d = path.posix.dirname(file); ; d = path.posix.dirname(d)) {
    if (dirMap.has(d)) return dirMap.get(d);
    if (d === '.' || d === '/') return null;
  }
}

function closure(start, reverse) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) for (const n of reverse.get(queue.shift()) ?? []) if (!seen.has(n)) { seen.add(n); queue.push(n); }
  return seen;
}

function narrow(ctx, changed, deleted, types, ownerTestFiles, owner, testUnits, nameOf, project) {
  let n = 0;
  for (const unit of testUnits) {
    const files = ownerTestFiles(unit).filter((f) => f !== changed);
    const hits = deleted || types.length === 0 ? [] : files.filter((f) => mentions(ctx.read(f) ?? '', types));
    if (hits.length) {
      for (const f of hits) for (const fx of fixturesIn(ctx.read(f) ?? '')) { ctx.select({ test: fx, project: project(unit) }, changed); n++; }
    } else if (!(unit === owner && ctx.ownFixtures)) {
      ctx.select({ test: nameOf(unit), kind: 'assembly', project: project(unit) }, `${changed} (assembly-only)`);
      n++;
    }
  }
  return n;
}

// ---- providers: (ctx, entry) -> number of selections made ----

function mapProvider(ctx, { file }) {
  let n = 0;
  for (const [re, targets] of ctx.mapRes) {
    if (!re.test(file)) continue;
    // A target written `cmd: <command line>` is a complete command for another runner (e.g. `cmd: python -m unittest`), not a test name.
    for (const t of targets) { ctx.select({ test: t.replace(/^cmd:\s*/, ''), kind: /^cmd:/.test(t) ? 'command' : 'map' }, file); n++; }
  }
  return n;
}

function unityModel(ctx) {
  if (ctx.unity) return ctx.unity;
  const asms = [];
  for (const f of ctx.allFiles.filter((x) => x.endsWith('.asmdef'))) {
    let j;
    try { j = JSON.parse((ctx.read(f) ?? '').replace(/^\uFEFF/, '')); } catch { ctx.warnings.push(`unreadable asmdef ${f}`); continue; }
    const guid = /guid:\s*([0-9a-f]{32})/.exec(ctx.read(`${f}.meta`) ?? '')?.[1] ?? null;
    asms.push({
      file: f, dir: path.posix.dirname(f), name: j.name, guid, refs: j.references ?? [],
      isTest: (j.defineConstraints ?? []).includes('UNITY_INCLUDE_TESTS') || (j.optionalUnityReferences ?? []).includes('TestAssemblies'),
    });
  }
  const byName = new Map(asms.map((a) => [a.name, a]));
  const byGuid = new Map(asms.filter((a) => a.guid).map((a) => [a.guid, a]));
  const byDir = new Map(asms.map((a) => [a.dir, a]));
  const reverse = new Map();
  for (const a of asms) {
    for (const r of a.refs) {
      const dep = /^GUID:/i.test(r) ? byGuid.get(r.slice(5).toLowerCase()) : byName.get(r);
      if (!dep) continue;
      if (!reverse.has(dep.name)) reverse.set(dep.name, new Set());
      reverse.get(dep.name).add(a.name);
    }
  }
  const testFiles = new Map();
  ctx.unity = {
    byName, byDir, reverse,
    files(a) {
      if (!testFiles.has(a.name)) testFiles.set(a.name, ctx.allFiles.filter((f) => f.endsWith('.cs') && nearestDir(byDir, f) === a));
      return testFiles.get(a.name);
    },
  };
  return ctx.unity;
}

function unityProvider(ctx, { file, deleted }) {
  const u = unityModel(ctx);
  let owner;
  if (file.endsWith('.asmdef')) owner = u.byDir.get(path.posix.dirname(file)) ?? null;
  else if (file.endsWith('.cs')) owner = nearestDir(u.byDir, file);
  else return 0;
  if (!owner) return 0; // Assembly-CSharp / -Editor have no test assembly that can reference them
  const src = deleted || !file.endsWith('.cs') ? '' : ctx.read(file) ?? '';
  const types = declaredTypes(src);
  const units = [...closure(owner.name, u.reverse)].map((n) => u.byName.get(n)).filter((a) => a?.isTest);
  let n = 0;
  ctx.ownFixtures = false;
  if (owner.isTest && file.endsWith('.cs') && !deleted) {
    for (const fx of fixturesIn(src)) { ctx.select({ test: fx }, file); n++; ctx.ownFixtures = true; }
  }
  return n + narrow(ctx, file, deleted, types, (a) => u.files(a), owner, units, (a) => a.name, () => null);
}

function dotnetModel(ctx) {
  if (ctx.dotnet) return ctx.dotnet;
  const projects = [];
  for (const f of ctx.allFiles.filter((x) => x.endsWith('.csproj'))) {
    const src = ctx.read(f) ?? '';
    const refs = [...src.matchAll(/<ProjectReference\s+[^>]*Include="([^"]+)"/g)].map((m) => path.posix.normalize(path.posix.join(path.posix.dirname(f), posix(m[1]))));
    projects.push({ file: f, dir: path.posix.dirname(f), name: path.posix.basename(f, '.csproj'), refs, isTest: /<IsTestProject>\s*true/i.test(src) || f.endsWith('.Tests.csproj') });
  }
  const byFile = new Map(projects.map((p) => [p.file, p]));
  const byDir = new Map(projects.map((p) => [p.dir, p]));
  const reverse = new Map();
  for (const p of projects) for (const r of p.refs) {
    if (!byFile.has(r)) continue;
    if (!reverse.has(r)) reverse.set(r, new Set());
    reverse.get(r).add(p.file);
  }
  const files = new Map();
  ctx.dotnet = {
    byFile, byDir, reverse,
    files(p) {
      if (!files.has(p.file)) files.set(p.file, ctx.allFiles.filter((f) => f.endsWith('.cs') && nearestDir(byDir, f) === p));
      return files.get(p.file);
    },
  };
  return ctx.dotnet;
}

function dotnetProvider(ctx, { file, deleted }) {
  if (!file.endsWith('.cs')) return 0;
  const d = dotnetModel(ctx);
  const owner = nearestDir(d.byDir, file);
  if (!owner) return 0;
  const src = deleted ? '' : ctx.read(file) ?? '';
  const types = declaredTypes(src);
  const units = [...closure(owner.file, d.reverse)].map((f) => d.byFile.get(f)).filter((p) => p?.isTest);
  let n = 0;
  ctx.ownFixtures = false;
  if (owner.isTest && !deleted) for (const fx of fixturesIn(src)) { ctx.select({ test: fx, project: owner.file }, file); n++; ctx.ownFixtures = true; }
  return n + narrow(ctx, file, deleted, types, (p) => d.files(p), owner, units, (p) => p.name, (p) => p.file);
}

function jsModel(ctx) {
  if (ctx.js) return ctx.js;
  const own = compile([...ctx.cfg.sources, ...ctx.cfg.tests]);
  const nodes = ctx.allFiles.filter((f) => JS_EXT.includes(path.posix.extname(f)) && matchAny(own, f));
  const reverse = new Map();
  const known = new Set(nodes);
  for (const e of ctx.changed) known.add(e.file);
  const resolve = (from, spec) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    const stem = base.replace(/\.(m|c)?jsx?$/, '');
    const cands = [base, ...JS_EXT.map((e) => base + e), ...JS_EXT.map((e) => `${base}/index${e}`), ...JS_EXT.map((e) => stem + e)];
    return cands.find((c) => known.has(c)) ?? null;
  };
  const re = /(?:\bimport\s+(?:[^'"()]*?\bfrom\s*)?|\bexport\s+[^'"()]*?\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const f of nodes) {
    for (const m of (ctx.read(f) ?? '').matchAll(re)) {
      const t = resolve(f, m[1]);
      if (!t) continue;
      if (!reverse.has(t)) reverse.set(t, new Set());
      reverse.get(t).add(f);
    }
  }
  ctx.js = { reverse, testRes: compile(ctx.cfg.tests) };
  return ctx.js;
}

function jsProvider(ctx, { file }) {
  if (!JS_EXT.includes(path.posix.extname(file))) return 0;
  const j = jsModel(ctx);
  let n = 0;
  for (const f of closure(file, j.reverse)) if (matchAny(j.testRes, f)) { ctx.select({ test: f, kind: 'file' }, file); n++; }
  return n;
}

const PROVIDER_FNS = { map: mapProvider, 'unity-asmdef': unityProvider, 'dotnet-csproj': dotnetProvider, 'js-imports': jsProvider };

function cgcCallers(ctx, entries, repo) {
  const testRes = compile(ctx.cfg.tests);
  for (const e of entries) {
    if (!e.file.endsWith('.cs') || e.deleted) continue;
    for (const name of declaredTypes(ctx.read(e.file) ?? '')) {
      const r = spawnSync('cgc', ['analyze', 'callers', name], { cwd: repo, encoding: 'utf8', timeout: 60000 });
      if (r.status !== 0) { ctx.warnings.push(`cgc callers ${name} failed: ${(r.stderr || r.error?.message || '').trim().split('\n')[0]}`); continue; }
      for (const m of r.stdout.matchAll(/[\w:./\\-]+\.cs/g)) {
        const rel = posix(path.isAbsolute(m[0]) ? path.relative(repo, m[0]) : m[0]);
        if (matchAny(testRes, rel)) ctx.select({ test: rel, kind: 'file' }, `${e.file} (cgc:${name})`);
      }
    }
  }
}

function render(cfg, selected) {
  const groups = new Map();
  const runs = [];
  for (const s of selected) {
    if (s.kind === 'command') {
      // A `cmd:` map target is already a complete command line; it does not need a `run` template.
      const [command, ...args] = s.test.split(/\s+/);
      if (!runs.some((r) => r.command === command && r.args.join(' ') === args.join(' '))) runs.push({ command, args });
      continue;
    }
    const k = s.project ?? '';
    if (!groups.has(k)) groups.set(k, { project: s.project, names: [], assemblies: [] });
    (s.kind === 'assembly' ? groups.get(k).assemblies : groups.get(k).names).push(s.test);
  }
  if (!cfg.run) return runs;
  // With `separate`, an argument that is just `{selection}` becomes one argument per test (`node --test a.js b.js`).
  const fill = (args, tests, project) => args.flatMap((x) => (cfg.run.separate && x === '{selection}'
    ? tests
    : [x.replaceAll('{selection}', tests.join(cfg.run.join ?? ',')).replaceAll('{project}', project ?? '')]));
  for (const g of groups.values()) {
    if (g.names.length) runs.push({ command: cfg.run.command, args: fill(cfg.run.args, g.names.map((n) => (cfg.run.prefix ?? '') + n), g.project) });
    if (g.assemblies.length) {
      if (cfg.run.assemblyArgs) runs.push({ command: cfg.run.command, args: fill(cfg.run.assemblyArgs, g.assemblies, g.project) });
      else runs.push({ command: cfg.run.command, args: fill(cfg.run.args, g.assemblies, g.project), note: 'no run.assemblyArgs: assembly names used as filter' });
    }
  }
  return runs;
}

export function select(repo, args) {
  const t0 = Date.now();
  const cfg = loadConfig(repo);
  const { base, entries } = changedFiles(repo, args);
  const ctx = makeCtx(repo, cfg, { changed: entries });
  ctx.mapRes = Object.entries(cfg.map).map(([g, t]) => [globToRe(g), Array.isArray(t) ? t : [t]]);
  const [ignoreRes, sourceRes, testRes] = [compile(cfg.ignore), compile(cfg.sources), compile(cfg.tests)];
  const ignored = [], outOfScope = [], unmatched = [];
  for (const e of entries) {
    if (matchAny(ignoreRes, e.file)) { ignored.push(e.file); continue; }
    let n = 0;
    for (const p of cfg.providers) n += PROVIDER_FNS[p](ctx, e);
    const isSource = matchAny(sourceRes, e.file) || matchAny(testRes, e.file);
    if (n === 0) (isSource ? unmatched : outOfScope).push(e.file);
  }
  if (args.cgc) cgcCallers(ctx, entries, repo);
  const selected = [...ctx.selected.values()]
    .map((s) => ({ test: s.test, kind: s.kind, project: s.project, reasons: [...s.reasons].sort() }))
    .sort((x, y) => `${x.project}|${x.test}`.localeCompare(`${y.project}|${y.test}`));
  return { repo, base, changed: entries.map((e) => e.file), selected, unmatched, ignored, outOfScope, runs: render(cfg, selected), warnings: ctx.warnings, ms: Date.now() - t0 };
}

// Only for the printed command: characters a shell would interpret need quotes. `--run` starts the command without a shell.
const quote = (arg) => (/^[\w./\\:=@,+~-]+$/.test(arg) ? arg : `"${arg}"`);

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`affected-tests: ${e.message}`); process.exit(2); }
  let res;
  try { res = select(args.repo, args); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`affected-tests: ${e.message}`);
    process.exit(2);
  }
  if (args.json) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(`changed ${res.changed.length}, selected ${res.selected.length}, unmatched ${res.unmatched.length}, ignored ${res.ignored.length} (${res.ms} ms)`);
    for (const s of res.selected) console.log(`  ${s.project ? `${s.project} :: ` : ''}${s.test}  <- ${s.reasons.join(', ')}`);
    for (const u of res.unmatched) console.log(`  UNMATCHED ${u}`);
    for (const r of res.runs) console.log(`  run: ${[r.command, ...r.args].map(quote).join(' ')}`);
    for (const w of res.warnings) console.log(`  warning: ${w}`);
  }
  if (args.run) {
    if (res.unmatched.length && !args.allowUnmatched) { console.error('affected-tests: not running, unmatched changes (add a test, a map edge or --allow-unmatched)'); process.exit(1); }
    for (const r of res.runs) {
      const p = spawnSync(r.command, r.args, { cwd: args.repo, stdio: 'inherit' });
      if (p.status !== 0) process.exit(p.status ?? 1);
    }
  }
  process.exit(res.unmatched.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
