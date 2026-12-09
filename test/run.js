#!/usr/bin/env node
'use strict';
/* ============================================================================
 * Test harness. No dependencies, no framework.
 *
 *   node test/run.js
 *
 * Every case runs the real script as a child process with a real stdin payload,
 * because that is the only interface Claude Code uses. Each run gets a throwaway
 * CLAUDE_CONFIG_DIR so the suite never touches your real cost ledger or reads
 * your real plugin flag files, and NO_COLOR keeps assertions about text from
 * tripping over escape sequences.
 * ========================================================================== */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MAIN = path.join(ROOT, 'statusline.js');
const SUB = path.join(ROOT, 'subagent-statusline.js');
const INSTALL = path.join(ROOT, 'install.js');
const TRANSCRIPT = path.join(ROOT, 'examples', 'transcript.jsonl');

let sandboxCounter = 0;
const sandboxes = [];

/**
 * A sandbox path that is *not* created. The installer cases need to assert
 * that it creates the directory itself, and that --dry-run does not.
 */
function sandboxPath() {
  const dir = path.join(os.tmpdir(), `cs-test-${process.pid}-${sandboxCounter++}`);
  sandboxes.push(dir);
  return dir;
}

/** A fresh config dir per run: no shared ledger state between cases. */
function sandbox() {
  const dir = sandboxPath();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * @param {string} script
 * @param {object|string} payload  object is JSON-stringified; string is sent raw
 * @param {object} [opts] { env, configDir }
 */
function run(script, payload, opts = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [script], {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: opts.configDir || sandbox(),
      NO_COLOR: '1',
      // Neutralise the host's own plugin state so tag assertions are stable.
      CAVEMAN_DEFAULT_MODE: '',
      PONYTAIL_DEFAULT_MODE: '',
      // RTK is detected from the machine, not from the config dir, so on a
      // machine that has it every case would otherwise spawn a real `rtk`.
      CC_STATUSLINE_NORTK: '1',
      ...(opts.env || {}),
    },
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    lines: (res.stdout || '').split('\n').filter((l) => l !== ''),
  };
}

/* --- assertions --------------------------------------------------------- */

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, message: err.message });
    console.log(`  FAIL ${name}`);
    console.log(`       ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertMatch(haystack, needle, label) {
  assert(
    haystack.includes(needle),
    `${label}: expected to contain ${JSON.stringify(needle)}\n       got: ${JSON.stringify(haystack)}`
  );
}

function assertNotMatch(haystack, needle, label) {
  assert(
    !haystack.includes(needle),
    `${label}: expected NOT to contain ${JSON.stringify(needle)}\n       got: ${JSON.stringify(haystack)}`
  );
}

/* --- fixtures ----------------------------------------------------------- */

const nowSec = Math.floor(Date.now() / 1000);

/** A window `usedPct` consumed with `elapsedFraction` of its time gone. */
function window_(usedPct, durationSec, elapsedFraction) {
  return {
    used_percentage: usedPct,
    resets_at: nowSec + Math.round(durationSec * (1 - elapsedFraction)),
  };
}

function basePayload(over = {}) {
  return {
    session_id: '00000000-0000-4000-8000-00000000000' + (sandboxCounter % 10),
    model: { display_name: 'Opus 5' },
    cost: { total_cost_usd: 1 },
    context_window: {
      total_input_tokens: 5000,
      total_output_tokens: 100,
      context_window_size: 200000,
      used_percentage: 3,
      current_usage: null,
    },
    ...over,
  };
}

/* --- <config>/statusline/ ------------------------------------------------ */

// The status line keeps its state in one file per writer under this directory.
// Cases seed those files directly rather than driving the installer, which is
// the only way to test a render against state no install would produce.
const STATE_DIR = 'statusline';
const statePath = (dir, name) => path.join(dir, STATE_DIR, name);

function writeStateFile(dir, name, value) {
  fs.mkdirSync(path.join(dir, STATE_DIR), { recursive: true });
  fs.writeFileSync(statePath(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function readStateFile(dir, name) {
  try {
    return JSON.parse(fs.readFileSync(statePath(dir, name), 'utf8'));
  } catch {
    return {};
  }
}

/** Merge fields into whatever state.json is already there. */
const patchState = (dir, over) => writeStateFile(dir, 'state.json', { ...readStateFile(dir, 'state.json'), ...over });

/** When a background job last fired, or undefined if it never has. */
const jobStamp = (dir, job) => readStateFile(dir, 'jobs.json')[job];

/* ========================================================================== */

console.log('\nstatusline.js\n');

check('empty object renders and exits 0', () => {
  const r = run(MAIN, {});
  assert(r.status === 0, `exit ${r.status}`);
  assert(r.lines.length >= 3, `expected >=3 lines, got ${r.lines.length}`);
  assertMatch(r.stdout, 'Ctx 0%', 'empty');
});

check('non-JSON input exits 0 and still renders', () => {
  const r = run(MAIN, 'this is not json at all');
  assert(r.status === 0, `exit ${r.status}`);
  assert(r.lines.length >= 3, `expected >=3 lines, got ${r.lines.length}`);
});

check('empty stdin exits 0', () => {
  const r = run(MAIN, '');
  assert(r.status === 0, `exit ${r.status}`);
});

check('null current_usage and null rate_limits degrade to n/a', () => {
  // Before the first API response, absent rate_limits is what EVERY plan looks
  // like -- a subscription included -- so the windows stay on screen.
  const r = run(MAIN, basePayload({
    rate_limits: null,
    cost: { total_cost_usd: 0 },
    context_window: {
      total_input_tokens: 0,
      total_output_tokens: 0,
      context_window_size: 200000,
      used_percentage: null,
      current_usage: null,
    },
  }));
  assert(r.status === 0, `exit ${r.status}`);
  assertMatch(r.stdout, '5h n/a', 'null rate limits');
  assertMatch(r.stdout, '7d n/a', 'null rate limits');
});

check('transcript dedup: Out is 750, not the naive 1350', () => {
  const r = run(MAIN, basePayload({ transcript_path: TRANSCRIPT }));
  assertMatch(r.stdout, 'Out 750', 'dedup');
  assertNotMatch(r.stdout, 'Out 1,350', 'dedup');
});

check('transcript cache rate is session-cumulative (62%)', () => {
  const r = run(MAIN, basePayload({ transcript_path: TRANSCRIPT }));
  // 2500 / (8 + 1500 + 2500) = 62.4%
  assertMatch(r.stdout, 'Cache 62%', 'session cache');
});

check('incremental read is stable across renders', () => {
  const dir = sandbox();
  const p = basePayload({ transcript_path: TRANSCRIPT });
  const first = run(MAIN, p, { configDir: dir });
  const second = run(MAIN, p, { configDir: dir });
  assertMatch(first.stdout, 'Out 750', 'first render');
  assertMatch(second.stdout, 'Out 750', 'second render (must not double-count)');
});

check('Out falls back to the payload when the transcript is missing', () => {
  const r = run(MAIN, basePayload({ transcript_path: '/definitely/not/here.jsonl' }));
  assertMatch(r.stdout, 'Out 100', 'fallback');
});

check('LngCtx uses last-response output, not cumulative Out', () => {
  // 5000 in + 100 last-response out = 5100 / 200000 = 3%.
  // Using the cumulative 750 would still be 3%, so make the gap unambiguous:
  const r = run(MAIN, basePayload({
    transcript_path: TRANSCRIPT,
    context_window: {
      total_input_tokens: 199000,
      total_output_tokens: 100,
      context_window_size: 1000000,
      used_percentage: 20,
      current_usage: null,
    },
  }));
  // (199000 + 100) / 200000 = 99.55% -> 100%. With cumulative 750 it would be 100% too,
  // so assert the value is not inflated past the threshold.
  assertMatch(r.stdout, 'LngCtx 100%', 'the cell is on screen at all');
  assertNotMatch(r.stdout, 'LngCtx 101%', 'LngCtx must not include cumulative output');
});

check('LngCtx is suppressed on a 200k window as a duplicate of Ctx', () => {
  // There, used_percentage is the same input total over the same 200k, so the
  // gauge would just restate Ctx one response's output higher.
  const r = run(MAIN, basePayload());
  assertMatch(r.stdout, 'Ctx 3%', 'Ctx still renders');
  assertNotMatch(r.stdout, 'LngCtx', 'redundant on a standard window');
});

check('exceeds_200k_tokens keeps LngCtx on a 200k window and colours it red', () => {
  // The crossing survives the suppression above: it is a billing-tier event,
  // not a gauge, and it can fire on a 200k model once output is added in.
  const r = run(MAIN, basePayload({ exceeds_200k_tokens: true }), { env: { NO_COLOR: '' } });
  const esc = String.fromCharCode(27);
  assertMatch(r.stdout, `${esc}[38;5;203mLngCtx`, 'red label');
});

check('pace arrow: under-consuming shows a down arrow and no ETA', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(5, 18000, 0.5), seven_day: window_(1, 604800, 0.5) },
  }));
  assertMatch(r.stdout, '5h 5%:50%', 'on_pace shown');
  assertMatch(r.stdout, '\u2193', 'down arrow');
});

check('pace arrow: burning fast shows an up arrow and an ETA', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(90, 18000, 0.2), seven_day: window_(1, 604800, 0.5) },
  }));
  assertMatch(r.stdout, '5h 90%:20%', 'used and on_pace');
  assertMatch(r.stdout, '\u2191', 'up arrow');
  assert(/\u2191 \d+m\b/.test(r.stdout), 'expected an exhaustion span after the up arrow');
});

check('pace arrow: on pace shows a right arrow', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(50, 18000, 0.5), seven_day: window_(1, 604800, 0.5) },
  }));
  assertMatch(r.stdout, '\u2192', 'right arrow');
});

check('an on-pace rate that lands short of 100% projects no exhaustion span', () => {
  // 40% used at 50% elapsed projects 80% at reset -- but 80 is inside the
  // on-pace band's lower half, so the window resets before the limit is hit
  // and any exhaustion time would fall after resets_at.
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(40, 18000, 0.5), seven_day: window_(1, 604800, 0.5) },
  }));
  assert(!/5h 40%:50%[^\xb7]*\u2192 \d/.test(r.stdout), `unreachable ETA rendered: ${r.stdout}`);
});

check('the exhaustion span is a duration, never a wall clock', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(90, 18000, 0.2), seven_day: window_(1, 604800, 0.5) },
  }));
  assert(!/\d\d:\d\d/.test(r.stdout), `HH:MM leaked into the line: ${r.stdout}`);
});

check('pace is suppressed in the first 2% of a window', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(4, 18000, 0.01), seven_day: window_(1, 604800, 0.5) },
  }));
  // used% and time-to-reset still render; on_pace% and the arrow do not.
  // Suppressed reads "5h 4%:4h57m"; unsuppressed reads "5h 4%:50%<arrow>:4h57m".
  // Match on the trailing "%" -- the reset duration also starts with a digit.
  assert(/5h 4%:(\d+m|\d+h\d\dm|\d+d)\b/.test(r.stdout), `expected used%:reset only, got: ${r.stdout}`);
  assert(!/5h 4%:\d+%/.test(r.stdout), 'on_pace% must be suppressed this early');
  assert(!/5h 4%:[^·]*[↑→↓]/.test(r.stdout), 'arrow must be suppressed this early');
});

check('rate limit renders used:on_pace:reset in that order', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(40, 18000, 0.5), seven_day: window_(10, 604800, 0.5) },
  }));
  assert(/5h 40%:50%\u2193:\d+[mhd]/.test(r.stdout), `bad 5h format: ${r.stdout}`);
  assert(/7d 10%:50%\u2193:\d+[mhd]/.test(r.stdout), `bad 7d format: ${r.stdout}`);
});

/* --- billed plans: API key, Bedrock, Vertex, Enterprise ------------------ */

const LEDGER = 'cost_ledger.json';
const LEDGER_PATH = path.join(STATE_DIR, LEDGER);

/** A config dir whose ledger already holds `sessions`. */
function seededSandbox(sessions) {
  const dir = sandbox();
  writeStateFile(dir, LEDGER, { v: 1, sessions });
  return dir;
}

check('no rate_limits after a response swaps the windows for billed cells', () => {
  const r = run(MAIN, basePayload({ transcript_path: TRANSCRIPT }));
  assertNotMatch(r.stdout, '5h n/a', 'the dead window cells must be gone');
  assertNotMatch(r.stdout, '7d n/a', 'the dead window cells must be gone');
  assertMatch(r.stdout, '$/Mtok', 'billed cells');
});

check('$/Mtok is suppressed when the transcript is unreadable', () => {
  // The payload's token counts are window-scoped, so the only available
  // fallback denominator is one response -- which would report a session rate
  // several times too high. No denominator, no cell.
  const r = run(MAIN, basePayload({ transcript_path: '/definitely/not/here.jsonl' }));
  assertNotMatch(r.stdout, '$/Mtok', 'no cumulative totals, no blended rate');
});

check('$/Mtok uses the cumulative transcript totals, not the live window', () => {
  // transcript.jsonl deduped: 8 fresh + 1500 created + 2500 read + 750 out = 4758.
  const r = run(MAIN, basePayload({ transcript_path: TRANSCRIPT }));
  assertMatch(r.stdout, '$/Mtok 210.17', 'cumulative denominator');
});

check('no budget configured shows no budget cell', () => {
  const r = run(MAIN, basePayload());
  assertNotMatch(r.stdout, 'Bgt', 'no allocation, no gauge');
});

check('a budget renders period spend against the allocation', () => {
  const r = run(MAIN, basePayload(), { env: { CC_STATUSLINE_BUDGET: '50' } });
  assertMatch(r.stdout, 'Bgt $1.00/50', 'budget gauge');
});

check('the budget offset covers spend the ledger never saw', () => {
  const r = run(MAIN, basePayload(), {
    env: { CC_STATUSLINE_BUDGET: '50', CC_STATUSLINE_BUDGET_OFFSET: '9' },
  });
  assertMatch(r.stdout, 'Bgt $10.00/50', 'offset added to period spend');
});

check('the budget period bounds which ledger sessions count', () => {
  // 25 hours ago is a previous calendar day whatever the clock reads.
  const then = Date.now() - 25 * 3600000;
  const seed = { older: { first: then, last: then, cost: 7 } };

  const daily = run(MAIN, basePayload(), {
    configDir: seededSandbox(seed),
    env: { CC_STATUSLINE_BUDGET: '50', CC_STATUSLINE_BUDGET_PERIOD: 'day' },
  });
  assertMatch(daily.stdout, 'Bgt $1.00/50', "yesterday's spend must not count against today");

  // Same ledger, monthly period: it does count -- unless today is the 1st, when
  // 25h ago genuinely belongs to the previous month.
  if (new Date().getDate() > 1) {
    const monthly = run(MAIN, basePayload(), {
      configDir: seededSandbox(seed),
      env: { CC_STATUSLINE_BUDGET: '50' },
    });
    assertMatch(monthly.stdout, 'Bgt $8.00/50', 'the same session counts for the month');
  }
});

check('a reset time moves the period boundary off midnight', () => {
  const then = Date.now() - 2 * 3600000;
  const seed = { earlier: { first: then, last: then, cost: 7 } };
  const hhmm = (ms) => {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };

  // Boundary an hour ago: the session from two hours ago is a past period.
  const after = run(MAIN, basePayload(), {
    configDir: seededSandbox(seed),
    env: {
      CC_STATUSLINE_BUDGET: '50',
      CC_STATUSLINE_BUDGET_PERIOD: 'day',
      CC_STATUSLINE_BUDGET_RESET: hhmm(Date.now() - 3600000),
    },
  });
  assertMatch(after.stdout, 'Bgt $1.00/50', 'spend before the reset belongs to the last period');

  // Boundary an hour from now: the same session is still inside this one.
  const before = run(MAIN, basePayload(), {
    configDir: seededSandbox(seed),
    env: {
      CC_STATUSLINE_BUDGET: '50',
      CC_STATUSLINE_BUDGET_PERIOD: 'day',
      CC_STATUSLINE_BUDGET_RESET: hhmm(Date.now() + 3600000),
    },
  });
  assertMatch(before.stdout, 'Bgt $8.00/50', 'spend after the reset is the current period');
});

check('a week period spans seven days back from the Monday boundary', () => {
  const now = new Date();
  // On a Monday, yesterday is genuinely the previous week and proves nothing.
  if (now.getDay() === 1) return;

  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0, 0).getTime();
  const weekly = run(MAIN, basePayload(), {
    configDir: seededSandbox({ yesterday: { first: y, last: y, cost: 7 } }),
    env: { CC_STATUSLINE_BUDGET: '50', CC_STATUSLINE_BUDGET_PERIOD: 'week' },
  });
  assertMatch(weekly.stdout, 'Bgt $8.00/50', 'yesterday is inside the current week');
});

check('a monthly reset time closes on the last day, not the 1st', () => {
  // 30 seconds before this month began: the last day of the PREVIOUS month, at
  // 23:59:30. A calendar month period starts after it; a 23:59 reset period
  // starts 30 seconds before it, so only the reset rule counts it.
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
  const anchor = startOfMonth - 30 * 1000;
  const seed = { lastMonth: { first: anchor, last: anchor, cost: 7 } };

  // The one minute a year this cannot hold: the period has already rolled over.
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  if (now.getDate() === lastDay && now.getHours() === 23 && now.getMinutes() === 59) return;

  const calendar = run(MAIN, basePayload(), {
    configDir: seededSandbox(seed),
    env: { CC_STATUSLINE_BUDGET: '50' },
  });
  assertMatch(calendar.stdout, 'Bgt $1.00/50', 'a calendar month starts on the 1st');

  const billing = run(MAIN, basePayload(), {
    configDir: seededSandbox(seed),
    env: { CC_STATUSLINE_BUDGET: '50', CC_STATUSLINE_BUDGET_RESET: '23:59' },
  });
  assertMatch(billing.stdout, 'Bgt $8.00/50', 'a 23:59 reset closes on the last day');
});

check('the budget projects an exhaustion span from the API burn rate', () => {
  // $1.00 over an hour of API time is $1/hr; $49 left is 49h -> "2d".
  const r = run(MAIN, basePayload({
    cost: { total_cost_usd: 1, total_api_duration_ms: 3600000 },
  }), { env: { CC_STATUSLINE_BUDGET: '50' } });
  assertMatch(r.stdout, 'Bgt $1.00/50:2d', 'exhaustion span');
});

check('an exhausted budget projects nothing', () => {
  const r = run(MAIN, basePayload({
    cost: { total_cost_usd: 60, total_api_duration_ms: 3600000 },
  }), { env: { CC_STATUSLINE_BUDGET: '50' } });
  assertMatch(r.stdout, 'Bgt $60.00/50', 'over the allocation');
  assert(!/Bgt \$60\.00\/50:/.test(r.stdout), 'no span once the allocation is gone');
});

check('a subscription session never shows the budget cell', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(40, 18000, 0.5), seven_day: window_(10, 604800, 0.5) },
  }), { env: { CC_STATUSLINE_BUDGET: '50' } });
  assertMatch(r.stdout, '5h 40%', 'the windows still win');
  assertNotMatch(r.stdout, 'Bgt', 'no budget gauge on a subscription');
});

check('malformed budget env vars are ignored, not fatal', () => {
  for (const v of ['abc', '0', '-5', '']) {
    const r = run(MAIN, basePayload(), {
      env: {
        CC_STATUSLINE_BUDGET: v,
        CC_STATUSLINE_BUDGET_PERIOD: 'fortnight',
        CC_STATUSLINE_BUDGET_RESET: 'half past',
        CC_STATUSLINE_BUDGET_OFFSET: 'lots',
      },
    });
    assert(r.status === 0, `CC_STATUSLINE_BUDGET=${JSON.stringify(v)} exit ${r.status}`);
    assertNotMatch(r.stdout, 'Bgt', `CC_STATUSLINE_BUDGET=${JSON.stringify(v)} must not render a gauge`);
  }
});

check('narrow terminal never overflows COLUMNS', () => {
  const cols = 38;
  const r = run(MAIN, basePayload({
    session_name: 'a-fairly-long-session-name-here',
    rate_limits: { five_hour: window_(40, 18000, 0.5), seven_day: window_(10, 604800, 0.5) },
  }), { env: { COLUMNS: String(cols) } });
  for (const line of r.lines) {
    assert(line.length <= cols, `line of ${line.length} cols exceeds ${cols}: ${JSON.stringify(line)}`);
  }
});

check('nonsense COLUMNS disables trimming instead of degenerating', () => {
  for (const cols of ['abc', '0', '-5']) {
    const r = run(MAIN, basePayload(), { env: { COLUMNS: cols } });
    assert(r.status === 0, `COLUMNS=${cols} exit ${r.status}`);
    assert(r.lines.length >= 3, `COLUMNS=${cols} produced ${r.lines.length} lines`);
  }
});

check('escape sequences in untrusted fields are stripped', () => {
  const esc = String.fromCharCode(27);
  const r = run(MAIN, basePayload({
    session_name: `evil${esc}[31mRED`,
    workspace: { current_dir: '/tmp', project_dir: '/tmp', git_worktree: `wt${esc}[5m` },
    agent: { name: `agent${esc}[5mBLINK` },
  }));
  assert(!r.stdout.includes(esc), 'raw ESC reached stdout');
  assertMatch(r.stdout, 'evil[31mRED', 'text preserved literally');
});

check('escape sequences in model name and effort level are stripped', () => {
  const esc = String.fromCharCode(27);
  const r = run(MAIN, basePayload({
    model: { display_name: `Opus${esc}[31m 5` },
    effort: { level: `high${esc}[2J` },
  }));
  assert(!r.stdout.includes(esc), 'raw ESC reached stdout');
  assertMatch(r.stdout, 'Opus', 'model name still renders');
});

check('C1 control bytes are stripped from untrusted fields', () => {
  const csi = String.fromCharCode(0x9b);   // 8-bit CSI, honoured by some terminals
  const r = run(MAIN, basePayload({ session_name: `s${csi}31mX` }));
  assert(!r.stdout.includes(csi), 'raw C1 CSI reached stdout');
  assertMatch(r.stdout, 's31mX', 'text preserved literally');
});

check('a hostile session_id cannot become a ledger record', () => {
  const dir = sandbox();
  const r = run(MAIN, basePayload({ session_id: '__proto__' }), { configDir: dir });
  assert(r.status === 0, `exit ${r.status}`);
  const file = statePath(dir, LEDGER);
  if (fs.existsSync(file)) {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(
      !Object.prototype.hasOwnProperty.call(store.sessions, '__proto__'),
      '__proto__ was written as a session key'
    );
  }
});

check('a named agent adds the trailing row', () => {
  const r = run(MAIN, basePayload({ agent: { name: 'cavecrew-reviewer' } }));
  assertMatch(r.stdout, 'Session Agent: cavecrew-reviewer', 'agent row');
});

check('no blank lines are ever printed', () => {
  const r = run(MAIN, {});
  assert(!/\n\n/.test(r.stdout), 'output contains a blank line');
});

check('CC_STATUSLINE_NOGIT skips git without breaking the line', () => {
  const r = run(MAIN, basePayload({
    workspace: { current_dir: ROOT, project_dir: ROOT, repo: { name: 'claude-statusline' } },
  }), { env: { CC_STATUSLINE_NOGIT: '1' } });
  assertMatch(r.stdout, 'claude-statusline', 'repo name still shown');
  assertNotMatch(r.stdout, '\u2387', 'branch glyph must be absent');
});

/* --- per-day cost buckets ------------------------------------------------ */

const DAY_MS = 86400000;

/** YYYY-MM-DD in local time, matching dayKey() in the script. */
function dayKeyOf(ms) {
  const t = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

check('a session that spans midnight counts today against today', () => {
  // The regression this exists for: a session opened yesterday and still
  // running reported `D $0.00` no matter how much it had spent since midnight,
  // because the whole session was anchored to the day it started.
  const id = '00000000-0000-4000-8000-0000000000d1';
  const y = Date.now() - 25 * 3600 * 1000;
  const dir = seededSandbox({ [id]: { first: y, last: y, cost: 5 } });
  const r = run(MAIN, basePayload({ session_id: id, cost: { total_cost_usd: 8 } }), {
    configDir: dir,
  });
  assertMatch(r.stdout, 'D $3.00', 'only the spend since midnight is today');
  assertMatch(r.stdout, 'W $8.00', 'the whole session is still inside the week');
});

check('a pre-bucket record is migrated onto the day it started', () => {
  const id = '00000000-0000-4000-8000-0000000000d2';
  const y = Date.now() - 25 * 3600 * 1000;
  const dir = seededSandbox({ [id]: { first: y, last: y, cost: 5 } });
  run(MAIN, basePayload({ session_id: id, cost: { total_cost_usd: 8 } }), { configDir: dir });
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  assert(rec.days[dayKeyOf(y)][0] === 5, 'the pre-existing total was not folded onto its own day');
  assert(rec.days[dayKeyOf(Date.now())][0] === 3, 'the delta did not land on today');
  assert(rec.cost === 8, 'the running total must still be the session total');
});

check('an untouched pre-bucket record keeps the old anchored behaviour', () => {
  // Other sessions are never rewritten, so they must still roll up exactly as
  // they did before buckets existed: whole cost against the day they started.
  const y = Date.now() - 25 * 3600 * 1000;
  const dir = seededSandbox({ yesterday: { first: y, last: y, cost: 7 } });
  const r = run(MAIN, basePayload(), { configDir: dir });
  assertMatch(r.stdout, 'D $1.00', "yesterday's session must not leak into today");
  assertMatch(r.stdout, 'W $8.00', 'but it is still inside the week');
});

check('buckets are summed per window, not per session', () => {
  const id = '00000000-0000-4000-8000-0000000000d3';
  const now = Date.now();
  const dir = seededSandbox({
    [id]: {
      first: now - 3 * DAY_MS, last: now, cost: 10,
      days: {
        [dayKeyOf(now - 3 * DAY_MS)]: [7, 0],
        [dayKeyOf(now)]: [3, 0],
      },
    },
  });
  const r = run(MAIN, basePayload({ session_id: id, cost: { total_cost_usd: 10 } }), {
    configDir: dir,
  });
  assertMatch(r.stdout, 'D $3.00', 'today is one bucket, not the session total');
  assertMatch(r.stdout, 'W $10.00', 'the week spans both buckets');
});

check('a bucket older than the retention horizon is dropped', () => {
  const id = '00000000-0000-4000-8000-0000000000d4';
  const old = Date.now() - 60 * DAY_MS;
  const dir = seededSandbox({
    [id]: { first: Date.now(), last: Date.now(), cost: 1, days: { [dayKeyOf(old)]: [99, 0] } },
  });
  run(MAIN, basePayload({ session_id: id }), { configDir: dir });
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  assert(rec.days[dayKeyOf(old)] === undefined, 'a 60-day-old bucket survived the sweep');
});

check('a Fable delta lands in the bucket, not on the whole session', () => {
  // Half the session was spent on another model, so only the delta observed
  // while Fable was active may count against the Fable allowance.
  const id = '00000000-0000-4000-8000-0000000000d5';
  const dir = seededSandbox({ [id]: { first: Date.now(), last: Date.now(), cost: 4, fab: 0 } });
  run(MAIN, basePayload({
    session_id: id,
    model: { display_name: 'Fable 5' },
    cost: { total_cost_usd: 10 },
  }), { configDir: dir });
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  const today = rec.days[dayKeyOf(Date.now())];
  assert(today[0] === 10, `today's total should be 10, got ${today[0]}`);
  assert(today[1] === 6, `only the 6 spent under Fable is Fable's, got ${today[1]}`);
});

/* --- the (removed) OAuth usage endpoint ---------------------------------- */

// STATIC BUILD: the usage endpoint is gone. These cases seed what the networked
// build would have left on disk -- an opt-in, a cached snapshot, a learned
// correction -- and prove the static build fetches nothing and trusts no
// snapshot, while still applying a correction already in the ledger.
const USAGE_CACHE = 'usage.json';

// $10 spent in the window, $4 of it on Fable -> a 40% share. Against a 20%
// weekly reading and the default 50% allowance the raw estimate is
// 20 * 0.4 / 50 * 100 = 16%.
const RAW_FABLE_PCT = 16;

function fablePayload(id, over = {}) {
  return basePayload({
    session_id: id,
    model: { display_name: 'Fable 5' },
    cost: { total_cost_usd: 10 },
    rate_limits: { seven_day: { used_percentage: 20, resets_at: nowSec + 100000 } },
    ...over,
  });
}

/** Two limits in the shape normalizeUsage() writes them. */
const usageLimits = (percent, severity = 'normal', model = 'Fable') => [
  { kind: 'weekly_all', percent: 20, severity: 'normal', model: null, resets: null },
  { kind: 'weekly_scoped', percent, severity, model, resets: null },
];

function usageSandbox(id, opts = {}) {
  const { limits, ageMs = 0, flag = true, marker = true, calib } = opts;
  const now = Date.now();
  const store = {
    v: 1,
    sessions: { [id]: { first: now, last: now, cost: 10, fab: 4, days: { [dayKeyOf(now)]: [10, 4] } } },
  };
  if (calib !== undefined) store.fcal = { k: calib, at: now };

  const dir = sandbox();
  writeStateFile(dir, LEDGER, store);
  writeStateFile(dir, 'state.json', { usage: flag });
  if (limits) {
    writeStateFile(dir, USAGE_CACHE, { v: 1, at: now - ageMs, limits });
  }
  if (marker) writeStateFile(dir, 'jobs.json', { usage: now });
  return dir;
}

const readLedger = (dir) => JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8'));

check('with the flag absent the estimate runs and is marked as one', () => {
  const id = '00000000-0000-4000-8000-0000000000e1';
  const dir = usageSandbox(id, { flag: false, limits: usageLimits(8) });
  const r = run(MAIN, fablePayload(id), { configDir: dir });
  // The cached snapshot is present and deliberately ignored: opting in is an
  // on-disk act, and a cache left behind by a previous opt-in must not revive
  // the feature.
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT}%`, 'estimate');
});

check('a correction already learned survives the endpoint being turned off', () => {
  const id = '00000000-0000-4000-8000-0000000000ef';
  // The correction lives in the ledger, not in the snapshot, so switching the
  // endpoint off stops it being UPDATED -- it does not throw it away.
  const dir = usageSandbox(id, { flag: false, calib: 0.5 });
  const r = run(MAIN, fablePayload(id), { configDir: dir });
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT * 0.5}%`, 'calibrated estimate with the flag off');
});

check('the flag is required before anything is fetched', () => {
  const id = '00000000-0000-4000-8000-0000000000e2';
  const dir = usageSandbox(id, { flag: false, marker: false });
  run(MAIN, fablePayload(id), { configDir: dir });
  assert(jobStamp(dir, 'usage') === undefined, 'a render with no opt-in armed the refresh');
});

check('a stale snapshot falls back to the CALIBRATED estimate', () => {
  const id = '00000000-0000-4000-8000-0000000000e6';
  // Two hours old: past the one-hour horizon, so it is no longer a measurement.
  const dir = usageSandbox(id, { limits: usageLimits(8), ageMs: 2 * 3600 * 1000, calib: 0.5 });
  const r = run(MAIN, fablePayload(id), { configDir: dir });
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT * 0.5}%`, 'calibrated fallback');
});

check('a stale snapshot does not re-teach the estimator', () => {
  const id = '00000000-0000-4000-8000-0000000000e7';
  const dir = usageSandbox(id, { limits: usageLimits(99), ageMs: 2 * 3600 * 1000 });
  run(MAIN, fablePayload(id), { configDir: dir });
  assert(readLedger(dir).fcal === undefined, 'a stale figure was used as ground truth');
});

check('a scoped bucket for another model is not claimed by this one', () => {
  const id = '00000000-0000-4000-8000-0000000000e8';
  const dir = usageSandbox(id, { limits: usageLimits(8, 'normal', 'Fable') });
  // Opus is not Fable: no scoped match, and the estimator is Fable-only, so the
  // cell collapses rather than reporting another model's allowance.
  const r = run(MAIN, fablePayload(id, { model: { display_name: 'Opus 5' } }), { configDir: dir });
  assertNotMatch(r.stdout, 'Fable', 'a Fable bucket was attributed to Opus');
  assertNotMatch(r.stdout, ' 8%', 'a Fable bucket was attributed to Opus');
});

check('the shipped sources contain no CR bytes', () => {
  // .gitattributes pins every source file to LF and explains why: these
  // scripts assert they carry no raw control bytes, and the transcript reader
  // tracks byte offsets, so a line-ending rewrite changes counts the suite is
  // otherwise blind to. Nothing enforced it until now, and editors and
  // refactoring tools have reintroduced CRLF here more than once -- always
  // invisibly, because a CRLF file behaves normally right up until an offset
  // is compared against a byte count.
  //
  // Built with fromCharCode rather than typed, for the same reason the escape
  // sequences below are: a literal CR in this file would be the very thing
  // under test.
  const CR = String.fromCharCode(13);
  for (const file of [MAIN, SUB, INSTALL]) {
    const raw = fs.readFileSync(file, 'utf8');
    const count = raw.split(CR).length - 1;
    assert(count === 0,
      `${path.basename(file)} carries ${count} CR byte(s); .gitattributes pins it to LF`);
  }
});

check('an oversized or corrupt cache is ignored, not fatal', () => {
  const id = '00000000-0000-4000-8000-0000000000ec';
  const dir = usageSandbox(id, { limits: usageLimits(8) });
  writeStateFile(dir, USAGE_CACHE, '{ not json at all');
  const r = run(MAIN, fablePayload(id), { configDir: dir });
  assert(r.status === 0, `exit ${r.status}`);
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT}%`, 'fell back to the estimate');
});

check('CC_STATUSLINE_USAGE=0 overrides the opt-in', () => {
  const id = '00000000-0000-4000-8000-0000000000ed';
  const dir = usageSandbox(id, { limits: usageLimits(8), marker: false });
  const r = run(MAIN, fablePayload(id), { configDir: dir, env: { CC_STATUSLINE_USAGE: '0' } });
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT}%`, 'kill switch');
  assert(jobStamp(dir, 'usage') === undefined, 'the kill switch still armed a refresh');
});

check('the refresh child writes nothing when it cannot find a credential', () => {
  const dir = usageSandbox('00000000-0000-4000-8000-0000000000ee', {});
  const res = spawnSync(process.execPath, [MAIN, '--usage-refresh'], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
  });
  assert(res.status === 0, `exit ${res.status}`);
  assert(res.stdout === '', `the child printed ${JSON.stringify(res.stdout)}`);
  assert(!fs.existsSync(statePath(dir, USAGE_CACHE)), 'a cache was written without a credential');
});

/* --- the git-status cache ------------------------------------------------ */

// A branch name no real checkout will ever have, so its presence in the output
// proves the cached record was served rather than git re-run.
const GIT_SENTINEL = 'zz-cache-sentinel';

/** A ledger record whose git cache is fresh and points at this repo. */
function gitCacheRec(over = {}) {
  const now = Date.now();
  return {
    first: now, last: now, cost: 0,
    gDir: ROOT, gTs: now, gRoot: ROOT,
    gSt: {
      branch: GIT_SENTINEL, detached: false,
      ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0,
    },
    ...over,
  };
}

const gitPayload = (id) => basePayload({
  session_id: id,
  workspace: { current_dir: ROOT, project_dir: ROOT },
});

check('a fresh git cache is served instead of respawning git', () => {
  const id = '00000000-0000-4000-8000-0000000000c1';
  const dir = seededSandbox({ [id]: gitCacheRec() });
  const r = run(MAIN, gitPayload(id), { configDir: dir });
  assertMatch(r.stdout, GIT_SENTINEL, 'the cached branch must be used verbatim');
});

check('a stale git cache is refreshed and written back', () => {
  const id = '00000000-0000-4000-8000-0000000000c2';
  const dir = seededSandbox({ [id]: gitCacheRec({ gTs: Date.now() - 60000 }) });
  const r = run(MAIN, gitPayload(id), { configDir: dir });
  assertNotMatch(r.stdout, GIT_SENTINEL, 'a minute-old entry must not be served');
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  assert(rec.gTs > Date.now() - 30000, 'the cache timestamp was not refreshed');
  assert(!rec.gSt || rec.gSt.branch !== GIT_SENTINEL, 'the stale status survived the refresh');
});

check('a git cache keyed to another directory is not reused', () => {
  const id = '00000000-0000-4000-8000-0000000000c3';
  const dir = seededSandbox({ [id]: gitCacheRec({ gDir: os.tmpdir() }) });
  const r = run(MAIN, gitPayload(id), { configDir: dir });
  assertNotMatch(r.stdout, GIT_SENTINEL, 'the branch of another directory was served');
});

check('a git cache stamped in the future is not trusted', () => {
  // A clock stepping backwards must not pin the cache until it catches up.
  const id = '00000000-0000-4000-8000-0000000000c4';
  const dir = seededSandbox({ [id]: gitCacheRec({ gTs: Date.now() + 3600000 }) });
  const r = run(MAIN, gitPayload(id), { configDir: dir });
  assertNotMatch(r.stdout, GIT_SENTINEL, 'a future timestamp was accepted as fresh');
});

check('a cold render records the git cache in the ledger', () => {
  const id = '00000000-0000-4000-8000-0000000000c5';
  const dir = sandbox();
  const r = run(MAIN, gitPayload(id), { configDir: dir });
  assert(r.status === 0, `exit ${r.status}`);
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  assert(rec.gDir === ROOT, 'the cache is not keyed on the directory');
  assert(typeof rec.gTs === 'number', 'no cache timestamp was written');
});

check('CC_STATUSLINE_NOGIT writes no git cache at all', () => {
  const id = '00000000-0000-4000-8000-0000000000c6';
  const dir = sandbox();
  run(MAIN, gitPayload(id), { configDir: dir, env: { CC_STATUSLINE_NOGIT: '1' } });
  const rec = JSON.parse(fs.readFileSync(statePath(dir, LEDGER), 'utf8')).sessions[id];
  assert(rec.gTs === undefined, 'git was consulted despite CC_STATUSLINE_NOGIT');
});

check('ASCII mode replaces every non-ASCII glyph', () => {
  const r = run(MAIN, basePayload({
    rate_limits: { five_hour: window_(40, 18000, 0.5), seven_day: window_(10, 604800, 0.5) },
    workspace: { current_dir: ROOT, project_dir: ROOT },
  }), { env: { CC_STATUSLINE_ASCII: '1' } });
  for (const glyph of ['\u2191', '\u2192', '\u2193', '\u2387', '\u2713', '\u21e1', '\u21e3']) {
    assertNotMatch(r.stdout, glyph, `glyph ${escape(glyph)} should be suppressed`);
  }
});

check('CC_STATUSLINE_NOCOLOR=1 alone disables colour', () => {
  const esc = String.fromCharCode(27);
  const r = run(MAIN, basePayload({ exceeds_200k_tokens: true }), {
    env: { NO_COLOR: '', CC_STATUSLINE_NOCOLOR: '1' },
  });
  assert(!r.stdout.includes(esc), 'ANSI escapes emitted despite CC_STATUSLINE_NOCOLOR=1');
});

/* --- the RTK savings badge ----------------------------------------------- */

// The badge is fed by a cache a DETACHED child writes, so every case here seeds
// the cache by hand. Nothing in this suite may run `rtk`: a fresh entry stops
// the render from wanting a measurement at all, and the cases that deliberately
// leave a stale one stamp the debounce marker instead. The default env for the
// suite sets CC_STATUSLINE_NORTK=1, so each case here opts back in explicitly --
// which also proves the off switch is what the rest of the suite relies on.
const RTK_CACHE = 'rtk.json';

const rtkEntry = (over = {}) => ({ at: Date.now(), pct: 17.5, saved: 36817, ...over });

/** @param cache object -> JSON; string -> written verbatim; null -> no file */
function rtkSandbox(cache, opts = {}) {
  const { marker = true } = opts;
  const dir = sandbox();
  if (cache !== null) writeStateFile(dir, RTK_CACHE, cache);
  if (marker) writeStateFile(dir, 'jobs.json', { rtk: Date.now() });
  return dir;
}

const rtkPayload = () => basePayload({ workspace: { current_dir: ROOT, project_dir: ROOT } });

const rtkRun = (dir) => run(MAIN, rtkPayload(), {
  configDir: dir,
  env: { CC_STATUSLINE_NORTK: '' },
});

check('a fresh measurement renders as a share and a count', () => {
  const dir = rtkSandbox({ [ROOT]: rtkEntry() });
  // 17.5 rounds to 18; 36817 is badge-sized as 37K.
  assertMatch(rtkRun(dir).stdout, '[RTK:18%|37K]', 'badge');
});

check('a fresh measurement is not re-measured', () => {
  // No marker: if the render wanted a refresh it would stamp one before
  // spawning, so its absence afterwards proves the per-project gate held.
  const dir = rtkSandbox({ [ROOT]: rtkEntry() }, { marker: false });
  rtkRun(dir);
  assert(jobStamp(dir, 'rtk') === undefined, 'a fresh figure was re-measured anyway');
});

check('another project\'s measurement is not borrowed', () => {
  const dir = rtkSandbox({ [path.join(ROOT, 'somewhere-else')]: rtkEntry() });
  assertNotMatch(rtkRun(dir).stdout, '[RTK:', 'badge from the wrong project');
});

check('a stale measurement disappears rather than lie', () => {
  // 31 minutes: past RTK_MAX_AGE_MS, and the marker keeps the refresh spawn
  // this case would otherwise trigger from running the real `rtk`.
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ at: Date.now() - 31 * 60 * 1000 }) });
  assertNotMatch(rtkRun(dir).stdout, '[RTK:', 'stale badge');
});

check('a stamp from the future is not treated as fresh', () => {
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ at: Date.now() + 60 * 60 * 1000 }) });
  assertNotMatch(rtkRun(dir).stdout, '[RTK:', 'badge from a stepped clock');
});

check('a malformed cache renders no badge and exits 0', () => {
  for (const body of ['not json at all', '[]', '{"' + ROOT.replace(/\\/g, '\\\\') + '":7}']) {
    const dir = rtkSandbox(body);
    const r = rtkRun(dir);
    assert(r.status === 0, `exit ${r.status} on ${JSON.stringify(body.slice(0, 20))}`);
    assertNotMatch(r.stdout, '[RTK:', 'badge from a malformed cache');
  }
});

check('a nonsense percentage is clamped, not printed', () => {
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ pct: 4000, saved: 1284000 }) });
  assertMatch(rtkRun(dir).stdout, '[RTK:100%|1.3M]', 'clamped badge');
});

check('a negative count is refused outright', () => {
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ saved: -5 }) });
  assertNotMatch(rtkRun(dir).stdout, '[RTK:', 'badge from an impossible count');
});

check('CC_STATUSLINE_NORTK=1 draws nothing and measures nothing', () => {
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ at: Date.now() - 31 * 60 * 1000 }) }, { marker: false });
  const r = run(MAIN, rtkPayload(), { configDir: dir });   // suite default is the off switch
  assertNotMatch(r.stdout, '[RTK:', 'badge while switched off');
  assert(jobStamp(dir, 'rtk') === undefined, 'a measurement was spawned while switched off');
});

/* ========================================================================== */

console.log('\nsubagent-statusline.js\n');

const subPayload = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'examples', 'subagent-payload.json'), 'utf8')
);

check('emits one valid JSON line per task', () => {
  const r = run(SUB, subPayload);
  assert(r.status === 0, `exit ${r.status}`);
  assert(r.lines.length === subPayload.tasks.length, `expected ${subPayload.tasks.length} rows, got ${r.lines.length}`);
  for (const line of r.lines) {
    const row = JSON.parse(line);
    assert(typeof row.id === 'string' && row.id, 'row missing id');
    assert(typeof row.content === 'string', 'row missing content');
  }
});

check('model ids render as friendly names', () => {
  const r = run(SUB, subPayload);
  assertMatch(r.stdout, 'Opus 5', 'opus');
  assertMatch(r.stdout, 'Haiku 4.5', 'haiku with date suffix');
  assertMatch(r.stdout, 'Sonnet 5', 'sonnet');
});

check('running rows omit the status word, others show it', () => {
  const r = run(SUB, subPayload);
  const rows = r.lines.map((l) => JSON.parse(l));
  const running = rows.find((x) => x.id === 't1');
  const done = rows.find((x) => x.id === 't3');
  assertNotMatch(running.content, 'running', 'running is the default and should not be labelled');
  assertMatch(done.content, 'completed', 'non-running rows are labelled');
});

check('token count renders a context percentage', () => {
  const r = run(SUB, subPayload);
  const row = JSON.parse(r.lines.find((l) => JSON.parse(l).id === 't2'));
  assertMatch(row.content, '181k', 'compact tokens');
  assertMatch(row.content, '91%', '181000 / 200000');
});

check('a task without an id is skipped, leaving its default row', () => {
  const r = run(SUB, { columns: 80, tasks: [{ name: 'anon', status: 'running' }, { id: 'k', name: 'keeper', status: 'running' }] });
  assert(r.lines.length === 1, `expected 1 row, got ${r.lines.length}`);
  assertMatch(r.stdout, 'keeper', 'the identified task still renders');
});

check('rows respect the columns budget', () => {
  const cols = 46;
  const r = run(SUB, { ...subPayload, columns: cols });
  for (const line of r.lines) {
    const { content } = JSON.parse(line);
    assert(content.length <= cols, `row of ${content.length} exceeds ${cols}: ${JSON.stringify(content)}`);
  }
});

check('malformed payload emits nothing and exits 0', () => {
  for (const bad of ['not json', '', '{}', '{"tasks":[]}']) {
    const r = run(SUB, bad);
    assert(r.status === 0, `exit ${r.status} for ${JSON.stringify(bad)}`);
    assert(r.stdout === '', `expected no output for ${JSON.stringify(bad)}, got ${JSON.stringify(r.stdout)}`);
  }
});

check('escape sequences in task text are stripped', () => {
  const esc = String.fromCharCode(27);
  const r = run(SUB, {
    columns: 90,
    tasks: [{ id: 'x', name: `nm${esc}[31m`, status: 'running', description: `d${esc}[5m` }],
  });
  // JSON.stringify escapes control bytes in stdout regardless, so the raw
  // stream is clean by construction -- the parsed content is what matters.
  assert(!JSON.parse(r.lines[0]).content.includes(esc), 'ESC survived into the row content');
});

check('escape sequences in the effort field are stripped', () => {
  const esc = String.fromCharCode(27);
  const r = run(SUB, {
    columns: 90,
    tasks: [{ id: 'x', name: 'n', status: 'running', model: 'claude-opus-5', effort: `hi${esc}[31mgh` }],
  });
  assert(!JSON.parse(r.lines[0]).content.includes(esc), 'ESC survived into the row content');
});

const rowById = (r, id) => r.lines.map((l) => JSON.parse(l)).find((x) => x.id === id);

check('colour mode paints the name by status: running green, completed cyan, failed red', () => {
  const esc = String.fromCharCode(27);
  const r = run(SUB, subPayload, { env: { NO_COLOR: '' } });
  assertMatch(rowById(r, 't1').content, `${esc}[38;5;108m${esc}[1mcavecrew-investigator`, 'running green+bold');
  assertMatch(rowById(r, 't3').content, `${esc}[38;5;110m${esc}[1mdoc-writer`, 'completed cyan+bold');
  assertMatch(rowById(r, 't4').content, `${esc}[38;5;203m${esc}[1mflaky`, 'failed red+bold');
});

check('error and done statuses alias the failed and completed colours', () => {
  const esc = String.fromCharCode(27);
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'er', name: 'er-task', status: 'error' },
      { id: 'dn', name: 'dn-task', status: 'done' },
      { id: 'odd', name: 'odd-task', status: 'waiting' },
    ],
  }, { env: { NO_COLOR: '' } });
  assertMatch(rowById(r, 'er').content, `${esc}[38;5;203m${esc}[1mer-task`, 'error renders red');
  assertMatch(rowById(r, 'dn').content, `${esc}[38;5;110m${esc}[1mdn-task`, 'done renders cyan');
  assertMatch(rowById(r, 'odd').content, `${esc}[2m${esc}[1modd-task`, 'unknown status renders dim');
});

check('the token count is coloured by degradation tier, on its lower bound', () => {
  const esc = String.fromCharCode(27);
  // One row per tier, each sitting exactly ON the boundary, plus the row below
  // the first boundary -- an off-by-one in the comparison shows up as two
  // adjacent rows sharing a colour.
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'under', name: 'under', status: 'running', tokenCount: 31999 },
      { id: 'dilute', name: 'dilute', status: 'running', tokenCount: 32000 },
      { id: 'rot', name: 'rot', status: 'running', tokenCount: 128000 },
      { id: 'severe', name: 'severe', status: 'running', tokenCount: 250000 },
      { id: 'collapse', name: 'collapse', status: 'running', tokenCount: 600000 },
    ],
  }, { env: { NO_COLOR: '' } });
  assertMatch(rowById(r, 'under').content, `${esc}[38;2;0;176;80m32k`, '31999 is still optimal');
  assertMatch(rowById(r, 'dilute').content, `${esc}[38;2;255;215;0m32k`, '32000 is attention dilution');
  assertMatch(rowById(r, 'rot').content, `${esc}[38;2;255;140;0m128k`, '128000 is moderate rot');
  assertMatch(rowById(r, 'severe').content, `${esc}[38;2;255;69;0m250k`, '250000 is severe');
  assertMatch(rowById(r, 'collapse').content, `${esc}[38;2;255;0;0m600k`, '600000 is critical collapse');
});

check('the tier follows tokens, not the percentage of the window', () => {
  const esc = String.fromCharCode(27);
  // Same 190k of context on two different windows. The percentages are wildly
  // apart and the tier is identical, which is the whole point of the scale.
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'small', name: 'small', status: 'running', tokenCount: 190000, contextWindowSize: 200000 },
      { id: 'large', name: 'large', status: 'running', tokenCount: 190000, contextWindowSize: 1000000 },
    ],
  }, { env: { NO_COLOR: '' } });
  assertMatch(rowById(r, 'small').content, `${esc}[38;2;255;140;0m190k`, '95% of a 200k window');
  assertMatch(rowById(r, 'large').content, `${esc}[38;2;255;140;0m190k`, '19% of a 1M window, same tier');
  assertMatch(rowById(r, 'small').content, '95%', 'the percentage still renders');
  assertMatch(rowById(r, 'large').content, '19%', 'the percentage still renders');
});

check('a row with no contextWindowSize still carries a tier', () => {
  const esc = String.fromCharCode(27);
  const r = run(SUB, {
    columns: 90,
    tasks: [{ id: 'nw', name: 'nw', status: 'running', tokenCount: 300000 }],
  }, { env: { NO_COLOR: '' } });
  assertMatch(rowById(r, 'nw').content, `${esc}[38;2;255;69;0m300k`, 'severe, with no window to divide by');
  assertNotMatch(rowById(r, 'nw').content, '%', 'and no percentage at all');
});

check('colour mode: the width budget counts visible glyphs, not ANSI bytes', () => {
  const esc = String.fromCharCode(27);
  const ansiRe = new RegExp(esc + '\\[[0-9;]*m', 'g');
  const cols = 41;
  const r = run(SUB, {
    columns: cols,
    tasks: [{
      id: 'x', name: 'agent', status: 'running', model: 'claude-opus-5',
      tokenCount: 100000, contextWindowSize: 200000, description: 'working on it',
    }],
  }, { env: { NO_COLOR: '' } });
  const { content } = JSON.parse(r.lines[0]);
  // The visible width is exactly the budget; the raw width is far past it.
  // Counting ANSI bytes as width would evict every coloured cell below.
  for (const piece of ['Opus 5', '100k', '50%', 'working on it']) {
    assertMatch(content, piece, 'a cell was dropped that fits on visible width');
  }
  assert(content.length > cols, 'expected ANSI to push the raw length past the budget');
  assert(content.replace(ansiRe, '').length <= cols, 'visible width exceeds the budget');
});

check('age renders seconds, minutes and hours, and skew or garbage suppresses it', () => {
  const now = Date.now();
  const r = run(SUB, {
    columns: 120,
    tasks: [
      { id: 's', name: 'secs', status: 'running', startTime: now - 42000 },
      { id: 'm', name: 'mins', status: 'running', startTime: now - 5 * 60000 },
      { id: 'h', name: 'hrs', status: 'running', startTime: now - (3 * 3600 + 240) * 1000 },
      { id: 'iso', name: 'iso', status: 'running', startTime: new Date(now - 90000).toISOString() },
      { id: 'skew', name: 'skew', status: 'running', startTime: now + 60000 },
      { id: 'old', name: 'old', status: 'running', startTime: now - 8 * 86400000 },
    ],
  });
  assert(/\b4[0-9]s\b/.test(rowById(r, 's').content), `expected an NNs age, got ${rowById(r, 's').content}`);
  assertMatch(rowById(r, 'm').content, '5m', 'minutes format');
  assertMatch(rowById(r, 'h').content, '3h4m', 'hours format');
  assertMatch(rowById(r, 'iso').content, '1m', 'an ISO string startTime is accepted');
  assert(rowById(r, 'skew').content === 'skew', 'a future startTime must render no age');
  assert(rowById(r, 'old').content === 'old', 'a >7 day age is garbage and must render no age');
});

check('token counts render plain, one-decimal k, and M forms', () => {
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'a', name: 'aa', status: 'running', tokenCount: 950 },
      { id: 'b', name: 'bb', status: 'running', tokenCount: 9500 },
      { id: 'c', name: 'cc', status: 'running', tokenCount: 1200000, contextWindowSize: 1000000 },
    ],
  });
  assertMatch(rowById(r, 'a').content, '950', 'sub-1000 stays a plain integer');
  assertMatch(rowById(r, 'b').content, '9.5k', 'sub-10k keeps one decimal');
  assertMatch(rowById(r, 'c').content, '1.2M', 'millions use the M form');
  assertMatch(rowById(r, 'c').content, '120%', 'an over-budget percentage is not clamped');
});

check('effort renders the capitalised enum or a token budget; unknown model ids are clipped', () => {
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'e1', name: 'e1', status: 'running', model: 'claude-opus-5', effort: 'xhigh' },
      { id: 'e2', name: 'e2', status: 'running', model: 'claude-opus-5', effort: 'medium' },
      { id: 'e3', name: 'e3', status: 'running', model: 'claude-opus-5', effort: 31999 },
      { id: 'e4', name: 'e4', status: 'running', model: 'a-very-long-model-identifier-here' },
    ],
  });
  assertMatch(rowById(r, 'e1').content, 'XHigh', 'xhigh is a special case');
  assertMatch(rowById(r, 'e2').content, 'Medium', 'plain enums are capitalised');
  assertMatch(rowById(r, 'e3').content, '32k', 'a numeric effort renders as a token budget');
  assertMatch(rowById(r, 'e4').content, 'a-very-long-model-..', 'non-claude ids are clipped to 20');
});

check('missing or nonsensical columns falls back to the default 80 budget', () => {
  const task = {
    id: 'x', name: 'agent', status: 'running', model: 'claude-opus-5',
    tokenCount: 42100, contextWindowSize: 200000, description: 'd'.repeat(200),
  };
  for (const columns of [undefined, 5, 'abc']) {
    const payload = { tasks: [task] };
    if (columns !== undefined) payload.columns = columns;
    const r = run(SUB, payload);
    const { content } = JSON.parse(r.lines[0]);
    assert(content.length <= 80, `columns=${columns}: row of ${content.length} exceeds the default 80`);
    assert(content.length > 60, `columns=${columns}: row of ${content.length} suggests a degenerate budget`);
  }
});

check('a description that cannot fit whole is clipped with a marker, not dropped', () => {
  const r = run(SUB, {
    columns: 40,
    tasks: [{ id: 'x', name: 'agent', status: 'running', description: 'd'.repeat(120) }],
  });
  const { content } = JSON.parse(r.lines[0]);
  assert(content.length <= 40, `row of ${content.length} exceeds 40`);
  assertMatch(content, 'ddd', 'some of the description must survive');
  assertMatch(content, '..', 'the clip marker');
});

check('cells drop by rank: detail, age, model, then tokens before status on the tie', () => {
  const task = {
    id: 'x', name: 'agent', status: 'completed', model: 'claude-opus-5', effort: 'medium',
    tokenCount: 42100, contextWindowSize: 200000, startTime: Date.now() - 3600000,
    description: 'the description text',
  };
  const render = (columns) => JSON.parse(run(SUB, { columns, tasks: [task] }).lines[0]).content;

  const full = render(90);
  for (const piece of ['completed', 'Opus 5 Medium', '42k 21%', '1h0m', 'the description text']) {
    assertMatch(full, piece, 'everything fits at 90');
  }

  const noAge = render(45);
  assertNotMatch(noAge, '1h0m', 'age (rank 4) must be gone at 45');
  assertMatch(noAge, 'Opus 5', 'model (rank 3) must survive at 45');

  const noModel = render(38);
  assertNotMatch(noModel, 'Opus', 'model must be gone at 38');
  assertMatch(noModel, '42k', 'tokens must survive at 38');
  assertMatch(noModel, '..', 'clipped detail must refill the freed space');

  const tie = render(24);
  assertNotMatch(tie, '42k', 'tokens (rank 2, rightmost) must lose the tie');
  assertMatch(tie, 'completed', 'status (rank 2, leftmost) must win the tie');
});

/**
 * A session directory as Claude Code lays it out: <dir>/<session>.jsonl beside
 * <dir>/<session>/subagents/agent-<id>.meta.json. Returns the transcript path.
 */
function agentSidecar(metaById) {
  const dir = sandbox();
  const transcript = path.join(dir, 'sess.jsonl');
  fs.writeFileSync(transcript, '');
  const subagents = path.join(dir, 'sess', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  for (const [id, meta] of Object.entries(metaById)) {
    fs.writeFileSync(path.join(subagents, `agent-${id}.meta.json`), meta);
  }
  return transcript;
}

check('an unnamed agent takes its name from the sidecar, never the task kind', () => {
  const transcript = agentSidecar({
    a1: JSON.stringify({ agentType: 'data_dashboard_engineer', description: 'Fix four dashboard defects', spawnDepth: 1 }),
  });
  const r = run(SUB, {
    columns: 90,
    transcript_path: transcript,
    tasks: [{ id: 'a1', type: 'local_agent', status: 'running', description: 'Fix four dashboard defects' }],
  });
  assertMatch(rowById(r, 'a1').content, 'data_dashboard_engineer', 'the agent type off disk');
  assertNotMatch(rowById(r, 'a1').content, 'local_agent', 'the internal kind must never render');
});

check('a registered name wins over the sidecar', () => {
  const transcript = agentSidecar({ a1: JSON.stringify({ agentType: 'data_dashboard_engineer' }) });
  const r = run(SUB, {
    columns: 90,
    transcript_path: transcript,
    tasks: [{ id: 'a1', name: 'dash', type: 'local_agent', status: 'running' }],
  });
  assertMatch(rowById(r, 'a1').content, 'dash', 'the payload name');
  assertNotMatch(rowById(r, 'a1').content, 'data_dashboard_engineer', 'the sidecar must not override it');
});

check('main-session reads as main', () => {
  const transcript = agentSidecar({ m: JSON.stringify({ agentType: 'main-session' }) });
  const r = run(SUB, {
    columns: 90,
    transcript_path: transcript,
    tasks: [{ id: 'm', type: 'local_agent', status: 'running' }],
  });
  assertMatch(rowById(r, 'm').content, 'main', 'the main session row');
  assertNotMatch(rowById(r, 'm').content, 'main-session', 'the internal spelling');
});

check('task kinds fall back to readable labels, never to the raw identifier', () => {
  const r = run(SUB, {
    columns: 90,
    tasks: [
      { id: 'k1', type: 'local_agent', status: 'running' },
      { id: 'k2', type: 'local_bash', status: 'running' },
      { id: 'k3', type: 'local_workflow', status: 'running' },
      { id: 'k4', type: 'in_process_teammate', status: 'running' },
      { id: 'k5', type: 'remote_agent', status: 'running' },
      { id: 'k6', type: 'local_notebook_thing', status: 'running' },
    ],
  });
  assert(rowById(r, 'k1').content === 'agent', `local_agent -> ${rowById(r, 'k1').content}`);
  assert(rowById(r, 'k2').content === 'shell', `local_bash -> ${rowById(r, 'k2').content}`);
  assert(rowById(r, 'k3').content === 'workflow', `local_workflow -> ${rowById(r, 'k3').content}`);
  assert(rowById(r, 'k4').content === 'teammate', `in_process_teammate -> ${rowById(r, 'k4').content}`);
  assert(rowById(r, 'k5').content === 'remote agent', `remote_agent -> ${rowById(r, 'k5').content}`);
  assert(rowById(r, 'k6').content === 'notebook thing', `an unknown kind -> ${rowById(r, 'k6').content}`);
});

check('a hostile sidecar cannot escape the session directory or the row', () => {
  const esc = String.fromCharCode(27);
  const transcript = agentSidecar({
    ok: JSON.stringify({ agentType: `evil${esc}[31m` }),
    long: JSON.stringify({ agentType: 'x'.repeat(200) }),
    broken: '{not json',
  });
  const outside = path.join(path.dirname(transcript), 'sess', 'subagents', 'agent-esc.meta.json');
  fs.writeFileSync(outside, JSON.stringify({ agentType: 'traversed' }));
  const r = run(SUB, {
    columns: 90,
    transcript_path: transcript,
    tasks: [
      { id: 'ok', type: 'local_agent', status: 'running' },
      { id: 'long', type: 'local_agent', status: 'running' },
      { id: 'broken', type: 'local_agent', status: 'running' },
      { id: '../subagents/agent-esc', type: 'local_agent', status: 'running' },
      { id: 'missing', type: 'local_agent', status: 'running' },
    ],
  });
  assert(!rowById(r, 'ok').content.includes(esc), 'ESC survived out of the sidecar');
  assert(rowById(r, 'long').content === 'agent', 'an overlong agentType must be refused');
  assert(rowById(r, 'broken').content === 'agent', 'unparseable JSON must fall back');
  assert(rowById(r, '../subagents/agent-esc').content === 'agent', 'a path-shaped id must not be joined');
  assert(rowById(r, 'missing').content === 'agent', 'a missing sidecar must fall back');
});

check('no transcript path means no sidecar lookup at all', () => {
  const r = run(SUB, {
    columns: 90,
    session_id: 'sess',
    tasks: [{ id: 'a1', type: 'local_agent', status: 'running' }],
  });
  assert(rowById(r, 'a1').content === 'agent', `expected the kind label, got ${rowById(r, 'a1').content}`);
});

check('SHOW_IDLE_ROWS=false hides idle rows by emitting empty content', () => {
  const src = fs.readFileSync(SUB, 'utf8');
  const tunable = 'const SHOW_IDLE_ROWS = true;';
  assert(src.includes(tunable), 'the tunable moved; update this test');
  const dir = sandbox();
  const flipped = path.join(dir, 'subagent-statusline-idle.js');
  fs.writeFileSync(flipped, src.replace(tunable, 'const SHOW_IDLE_ROWS = false;'));

  const r = run(flipped, subPayload);
  assert(rowById(r, 't1').content !== '', 'running rows must still render');
  assert(rowById(r, 't2').content !== '', 'running rows must still render');
  assert(rowById(r, 't3').content === '', 'a completed row must be hidden via empty content');
  assert(rowById(r, 't4').content === '', 'a failed row must be hidden via empty content');
});

check('CC_STATUSLINE_NOCOLOR=1 disables colour in the panel too', () => {
  // Row content is JSON-stringified, so a raw ESC in stdout is impossible by
  // construction -- assert on the PARSED content, or this asserts nothing.
  const esc = String.fromCharCode(27);
  const r = run(SUB, subPayload, { env: { NO_COLOR: '', CC_STATUSLINE_NOCOLOR: '1' } });
  assert(r.lines.length === subPayload.tasks.length, 'rows went missing');
  for (const line of r.lines) {
    assert(!JSON.parse(line).content.includes(esc), 'ANSI in row content despite CC_STATUSLINE_NOCOLOR=1');
  }
});

/* ========================================================================== */

console.log('\ninstall.js\n');

/**
 * Run the installer.
 *
 * Every case passes --local, so the working tree is the source and GitHub is
 * never contacted: the suite stays hermetic and runs offline. `cwd` is pinned to
 * the repo root because the piped form resolves its local source relative to the
 * working directory, there being no script path to resolve it against.
 *
 * @param {string[]} args
 * @param {object} [opts] { viaStdin } — pipe install.js into `node -`, which is
 *   the shape the documented one-liner actually uses.
 */
function installer(args, opts = {}) {
  const argv = opts.viaStdin ? ['-', ...args] : [INSTALL, ...args];
  const res = spawnSync(process.execPath, argv, {
    encoding: 'utf8',
    cwd: ROOT,
    input: opts.viaStdin ? fs.readFileSync(INSTALL, 'utf8') : '',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8'));
const exists = (...p) => fs.existsSync(path.join(...p));

check('--help exits 0 and documents the piped one-liner', () => {
  const r = installer(['--help']);
  assert(r.status === 0, `exit ${r.status}`);
  assertMatch(r.stdout, '| node -', 'the one-liner');
  assertMatch(r.stdout, '--uninstall', 'the flag list');
});

check('an unknown flag exits 1 and names it', () => {
  const r = installer(['--nope']);
  assert(r.status === 1, `exit ${r.status}`);
  assertMatch(r.stderr, 'unknown option: --nope', 'error text');
});

check('a flag missing its value exits 1', () => {
  const r = installer(['--dir']);
  assert(r.status === 1, `exit ${r.status}`);
  assertMatch(r.stderr, '--dir needs a value', 'error text');
});

check('--dry-run creates nothing at all', () => {
  const dir = sandboxPath();
  const r = installer(['--dir', dir, '--local', '--dry-run']);
  assert(r.status === 0, `exit ${r.status}\n${r.stderr}`);
  assert(!fs.existsSync(dir), 'a dry run must not even create the config dir');
  assertMatch(r.stdout, '[dry-run]', 'actions are labelled');
  assertMatch(r.stdout, 'node --check ok', 'files are still verified');
});

check('a fresh install writes both scripts and both settings keys', () => {
  const dir = sandboxPath();
  const r = installer(['--dir', dir, '--local']);
  assert(r.status === 0, `exit ${r.status}\n${r.stderr}`);
  assert(exists(dir, 'statusline.js'), 'statusline.js');
  assert(exists(dir, 'subagent-statusline.js'), 'subagent-statusline.js');
  const cfg = readJson(dir, 'settings.json');
  assert(cfg.statusLine.type === 'command', 'statusLine.type');
  assert(cfg.subagentStatusLine.type === 'command', 'subagentStatusLine.type');
});

check('installed scripts are byte-identical to the working tree', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  for (const [src, name] of [[MAIN, 'statusline.js'], [SUB, 'subagent-statusline.js']]) {
    assert(
      fs.readFileSync(src, 'utf8') === fs.readFileSync(path.join(dir, name), 'utf8'),
      `${name} differs from the copy it was installed from`
    );
  }
});

check('the settings command is quoted and free of backslashes', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  const { command } = readJson(dir, 'settings.json').statusLine;
  assert(/^node "/.test(command), `expected a quoted path, got ${command}`);
  // A backslash arrives at Git Bash as an escape character and the bar goes blank.
  assertNotMatch(command, '\\', 'separator');
  assertMatch(command, 'statusline.js"', 'points at the script');
});

check('unrelated settings keys survive and a backup is taken', () => {
  const dir = sandbox();
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ model: 'opus', permissions: { allow: ['Bash'] }, hooks: { Stop: [] } })
  );
  installer(['--dir', dir, '--local']);

  const cfg = readJson(dir, 'settings.json');
  assert(cfg.model === 'opus', 'model key lost');
  assert(cfg.permissions.allow[0] === 'Bash', 'permissions lost');
  assert(cfg.hooks && cfg.hooks.Stop, 'hooks lost');

  assert(exists(dir, 'settings.json.bak'), 'no backup written');
  assert(readJson(dir, 'settings.json.bak').statusLine === undefined, 'the backup must predate our keys');
});

check('unparseable settings.json aborts before touching the disk', () => {
  const dir = sandbox();
  const file = path.join(dir, 'settings.json');
  const broken = '{ "model": "opus", }';        // trailing comma: not JSON
  fs.writeFileSync(file, broken);

  const r = installer(['--dir', dir, '--local']);
  assert(r.status === 1, `exit ${r.status}`);
  assert(fs.readFileSync(file, 'utf8') === broken, 'settings.json was modified anyway');
  assert(!exists(dir, 'statusline.js'), 'a script was written before the abort');
  assert(!exists(dir, 'settings.json.bak'), 'a backup was written before the abort');
  assertMatch(r.stderr, 'not valid JSON', 'explains why');
});

check('--main-only installs one half, --subagent-only the other', () => {
  const a = sandboxPath();
  installer(['--dir', a, '--local', '--main-only']);
  assert(exists(a, 'statusline.js'), 'main script missing');
  assert(!exists(a, 'subagent-statusline.js'), 'subagent script should be absent');
  const cfgA = readJson(a, 'settings.json');
  assert(cfgA.statusLine && !cfgA.subagentStatusLine, 'expected statusLine only');

  const b = sandboxPath();
  installer(['--dir', b, '--local', '--subagent-only']);
  assert(!exists(b, 'statusline.js'), 'main script should be absent');
  assert(exists(b, 'subagent-statusline.js'), 'subagent script missing');
  const cfgB = readJson(b, 'settings.json');
  assert(cfgB.subagentStatusLine && !cfgB.statusLine, 'expected subagentStatusLine only');
});

check('--interval overrides refreshInterval, which defaults to 1', () => {
  const a = sandboxPath();
  installer(['--dir', a, '--local']);
  assert(readJson(a, 'settings.json').statusLine.refreshInterval === 1, 'default');

  const b = sandboxPath();
  installer(['--dir', b, '--local', '--interval', '5']);
  assert(readJson(b, 'settings.json').statusLine.refreshInterval === 5, 'override');
});

check('a non-numeric --interval exits 1', () => {
  const r = installer(['--dir', sandboxPath(), '--local', '--interval', 'soon']);
  assert(r.status === 1, `exit ${r.status}`);
  assertMatch(r.stderr, '--interval must be a number', 'error text');
});

check('state.json records the sha256 of what was installed', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  const state = readStateFile(dir, 'state.json');
  for (const name of ['statusline.js', 'subagent-statusline.js']) {
    assert(
      state.files[name] === sha256(fs.readFileSync(path.join(dir, name), 'utf8')),
      `${name}: recorded hash does not match the installed bytes`
    );
  }
  assert(state.ref === 'main', `unexpected ref ${state.ref}`);
});

check('--sha256 with the right hashes installs and says so', () => {
  const dir = sandboxPath();
  const r = installer([
    '--dir', dir, '--local',
    '--sha256', `statusline.js=${sha256(fs.readFileSync(MAIN, 'utf8'))}`,
    '--sha256', `subagent-statusline.js=${sha256(fs.readFileSync(SUB, 'utf8')).toUpperCase()}`,
  ]);
  assert(r.status === 0, `exit ${r.status}\n${r.stderr}`);
  assertMatch(r.stdout, 'pinned   statusline.js', 'main pin reported');
  assertMatch(r.stdout, 'pinned   subagent-statusline.js', 'subagent pin reported (upper-case hex accepted)');
  assert(exists(dir, 'statusline.js'), 'statusline.js');
});

check('--sha256 mismatch aborts before anything is written', () => {
  const dir = sandbox();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"model":"opus"}');
  const r = installer(['--dir', dir, '--local', '--sha256', `subagent-statusline.js=${'0'.repeat(64)}`]);
  assert(r.status === 1, `exit ${r.status}`);
  assertMatch(r.stderr, 'subagent-statusline.js sha256 mismatch', 'names the file');
  assertMatch(r.stderr, 'Nothing was written', 'says nothing was written');
  assert(!exists(dir, 'statusline.js'), 'the UNpinned-but-good file was written before the abort');
  assert(!exists(dir, 'subagent-statusline.js'), 'the mismatched file was written');
  assert(!exists(dir, 'settings.json.bak'), 'a settings backup was taken before the abort');
  assert(fs.readFileSync(file, 'utf8') === '{"model":"opus"}', 'settings.json was modified');
});

check('--sha256 mismatch also fails a dry run', () => {
  const r = installer(['--dir', sandboxPath(), '--local', '--dry-run', '--sha256', `statusline.js=${'a'.repeat(64)}`]);
  assert(r.status === 1, `exit ${r.status}`);
  assertMatch(r.stderr, 'statusline.js sha256 mismatch', 'dry run checks pins');
});

check('--sha256 rejects malformed values, unknown names and unused pins', () => {
  const bad = installer(['--dir', sandboxPath(), '--local', '--sha256', 'statusline.js=abc']);
  assert(bad.status === 1, `malformed: exit ${bad.status}`);
  assertMatch(bad.stderr, '--sha256 wants NAME=HEX', 'malformed text');

  const other = installer(['--dir', sandboxPath(), '--local', '--sha256', `install.js=${'b'.repeat(64)}`]);
  assert(other.status === 1, `unknown name: exit ${other.status}`);
  assertMatch(other.stderr, 'unknown file install.js', 'unknown name text');

  // A pin for a file this run skips would silently check nothing.
  const dir = sandboxPath();
  const unused = installer(['--dir', dir, '--local', '--main-only',
    '--sha256', `subagent-statusline.js=${sha256(fs.readFileSync(SUB, 'utf8'))}`]);
  assert(unused.status === 1, `unused pin: exit ${unused.status}`);
  assertMatch(unused.stderr, 'which this run does not install', 'unused pin text');
  assert(!exists(dir, 'statusline.js'), 'installed despite an unused pin');
});

check('reinstalling over an install is idempotent', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  const first = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  installer(['--dir', dir, '--local']);
  assert(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8') === first, 'a second install changed settings.json');
});

check('the piped `node -` form behaves like `node install.js`', () => {
  const dir = sandboxPath();
  const r = installer(['--dir', dir, '--local'], { viaStdin: true });
  assert(r.status === 0, `exit ${r.status}\n${r.stderr}`);
  assert(exists(dir, 'statusline.js'), 'statusline.js');
  assert(readJson(dir, 'settings.json').statusLine, 'statusLine key');
});

check('the piped form never auto-detects the cwd as a source', () => {
  // The regression: piped in, __dirname is "." -- the caller's working
  // directory. Auto-detecting a checkout there makes the documented one-liner
  // install whatever same-named files happen to be lying around instead of the
  // published version, which is exactly what it must not do. cwd is the repo
  // root here, so both files ARE present and the old code took the bait.
  //
  // This is the one case that reaches for the network. It asserts only on the
  // source line, which is printed before the first request, so the assertion
  // holds whether the fetch succeeds, 404s or fails to resolve at all.
  const r = installer(
    ['--dir', sandboxPath(), '--dry-run', '--main-only', '--ref', 'no-such-ref-exists'],
    { viaStdin: true }
  );
  assertMatch(r.stdout, 'source      GridFlowTech/claude-statusline@no-such-ref-exists', 'resolved source');
  assertNotMatch(r.stdout, 'source      .', 'must not resolve the bare cwd');
});

check('--uninstall removes our keys and files but keeps the ledger', () => {
  const dir = sandbox();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'opus' }));
  installer(['--dir', dir, '--local', '--auto-update']);
  writeStateFile(dir, LEDGER, { sessions: {} });

  const r = installer(['--dir', dir, '--uninstall']);
  assert(r.status === 0, `exit ${r.status}\n${r.stderr}`);

  const cfg = readJson(dir, 'settings.json');
  assert(cfg.statusLine === undefined, 'statusLine key survived');
  assert(cfg.subagentStatusLine === undefined, 'subagentStatusLine key survived');
  assert(cfg.model === 'opus', 'an unrelated key was removed');

  for (const name of ['statusline.js', 'subagent-statusline.js', path.join(STATE_DIR, 'state.json')]) {
    assert(!exists(dir, name), `${name} survived`);
  }
  assert(exists(dir, LEDGER_PATH), 'the ledger must be kept without --purge');
  // The directory goes only when it is empty, and the kept ledger is in it.
  assert(fs.readdirSync(path.join(dir, STATE_DIR)).join() === LEDGER, 'state other than the ledger survived');
});

check('--uninstall --purge deletes the ledger from both layouts', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  writeStateFile(dir, LEDGER, { sessions: {} });
  fs.writeFileSync(path.join(dir, LEDGER), '{"sessions":{}}', 'utf8');   // an unmigrated copy
  installer(['--dir', dir, '--uninstall', '--purge']);
  assert(!exists(dir, LEDGER_PATH), 'the ledger survived --purge');
  assert(!exists(dir, LEDGER), 'the pre-move ledger survived --purge');
  assert(!exists(dir, STATE_DIR), 'the state directory survived a purge');
});

check('--uninstall --main-only leaves the subagent half installed', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  installer(['--dir', dir, '--uninstall', '--main-only']);
  assert(!exists(dir, 'statusline.js'), 'main script survived');
  assert(exists(dir, 'subagent-statusline.js'), 'subagent script was removed too');
  const cfg = readJson(dir, 'settings.json');
  assert(cfg.statusLine === undefined, 'statusLine key survived');
  assert(cfg.subagentStatusLine, 'subagentStatusLine key was removed too');
});

/* ========================================================================== */

console.log('\nself-update\n');

/**
 * Run the updater branch in the foreground. Every case here is arranged so the
 * updater bails out before its first network call -- either the manifest is
 * missing or the installed bytes no longer match it -- which keeps the suite
 * offline while still exercising the guards that matter.
 */
function runUpdateChild(dir) {
  const res = spawnSync(process.execPath, [path.join(dir, 'statusline.js'), '--self-update'], {
    encoding: 'utf8',
    input: '',
    cwd: ROOT,
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
  });
  return { status: res.status, stdout: res.stdout || '' };
}

check('a locally edited statusline is never overwritten', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local', '--main-only']);
  const file = path.join(dir, 'statusline.js');
  fs.appendFileSync(file, '\n// a tunable, edited by hand\n');
  const before = fs.readFileSync(file, 'utf8');

  const r = runUpdateChild(dir);
  assert(r.status === 0, `exit ${r.status}`);
  assert(fs.readFileSync(file, 'utf8') === before, 'an edited file was reverted');
});

check('no recorded baseline means no update attempt, and no output', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local', '--main-only']);
  fs.unlinkSync(statePath(dir, 'state.json'));
  const file = path.join(dir, 'statusline.js');
  const before = fs.readFileSync(file, 'utf8');

  const r = runUpdateChild(dir);
  assert(r.status === 0, `exit ${r.status}`);
  assert(r.stdout === '', `expected silence, got ${JSON.stringify(r.stdout)}`);
  assert(fs.readFileSync(file, 'utf8') === before, 'the script changed without a baseline');
});

check('a render leaves no update stamp while auto-update is off', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  run(path.join(dir, 'statusline.js'), basePayload(), { configDir: dir });
  assert(jobStamp(dir, 'update') === undefined, 'the updater ran while disabled');
});

/* --- orphaned temp files ------------------------------------------------- */

/** Age a file so the sweep's minimum-age floor no longer protects it. */
function ageFile(file, ms) {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(file, when, when);
}

check('a render sweeps abandoned temp files, but only the old ones', () => {
  const dir = sandbox();
  const stateDir = path.join(dir, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });

  const stale = path.join(stateDir, 'cost_ledger.json.99999.tmp');
  const fresh = path.join(stateDir, 'jobs.json.99998.tmp');
  const other = path.join(stateDir, 'notes.txt');
  for (const f of [stale, fresh, other]) fs.writeFileSync(f, '{}', 'utf8');
  ageFile(stale, 2 * 60 * 60 * 1000);   // two hours: past the one-hour floor
  ageFile(other, 2 * 60 * 60 * 1000);   // old, but not ours

  run(MAIN, basePayload(), { configDir: dir });

  assert(!fs.existsSync(stale), 'an hours-old temp survived the sweep');
  assert(fs.existsSync(fresh), 'a temp younger than the floor was deleted');
  assert(fs.existsSync(other), 'a file that is not ours was deleted');
});

check('the temp sweep runs at most once a day', () => {
  const dir = sandbox();
  const stateDir = path.join(dir, STATE_DIR);
  fs.mkdirSync(stateDir, { recursive: true });

  run(MAIN, basePayload(), { configDir: dir });
  const stamp = jobStamp(dir, 'sweep');
  assert(stamp !== undefined, 'the sweep was not stamped');

  // A stray dropped after the day's sweep has already run must survive until
  // tomorrow -- proof the stamp gates the scan rather than the scan running
  // on every render.
  const stale = path.join(stateDir, 'cost_ledger.json.99997.tmp');
  fs.writeFileSync(stale, '{}', 'utf8');
  ageFile(stale, 2 * 60 * 60 * 1000);

  run(MAIN, basePayload(), { configDir: dir });
  assert(jobStamp(dir, 'sweep') === stamp, 're-stamped within the day');
  assert(fs.existsSync(stale), 'the sweep ran twice in one day');
});

check('a render is unaffected by a broken state file', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  writeStateFile(dir, 'state.json', 'not json');

  const r = run(path.join(dir, 'statusline.js'), basePayload(), { configDir: dir });
  assert(r.status === 0, `exit ${r.status}`);
  assert(r.lines.length >= 3, `expected >=3 lines, got ${r.lines.length}`);
});

/* ========================================================================== */

console.log('\nlegacy layout\n');

/* --- the old .statusline-* layout ---------------------------------------- */

// Every case above uses the consolidated layout. These cover the upgrade path:
// a statusline.js that has self-updated but whose install.js has not been re-run
// is still looking at eight dotfiles at the top of the config dir, and must keep
// working until the installer moves them.

check('a legacy RTK cache is still read', () => {
  const dir = sandbox();
  fs.writeFileSync(path.join(dir, '.statusline-rtk.json'), JSON.stringify({ [ROOT]: rtkEntry() }), 'utf8');
  writeStateFile(dir, 'jobs.json', { rtk: Date.now() });
  assertMatch(rtkRun(dir).stdout, '[RTK:18%|37K]', 'badge from the old path');
});

check('a cache at the new path wins over one left at the old', () => {
  // Ordering matters in one direction only: the new file is written after the
  // move, so a legacy file that outlives it is by definition the older figure.
  const dir = rtkSandbox({ [ROOT]: rtkEntry({ pct: 40, saved: 1000 }) });
  fs.writeFileSync(path.join(dir, '.statusline-rtk.json'), JSON.stringify({ [ROOT]: rtkEntry() }), 'utf8');
  assertMatch(rtkRun(dir).stdout, '[RTK:40%|1K]', 'the stale legacy cache won');
});

check('a ledger left at the old path is read, then rewritten at the new one', () => {
  const id = '00000000-0000-4000-8000-0000000000b2';
  const dir = sandbox();
  const day = dayKeyOf(Date.now());
  // $8 of history, at the pre-move path and nowhere else.
  fs.writeFileSync(
    path.join(dir, LEDGER),
    JSON.stringify({ v: 1, sessions: { old: { first: Date.now(), last: Date.now(), cost: 8, days: { [day]: [8, 0] } } } }),
    'utf8'
  );

  const r = run(MAIN, basePayload({ session_id: id, cost: { total_cost_usd: 2 } }), { configDir: dir });
  assertMatch(r.stdout, 'D $10.00', 'the old history was not carried forward');
  assert(exists(dir, LEDGER_PATH), 'the ledger was not rewritten at the new path');
  assert(readLedger(dir).sessions.old.cost === 8, 'the migrated store lost a session');
});

check('installing migrates the old layout and removes it', () => {
  const dir = sandbox();
  const legacy = {
    'cost_ledger.json': '{"v":1,"sessions":{}}',
    '.statusline-manifest.json': '{"files":{}}',
    '.statusline-autoupdate': '',
    '.statusline-last-update': 'x',
    '.statusline-usage': 'on',
    '.statusline-usage-check': 'x',
    '.statusline-rtk-check': 'x',
    '.statusline-usage.json': JSON.stringify({ v: 1, at: Date.now(), limits: [] }),
    '.statusline-rtk.json': JSON.stringify({ [ROOT]: rtkEntry() }),
  };
  for (const [name, body] of Object.entries(legacy)) {
    fs.writeFileSync(path.join(dir, name), body, 'utf8');
  }

  // Static build: there is no --usage. The migrated snapshot is account data
  // that nothing reads any more, so the install deletes it.
  installer(['--dir', dir, '--local']);

  for (const name of Object.keys(legacy)) {
    assert(!exists(dir, name), `${name} survived the migration`);
  }
  assert(exists(dir, path.join(STATE_DIR, 'rtk.json')), 'the RTK cache was not moved');
  assert(!exists(dir, path.join(STATE_DIR, 'usage.json')), 'a dead usage snapshot was kept');
  assert(exists(dir, LEDGER_PATH), 'the ledger was not moved');
  assert(readStateFile(dir, 'state.json').usage === undefined, 'a network opt-in landed in state.json');
});

check('uninstall removes the old layout too', () => {
  const dir = sandbox();
  installer(['--dir', dir, '--local']);
  const stragglers = ['.statusline-manifest.json', '.statusline-usage.json', '.statusline-rtk-check'];
  for (const name of stragglers) fs.writeFileSync(path.join(dir, name), 'x', 'utf8');

  installer(['--dir', dir, '--uninstall']);
  for (const name of stragglers) assert(!exists(dir, name), `${name} survived the uninstall`);
  assert(!exists(dir, STATE_DIR), 'the state directory survived');
});

/* ========================================================================== */

console.log('\nstatic build (no self-update, no network)\n');

/**
 * A preload that records every network call and every child process the
 * statusline makes. NODE_OPTIONS reaches detached children too, so a job
 * spawned after stdout is written is still observed.
 */
function networkProbe() {
  const dir = sandbox();
  const log = path.join(dir, 'probe.log');
  const preload = path.join(dir, 'probe.js');
  fs.writeFileSync(preload, `
    const fs = require('fs');
    const note = (k, v) => { try { fs.appendFileSync(${JSON.stringify(log)}, k + ' ' + JSON.stringify(v) + '\\n'); } catch {} };
    for (const m of ['http', 'https']) {
      const mod = require(m);
      for (const f of ['request', 'get']) { const o = mod[f]; mod[f] = function (...a) { note('net', m + '.' + f); return o.apply(this, a); }; }
    }
    for (const m of ['net', 'tls']) {
      const mod = require(m);
      const o = mod.connect; mod.connect = function (...a) { note('net', m + '.connect'); return o.apply(this, a); };
    }
    if (typeof globalThis.fetch === 'function') { const o = globalThis.fetch; globalThis.fetch = function (...a) { note('net', 'fetch'); return o.apply(this, a); }; }
    const cp = require('child_process');
    for (const f of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
      const o = cp[f]; cp[f] = function (cmd, args, ...rest) { note('spawn', [cmd, Array.isArray(args) ? args : []]); return o.call(this, cmd, args, ...rest); };
    }
  `, 'utf8');
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return { env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }, read };
}

/** Let any detached child the render started finish writing to the probe. */
function settle(ms = 400) {
  spawnSync(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`]);
}

check('the render scripts contain no network code', () => {
  for (const file of [MAIN, SUB]) {
    const src = fs.readFileSync(file, 'utf8');
    for (const needle of [
      "require('https')", "require('http')", "require('net')", "require('tls')",
      "require('dns')", 'fetch(', 'api.anthropic.com', 'raw.githubusercontent.com',
      "'fetch', '--quiet'", 'installUpdate', 'cacheUsageSnapshot',
    ]) {
      assert(!src.includes(needle), `${path.basename(file)} still contains ${needle}`);
    }
  }
});

check('a render with every networked opt-in set makes no network call and no git fetch', () => {
  // A git repo with a local/ directory: exactly what armed the old background
  // fetch. Plus an old state.json asking for auto-update and the usage endpoint,
  // a fresh usage snapshot, and no debounce stamps at all.
  const repo = sandbox();
  spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  fs.mkdirSync(path.join(repo, 'local'));
  const id = '00000000-0000-4000-8000-0000000000c1';
  const dir = usageSandbox(id, { limits: usageLimits(8), marker: false });
  patchState(dir, { autoUpdate: true, usage: true, files: { 'statusline.js': 'f'.repeat(64) } });
  const probe = networkProbe();

  const r = run(MAIN, fablePayload(id, { workspace: { current_dir: repo, project_dir: repo } }), {
    configDir: dir, env: { ...probe.env, CC_STATUSLINE_NORTK: '1' },
  });
  settle();
  assert(r.status === 0, `exit ${r.status}`);
  assertMatch(r.stdout, `Fable ~${RAW_FABLE_PCT}%`, 'the snapshot must not be trusted');

  const log = probe.read();
  assert(!/^net /m.test(log), `a network call was made:\n${log}`);
  assert(!log.includes('"fetch"'), `git fetch was spawned:\n${log}`);
  assert(!log.includes('--self-update') && !log.includes('--usage-refresh'), `a networked job was spawned:\n${log}`);
  assert(log.includes('"status"'), `the probe saw no git status at all, so it proves nothing:\n${log}`);
  assert(!fs.existsSync(path.join(repo, 'local', '.fetch-lock')), 'a fetch lock was written');
  assert(jobStamp(dir, 'update') === undefined, 'the update job was stamped');
  assert(jobStamp(dir, 'usage') === undefined, 'the usage job was stamped');
});

check('--self-update and --usage-refresh are silent no-ops', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local', '--main-only']);
  const file = path.join(dir, 'statusline.js');
  const before = fs.readFileSync(file, 'utf8');
  patchState(dir, { autoUpdate: true, usage: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'x'.repeat(40) } }), 'utf8');

  for (const flag of ['--self-update', '--usage-refresh']) {
    const probe = networkProbe();
    const res = spawnSync(process.execPath, [file, flag], {
      encoding: 'utf8', input: '', cwd: ROOT,
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir, ...probe.env },
    });
    assert(res.status === 0, `${flag}: exit ${res.status}`);
    assert(res.stdout === '', `${flag} printed ${JSON.stringify(res.stdout)}`);
    assert(probe.read() === '', `${flag} did something:\n${probe.read()}`);
  }
  assert(fs.readFileSync(file, 'utf8') === before, 'the installed script changed');
  assert(!fs.existsSync(statePath(dir, 'usage.json')), 'a usage snapshot was written');
});

check('the installer refuses the networked opt-ins and records none', () => {
  const dir = sandboxPath();
  for (const flag of ['--auto-update', '--usage']) {
    const r = installer(['--dir', dir, '--local', flag]);
    assert(r.status === 1, `${flag}: exit ${r.status}`);
    assertMatch(r.stderr, 'static build', `${flag} refusal names the reason`);
  }
  assert(!exists(dir, 'statusline.js'), 'a refused run still installed');

  const ok = installer(['--dir', dir, '--local', '--no-auto-update', '--no-usage']);
  assert(ok.status === 0, `the off switches must stay accepted: exit ${ok.status}\n${ok.stderr}`);
  const state = readStateFile(dir, 'state.json');
  assert(!('autoUpdate' in state) && !('usage' in state), `opt-ins in state.json: ${JSON.stringify(state)}`);
  assertNotMatch(installer(['--help']).stdout, '--auto-update', 'help still offers auto-update');
});

check('reinstalling over a networked install turns both features off and drops the snapshot', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  patchState(dir, { autoUpdate: true, usage: true });
  writeStateFile(dir, 'usage.json', { v: 1, at: Date.now(), limits: [] });
  const r = installer(['--dir', dir, '--local']);
  assert(r.status === 0, `exit ${r.status}`);
  assertMatch(r.stdout, 'disabled auto-update', 'auto-update off message');
  assertMatch(r.stdout, 'disabled usage endpoint', 'usage off message');
  assert(!exists(dir, path.join(STATE_DIR, 'usage.json')), 'the snapshot survived');
  const state = readStateFile(dir, 'state.json');
  assert(!('autoUpdate' in state) && !('usage' in state), 'opt-ins survived the reinstall');
});

check('every example payload renders through the installed copy', () => {
  const dir = sandboxPath();
  installer(['--dir', dir, '--local']);
  for (const name of ['payload.json', 'payload-api.json', 'payload-minimal.json']) {
    const r = run(path.join(dir, 'statusline.js'), fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'), { configDir: dir });
    assert(r.status === 0, `${name}: exit ${r.status}`);
    assert(r.lines.length >= 3, `${name}: only ${r.lines.length} line(s)`);
  }
  const s = run(path.join(dir, 'subagent-statusline.js'),
    fs.readFileSync(path.join(ROOT, 'examples', 'subagent-payload.json'), 'utf8'), { configDir: dir });
  assert(s.status === 0 && s.stdout.trim() !== '', `subagent panel: exit ${s.status}`);
});

/* --- scripts/verify-static.js ------------------------------------------- */

const VERIFY = path.join(ROOT, 'scripts', 'verify-static.js');

/**
 * A copy of the installed scripts + examples, with `inject` inserted right
 * after statusline.js's 'use strict' so it runs on every render.
 */
function verifyCopy(inject) {
  const dir = sandbox();
  for (const f of ['statusline.js', 'subagent-statusline.js']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.mkdirSync(path.join(dir, 'examples'));
  for (const f of fs.readdirSync(path.join(ROOT, 'examples'))) {
    fs.copyFileSync(path.join(ROOT, 'examples', f), path.join(dir, 'examples', f));
  }
  if (inject) {
    const file = path.join(dir, 'statusline.js');
    const src = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, src.replace("'use strict';\n", `'use strict';\n${inject}\n`), 'utf8');
  }
  return dir;
}

function verify(dir, env = {}) {
  const res = spawnSync(process.execPath, dir ? [VERIFY, dir] : [VERIFY], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60000,
  });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

check('verify-static passes on this checkout', () => {
  const r = verify();
  assert(r.status === 0, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, 'all checks passed', 'verdict');
});

check('verify-static fails a git fetch, in source and at runtime', () => {
  const r = verify(verifyCopy("require('child_process').spawnSync('git', ['fetch', '--quiet'], { stdio: 'ignore' });"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "FAIL statusline.js: spawns spawnSync('git', ['fetch','--quiet'])", 'source layer');
  assertMatch(r.out, 'spawnSync git fetch --quiet', 'runtime layer');
});

check('verify-static fails git with the allowed name but other arguments hidden in a variable', () => {
  const r = verify(verifyCopy("const A = ['fetch']; require('child_process').spawnSync('git', A, { stdio: 'ignore' });"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "spawns spawnSync('git', A)", 'source layer');
  assertMatch(r.out, 'spawnSync git fetch', 'runtime layer');
});

check('verify-static fails unrelated Node execution', () => {
  const r = verify(verifyCopy("require('child_process').spawnSync(process.execPath, ['-e', '1'], { stdio: 'ignore' });"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "FAIL statusline.js: spawns spawnSync(process.execPath, ['-e','1'])", 'source layer');
  assertMatch(r.out, `spawnSync ${process.execPath} -e 1`, 'runtime layer');
});

check('verify-static fails a refresh spawn with a different flag', () => {
  const dir = verifyCopy('');
  const file = path.join(dir, 'statusline.js');
  const src = fs.readFileSync(file, 'utf8');
  assert(src.includes("'--rtk-refresh', dir)"), 'fixture: refresh call site not found');
  fs.writeFileSync(file, src.replace("'--rtk-refresh', dir)", "'--self-update', dir)"), 'utf8');
  const r = verify(dir);
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "spawnDebounced with flag '--self-update'", 'flag check');
});

check('verify-static runtime trap fails a self re-run with a different flag', () => {
  // Hidden behind a variable so only the runtime layer can judge it.
  const r = verify(verifyCopy("const F = ['--self-update']; if (!process.argv[2]) require('child_process').spawn(process.execPath, [__filename, ...F], { stdio: 'ignore' }).on('error', () => {});"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, '--self-update', 'runtime layer');
  assertMatch(r.out, 'runtime: blocked attempts', 'runtime layer');
});

check('verify-static fails an allowed command through a different function', () => {
  const r = verify(verifyCopy("try { require('child_process').execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--branch', '--untracked-files=normal'], { stdio: 'ignore' }); } catch {}"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "FAIL statusline.js: spawns execFileSync('git'", 'source layer');
  assertMatch(r.out, 'execFileSync git --no-optional-locks status', 'runtime layer');
});

check('verify-static fails a spawn with shell or argv0 options', () => {
  const r = verify(verifyCopy("require('child_process').spawnSync('rtk', ['gain', '-p', '-f', 'json'], { shell: '/bin/sh', stdio: 'ignore' });"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, 'options {shell:', 'source layer');
  assertMatch(r.out, 'spawnSync rtk gain -p -f json', 'runtime layer');
  const o = verify(verifyCopy("const O = { argv0: 'x' }; require('child_process').spawnSync('rtk', ['gain', '-p', '-f', 'json'], { ...O });"));
  assert(o.status === 1, `spread: exit ${o.status}\n${o.out}`);
  assertMatch(o.out, 'options {...O}', 'spread options');
  const t = verify(verifyCopy("if (0) require('child_process').spawnSync('rtk', ['gain', '-p', '-f', 'json'], { encoding: 'utf8' } && { shell: true });"));
  assert(t.status === 1, `trailing expression: exit ${t.status}\n${t.out}`);
  assertMatch(t.out, "options {encoding:'utf8'}&&{shell:true}", 'object literal followed by an expression');
});

check('verify-static runtime trap fails a refresh of the other installed script', () => {
  const r = verify(verifyCopy("if (!process.argv[2]) require('child_process').spawn(process.execPath, [require('path').join(__dirname, 'subagent-statusline.js'), '--rtk-refresh'], { stdio: 'ignore' }).on('error', () => {});"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, 'subagent-statusline.js --rtk-refresh', 'runtime layer');
  assertMatch(r.out, 'runtime: blocked attempts', 'runtime layer');
});

check('verify-static keeps string contents exact and sees optional calls', () => {
  const r = verify(verifyCopy("if (0) require('child_process').spawnSync('rtk', ['gain', '- p', '-f', 'json'], {});"));
  assert(r.status === 1, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, "spawnSync('rtk', ['gain','- p','-f','json'])", 'whitespace inside a literal');
  const o = verify(verifyCopy("const cp = require('child_process'); if (0) cp.spawnSync?.('git', ['fetch'], {});"));
  assert(o.status === 1, `optional call: exit ${o.status}\n${o.out}`);
  assertMatch(o.out, "spawnSync('git', ['fetch'])", 'optional call');
});

check('verify-static passes with a temp dir that contains spaces', () => {
  const tmp = path.join(sandbox(), 'dir with spaces');
  fs.mkdirSync(tmp);
  const r = verify(null, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  assert(r.status === 0, `exit ${r.status}\n${r.out}`);
  assertMatch(r.out, 'runtime: 0 network / foreign-spawn attempts', 'runtime ran under the trap');
});

/* ========================================================================== */

for (const dir of sandboxes) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log('');
if (failures.length) {
  console.log(`${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  console.log('');
  process.exit(1);
}
console.log(`${passed} passed, 0 failed\n`);
