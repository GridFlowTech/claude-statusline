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
 *   2. SOURCE: every child process they start is `git`, `rtk`, or Node itself
 *      re-running the same script (the local rtk refresh).
 *   3. RUNTIME: every example payload renders with a preload that makes any
 *      network module, fetch() or a spawn of anything else throw and be
 *      recorded. Zero recorded attempts is the pass condition.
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
const ALLOWED_SPAWN = ['git', 'rtk', 'process.execPath'];

const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`FAIL ${msg}`); };
const ok = (msg) => console.log(`ok   ${msg}`);

/** Source with comments and string bodies blanked, so prose cannot trip a check. */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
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

  // spawn(X, ...) / spawnSync(X, ...) / exec*(X ...): X must be allowed.
  // A bare `.exec(` is RegExp.prototype.exec, not child_process, so the
  // `exec` name only counts when called unqualified (destructured import).
  const spawns = [...code.matchAll(/(\.?)\b(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(\s*([^,)]+)/g)]
    .filter((m) => !(m[1] === '.' && m[2] === 'exec'))
    .map((m) => [m[2], m[3].trim()]);
  const badSpawn = spawns.filter(([, target]) => {
    const t = target.replace(/^['"]|['"]$/g, '');
    return !ALLOWED_SPAWN.includes(t);
  });
  if (badSpawn.length) fail(`${name}: spawns ${badSpawn.map(([f, t]) => `${f}(${t})`).join(', ')}`);
  else ok(`${name}: ${spawns.length} spawn site(s), all of ${ALLOWED_SPAWN.join(' / ')}`);
}

// ---- 3: runtime check with a network trap ----------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-static-'));
const trapLog = path.join(tmp, 'trap.log');
const trap = path.join(tmp, 'trap.js');
fs.writeFileSync(trap, `
'use strict';
const fs = require('fs');
const Module = require('module');
const LOG = ${JSON.stringify(trapLog)};
const NET = ${JSON.stringify(NET_MODULES)};
const SELF = process.execPath;
const record = (what) => { try { fs.appendFileSync(LOG, what + '\\n'); } catch {} };
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  const r = String(request).replace(/^node:/, '');
  if (NET.includes(r)) { record('require ' + r); throw new Error('network module blocked: ' + r); }
  const mod = orig.apply(this, arguments);
  if (r === 'child_process' && !mod.__trapped) {
    for (const fn of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      const real = mod[fn];
      mod[fn] = function (cmd) {
        const c = String(cmd);
        if (c !== 'git' && c !== 'rtk' && c !== SELF) { record(fn + ' ' + c); throw new Error('spawn blocked: ' + c); }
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
const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, NO_COLOR: '1', NODE_OPTIONS: `--require ${trap}` };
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
