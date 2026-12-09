#!/usr/bin/env node
'use strict';
/* ============================================================================
 * verify-static.js -- reviewer check for the static build
 * ----------------------------------------------------------------------------
 *   node scripts/verify-static.js [CHECKOUT_DIR]
 *
 * Proves, for the files a user installs (statusline.js, subagent-statusline.js):
 *
 *   1. SOURCE: they require only fs / path / os / child_process, never a
 *      network module (http, https, http2, net, tls, dgram, dns), and contain
 *      no fetch(), WebSocket or XMLHttpRequest call.
 *   2. SOURCE: every child process they start is one of exactly three
 *      command + argument forms: `git --no-optional-locks status ...`,
 *      `rtk gain -p -f json`, or Node re-running the same script with
 *      `--rtk-refresh` (the local rtk refresh). Any other command, or the
 *      same command with other arguments (`git fetch`, `node -e ...`), fails.
 *   3. RUNTIME: every example payload renders with a preload that makes any
 *      network module, fetch(), or a spawn outside those three forms throw
 *      and be recorded. Zero recorded attempts is the pass condition.
 *
 * It then prints the sha256 of each file, for `install.js --sha256`.
 * Exit 0 = all checks passed, 1 = at least one failed (each failure printed).
 * No dependencies, no network.
 * ========================================================================== */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// Optional first argument: a different checkout to verify (used for red proofs).
const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..');
const FILES = ['statusline.js', 'subagent-statusline.js'];
const ALLOWED_MODULES = new Set(['fs', 'path', 'os', 'child_process']);
const NET_MODULES = ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns'];

// The only argument vectors a child process may get. Shared by the source and
// the runtime layer, so the two cannot drift apart.
const GIT_ARGS = ['--no-optional-locks', 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'];
const RTK_ARGS = ['gain', '-p', '-f', 'json'];
const REFRESH_FLAGS = ['--rtk-refresh'];
const lit = (a) => `[${a.map((s) => `'${s}'`).join(',')}]`;
// Source forms, compared after whitespace is removed and quotes are unified.
const ALLOWED_SPAWN = [
  { fn: 'spawnSync', target: "'git'", args: lit(GIT_ARGS) },
  { fn: 'spawnSync', target: "'rtk'", args: lit(RTK_ARGS) },
  { fn: 'spawn', target: 'process.execPath', args: '[__filename,flag]' },
];

const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`FAIL ${msg}`); };
const ok = (msg) => console.log(`ok   ${msg}`);

/** Source with comments blanked, so prose cannot trip a check. */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
}

/**
 * Split the argument list of a call whose `(` is at code[open] into top-level
 * argument strings. Strings and nested brackets are respected.
 */
function callArgs(code, open) {
  const args = [];
  let depth = 0, cur = '', quote = null;
  for (let i = open + 1; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      cur += c;
      if (c === '\\') { cur += code[++i] || ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; cur += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) { if (cur.trim()) args.push(cur.trim()); return args; }
      depth--;
    }
    if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  return args;
}

const norm = (s) => (s || '').replace(/\s+/g, '').replace(/"/g, "'").replace(/,\]$/, ']');

// ---- 1 + 2: source checks --------------------------------------------------
for (const name of FILES) {
  const src = fs.readFileSync(path.join(ROOT, name), 'utf8');
  const code = codeOnly(src);

  const mods = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1].replace(/^node:/, ''));
  const bad = mods.filter((m) => !ALLOWED_MODULES.has(m));
  if (bad.length) fail(`${name}: requires ${[...new Set(bad)].join(', ')}`);
  else ok(`${name}: requires only ${[...new Set(mods)].sort().join(', ')}`);

  const dyn = /require\(\s*[^'"\s)]/.test(code) || /\bimport\s*\(/.test(code);
  if (dyn) fail(`${name}: dynamic require()/import() found`);
  else ok(`${name}: no dynamic require()/import()`);

  const netCalls = [/\bfetch\s*\(/, /\bWebSocket\b/, /\bXMLHttpRequest\b/].filter((re) => re.test(code));
  if (netCalls.length) fail(`${name}: network call pattern ${netCalls.map(String).join(' ')}`);
  else ok(`${name}: no fetch / WebSocket / XMLHttpRequest`);

  // spawn(X, ARGS) / spawnSync(X, ARGS) / exec*(X ...) / fork(X ...): the
  // (function, X, ARGS) triple must be one of ALLOWED_SPAWN exactly.
  // A bare `.exec(` is RegExp.prototype.exec, not child_process, so the
  // `exec` name only counts when called unqualified (destructured import).
  const spawns = [...code.matchAll(/(\.?)\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/g)]
    .filter((m) => !(m[1] === '.' && m[2] === 'exec'))
    .map((m) => {
      const a = callArgs(code, m.index + m[0].length - 1);
      return { fn: m[2], target: norm(a[0]), args: norm(a[1]) };
    });
  const badSpawn = spawns.filter((s) => !ALLOWED_SPAWN.some((a) => a.fn === s.fn && a.target === s.target && a.args === s.args));
  if (badSpawn.length) fail(`${name}: spawns ${badSpawn.map((s) => `${s.fn}(${s.target}, ${s.args || '<no args>'})`).join('; ')}`);
  else ok(`${name}: ${spawns.length} spawn site(s), all git status / rtk gain / same-script refresh`);

  // The refresh child's flag is a variable at the spawn site: every caller of
  // spawnDebounced must pass a literal, allowed flag.
  const debounced = [...code.matchAll(/\bspawnDebounced\s*\(/g)]
    .map((m) => callArgs(code, m.index + m[0].length - 1))
    .filter((a) => a.length && !/^job$/.test(a[0]));   // skip the definition
  const badFlag = debounced.filter((a) => !REFRESH_FLAGS.some((f) => norm(a[2]) === `'${f}'`));
  if (badFlag.length) fail(`${name}: spawnDebounced with flag ${badFlag.map((a) => a[2]).join(', ')}`);
  else if (debounced.length) ok(`${name}: ${debounced.length} refresh spawn(s), flag ${REFRESH_FLAGS.join(' / ')}`);
}

// ---- 3: runtime check with a network trap ----------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-static-'));
const trapLog = path.join(tmp, 'trap.log');
const trap = path.join(tmp, 'trap.js');
fs.writeFileSync(trap, `
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');
const LOG = ${JSON.stringify(trapLog)};
const NET = ${JSON.stringify(NET_MODULES)};
const GIT_ARGS = ${JSON.stringify(GIT_ARGS)};
const RTK_ARGS = ${JSON.stringify(RTK_ARGS)};
const FLAGS = ${JSON.stringify(REFRESH_FLAGS)};
const SCRIPTS = ${JSON.stringify(FILES.map((f) => path.join(ROOT, f)))};
const SELF = process.execPath;
const record = (what) => { try { fs.appendFileSync(LOG, what + '\\n'); } catch {} };
const same = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
function allowed(fn, cmd, args) {
  // exec / execSync / fork take a shell string or a module: never used.
  if (!['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(fn)) return false;
  if (cmd === 'git') return same(args, GIT_ARGS);
  if (cmd === 'rtk') return same(args, RTK_ARGS);
  if (cmd === SELF) {
    return Array.isArray(args) && args.length === 2 &&
      SCRIPTS.includes(path.resolve(String(args[0]))) && FLAGS.includes(args[1]);
  }
  return false;
}
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  const r = String(request).replace(/^node:/, '');
  if (NET.includes(r)) { record('require ' + r); throw new Error('network module blocked: ' + r); }
  const mod = orig.apply(this, arguments);
  if (r === 'child_process' && !mod.__trapped) {
    for (const fn of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      const real = mod[fn];
      mod[fn] = function (cmd, args) {
        const c = String(cmd);
        if (!allowed(fn, c, args)) {
          const shown = Array.isArray(args) ? args.join(' ') : '';
          record(fn + ' ' + c + (shown ? ' ' + shown : ''));
          throw new Error('spawn blocked: ' + c);
        }
        return real.apply(this, arguments);
      };
    }
    mod.__trapped = true;
  }
  return mod;
};
globalThis.fetch = function () { record('fetch'); throw new Error('fetch blocked'); };
`);

const cfg = path.join(tmp, 'claude');
fs.mkdirSync(cfg);
// Quoted the same way as the test suite's probe (test/run.js networkProbe):
// NODE_OPTIONS is split on spaces, so an unquoted temp path with a space in it
// would load the wrong file.
const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, NO_COLOR: '1', NODE_OPTIONS: `--require ${JSON.stringify(trap)}` };
const examples = path.join(ROOT, 'examples');
const runs = [
  ['statusline.js', 'payload.json'],
  ['statusline.js', 'payload-api.json'],
  ['statusline.js', 'payload-minimal.json'],
  ['subagent-statusline.js', 'subagent-payload.json'],
];
for (const [script, payload] of runs) {
  const p = path.join(examples, payload);
  if (!fs.existsSync(p)) { fail(`runtime: example ${payload} missing`); continue; }
  const res = spawnSync(process.execPath, [path.join(ROOT, script)], {
    input: fs.readFileSync(p, 'utf8'), encoding: 'utf8', env, cwd: ROOT, timeout: 15000,
  });
  if (res.status !== 0 || !(res.stdout || '').trim()) {
    fail(`runtime: ${script} < ${payload} exit ${res.status}, ${(res.stdout || '').length} bytes out ${(res.stderr || '').trim().slice(0, 200)}`);
  } else {
    ok(`runtime: ${script} < ${payload} rendered ${res.stdout.trim().split('\n').length} line(s)`);
  }
}
// Detached children (rtk refresh) may still be running: give them a moment.
spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1500)']);
const attempts = fs.existsSync(trapLog) ? fs.readFileSync(trapLog, 'utf8').trim() : '';
if (attempts) fail(`runtime: blocked attempts:\n${attempts}`);
else ok('runtime: 0 network / foreign-spawn attempts across all renders');
fs.rmSync(tmp, { recursive: true, force: true });

// ---- hashes ------------------------------------------------------------------
console.log('\nsha256 (for install.js --sha256):');
for (const name of FILES) {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, name), 'utf8'), 'utf8').digest('hex');
  console.log(`  --sha256 ${name}=${h}`);
}

console.log(failures.length ? `\n${failures.length} check(s) FAILED` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
