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
 *   2. SOURCE: every child_process call site matches one of exactly three
 *      function + command + argument forms: spawnSync `git --no-optional-locks
 *      status ...`, spawnSync `rtk gain -p -f json`, or spawn of Node
 *      re-running the same script with `--rtk-refresh` (the local rtk
 *      refresh). Its options are an object literal with only plain keys
 *      (cwd, encoding, timeout, windowsHide, maxBuffer, detached, stdio): no
 *      shell, argv0, env or spread. Anything else (`git fetch`, `node -e`)
 *      fails. This is a pattern check of the source text, not a proof about
 *      every possible program.
 *   3. RUNTIME: every example payload renders with a preload that makes any
 *      network module, fetch(), or a child_process call outside those forms
 *      (same function, arguments and option keys; the refresh may only re-run
 *      the script that is running) throw and be recorded. Zero recorded
 *      attempts is the pass condition. It covers the paths those example
 *      renders take.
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

/**
 * Normalise a source fragment for comparison: drop whitespace OUTSIDE string
 * literals only, turn a "..." literal with no ' inside into '...', and drop a
 * trailing comma before `]`. String contents are kept byte for byte, so
 * 'sta tus' never equals 'status'. Template literals are kept as written and
 * so never match an allowed form.
 */
function norm(s) {
  s = s || '';
  let out = '', quote = null, body = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') { body += c + (s[++i] || ''); continue; }
      if (c === quote) {
        out += quote === '"' && !body.includes("'") ? `'${body}'` : quote + body + quote;
        quote = null; body = '';
        continue;
      }
      body += c;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (/\s/.test(c)) continue;
    out += c;
  }
  if (quote) out += quote + body;   // unterminated: keep, it cannot match
  return out.replace(/,\]$/, ']');
}

// Option keys a spawn site may pass. Anything else (shell, argv0, env, a
// ...spread that could carry them) fails: those can change what really runs.
const ALLOWED_OPTION_KEYS = new Set(['cwd', 'encoding', 'timeout', 'windowsHide', 'maxBuffer', 'detached', 'stdio']);

/** Index of the bracket that closes the one at s[open], or -1. */
function closeIndex(s, open) {
  let depth = 0, quote = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * Keys of an object-literal source fragment, or null when the fragment is not
 * exactly one object literal (`{a:1} && {shell:1}` is not one).
 */
function literalKeys(frag) {
  const t = (frag || '').trim();
  if (!t.startsWith('{') || closeIndex(t, 0) !== t.length - 1) return null;
  return callArgs(t, 0).filter(Boolean).map((e) => {
    if (e.startsWith('...')) return '...';
    const m = /^(['"]?)([A-Za-z_$][\w$]*)\1\s*(:|$)/.exec(e);
    return m ? m[2] : '?';
  });
}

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
  // Optional calls (`spawnSync?.(...)`) count too. The options argument must
  // be an object literal whose keys are all in ALLOWED_OPTION_KEYS.
  const spawns = [...code.matchAll(/(\.?)\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*(?:\?\.\s*)?\(/g)]
    .filter((m) => !(m[1] === '.' && m[2] === 'exec'))
    .map((m) => {
      const a = callArgs(code, m.index + m[0].length - 1);
      const keys = literalKeys(a[2]);
      const badOpts = a.length > 3 || !keys || keys.some((k) => !ALLOWED_OPTION_KEYS.has(k));
      return { fn: m[2], target: norm(a[0]), args: norm(a[1]), badOpts, opts: norm(a[2]) };
    });
  const badSpawn = spawns.filter((s) => s.badOpts || !ALLOWED_SPAWN.some((a) => a.fn === s.fn && a.target === s.target && a.args === s.args));
  if (badSpawn.length) {
    fail(`${name}: spawns ${badSpawn.map((s) => `${s.fn}(${s.target}, ${s.args || '<no args>'}${s.badOpts ? `, options ${s.opts || '<none>'}` : ''})`).join('; ')}`);
  }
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
const OPTION_KEYS = ${JSON.stringify([...ALLOWED_OPTION_KEYS])};
const SELF = process.execPath;
// The script this process is running: a refresh may only re-run itself.
const MAIN = process.argv[1] ? path.resolve(process.argv[1]) : '';
const record = (what) => { try { fs.appendFileSync(LOG, what + '\\n'); } catch {} };
const same = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
function allowed(fn, cmd, args, opts, extra) {
  if (extra) return false;
  if (opts !== undefined && (opts === null || typeof opts !== 'object' ||
      Object.keys(opts).some((k) => !OPTION_KEYS.includes(k)))) return false;
  if (fn === 'spawnSync' && cmd === 'git') return same(args, GIT_ARGS);
  if (fn === 'spawnSync' && cmd === 'rtk') return same(args, RTK_ARGS);
  if (fn === 'spawn' && cmd === SELF) {
    return SCRIPTS.includes(MAIN) && Array.isArray(args) && args.length === 2 &&
      path.resolve(String(args[0])) === MAIN && FLAGS.includes(args[1]);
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
      mod[fn] = function (cmd, args, opts, ...extra) {
        const c = String(cmd);
        if (!allowed(fn, c, args, opts, extra.length > 0)) {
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
