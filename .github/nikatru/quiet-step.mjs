#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// quiet-step.mjs — run one CI step with its output kept OFF the public log.
//
// GitHub migration P4 (Private/research/session-2026-10-04/github-migration/
// PLAN.md, design item 4). The public shell's logs are readable by anyone, and a
// guard's output quotes the private tree. So every script step the generator
// (tooling/ci/gen-public-shell.mjs) wraps runs through this file, which:
//   · runs the command with stdout and stderr captured to a file, never echoed;
//   · prints ONE public line: `ok <name> <ms>` or `RED <name> exit N`;
//   · on red, appends the last TAIL_LINES lines of the capture (secrets masked)
//     to $RUNNER_TEMP/report-detail.md, which the job hands to the generated
//     report jobs, whose tooling/ci/shell-report.py sends it to the private pull
//     request through the bridge's POST /report;
//   · points GITHUB_STEP_SUMMARY at a private file (a step summary is public on the
//     run page) and appends it to the detail on red;
//   · passes `::add-mask::` lines through, so a value the script masks is masked
//     by the runner too, and masks it (and every secret-named variable's value) in
//     the detail;
//   · ⏱ 2026-10-05 · gh-migrate-repoint: prints the text of a `::nikatru-public::<text>`
//     line, masked — the ONE way a script publishes a line on purpose (CodeQL's
//     counts, tooling/ci/codeql-sarif-report.mjs). Nothing else is ever echoed.
//     ⏱ 2026-10-05 · gh-repoint-f1 (review of #1249, nit b): ONLY under `--public`,
//     which the generator passes to the steps tooling/ci/public-shell.json
//     `publicLines` declares and to no other — in any other step a private script
//     that prints the prefix publishes nothing;
//   · ⏱ 2026-10-08 · gitleaks-pr-scoped-r2: hands the text of a `::nikatru-detail::<text>` line
//     to the PRIVATE detail, masked, on a GREEN step too (a `### NOTE <name>` section) — the ONE
//     way a script says something to the private pull request when nothing is red (an applied
//     PR-scoped secret-scan exemption, tooling/ci/scan-secrets.mjs). It is never echoed; on a red
//     step the line is in the tail like any other;
//   · ⏱ 2026-10-12 · red-detail-failures-first: on red, when the output holds test results (flutter/dart
//     test, node --test, vitest, Playwright) or the step's runners wrote JSON results to the directory it
//     names in NIKATRU_TEST_RESULTS (`flutter test --file-reporter json:<dir>/<x>.json`), the section opens
//     with the FAILING tests and the counts, and the tail follows under `#### output tail` — the part
//     tooling/ci/shell-report.py cuts first. PR #429's run 38262466034 handed over a tail of passing lines
//     and named none of its ten failures. A red step with no failing test in its output keeps the old layout;
//   · exits with the command's code, so `continue-on-error`, `if: failure()` and
//     the job verdict are what they were;
//   · ⏱ 2026-10-08 (A2 review G-22): ends when the command EXITS, not when its
//     output pipes reach EOF — a grandchild left holding them hung the step to
//     its timeout-minutes with an empty log. The pipes get DRAIN_MS after the
//     exit, then are cut, and the capture says so.
//
//   · ⏱ 2026-11-07 · O-SCHEDULED-RUN-RED-DETAIL-NEVER-DELIVERED (club-1107-1): THE FORCED-RED DRILL. The door that
//     files a manual or scheduled run's red detail (services/gh-bridge/src/dispatch-detail.ts) had no control: nothing
//     could make a green run red on purpose to prove the detail arrives. A dispatchable reporting root (the generator's
//     `dispatchable`, the bridge's DISPATCH_DETAIL_WORKFLOWS) now takes a `red_drill` dispatch input, bound to
//     RED_DRILL_ENV at the workflow's top level. When it names THIS step (`--name`, exactly) on a `workflow_dispatch`
//     run (or a `repository_dispatch` that binds it from its payload: RED_DRILL_EVENTS), and the command exited 0, the step goes red (exit 1): its public line says `(drill)` and its detail
//     section opens with RED_DRILL_BANNER above the real tail. It can only turn a green step red, never a red one
//     green; any other event, or any other name, leaves the step as it was. It reaches the root's own jobs only (a
//     workflow's env does not pass into a called workflow). Cases: tooling/ci/test/quiet-step-red-drill.test.mjs.
//
//   · THE EVIDENCE LINE (lane live-events-runner-1130, IMP-R14; ops-watch run 46372074253's live-rail-config step printed only
//     `ok …`, so a row whose closes is "the next run prints the Razorpay read-back line" could not be read from a GREEN run): a
//     line the command prints starting EVIDENCE_PREFIX (`::nikatru-evidence::`, a machine prefix no ordinary line hits by
//     accident) is printed on the public log as `EVIDENCE: …`, GREEN or red, just above the step's one line. Only CLOSED-LIST
//     words (EVIDENCE_WORDS) and numbers reach it: any other token (a message, URL, id, path, value or secret) prints as
//     `unlisted`, the way a money door word prints only when it is on its closed list. Each line is cut to EVIDENCE_MAX_CHARS, at most
//     EVIDENCE_MAX_LINES of them, the last always among them (the rest counted on one line above it). It is the ONE proof line a tool a row cites prints
//     (live-rail-config, check-jwks-error-rate, check-edge-shield, money-reconcile): counts, days, bounds and verdicts, never a
//     value. Cases: tooling/ci/test/quiet-step-evidence.test.mjs.
//
//   node tooling/ci/quiet-step.mjs --name <name> [--public] -- <cmd> [args...]
//   node tooling/ci/quiet-step.mjs --name <name> [--public] --default-shell <script-file>
//
// The second form is a custom `shell:` for a step whose runner OS is only known at
// run time (a `runs-on: ${{ matrix.os }}` job with no `shell:`): it runs the script
// the way the runner's default would — `bash -e` on Linux and macOS; on Windows
// pwsh with `$ErrorActionPreference = 'stop'` and the script's last exit code, the
// two lines the runner adds around a pwsh step.
// ─────────────────────────────────────────────────────────────────────────────
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, createWriteStream, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listDir } from './tree-walk.mjs';

export const TAIL_LINES = 400;
export const DETAIL_FILE = 'report-detail.md';
/** How long the output pipes may stay open after the command exits (a leftover background process). */
export const DRAIN_MS = 5000;
/** The one `--name` quiet-step accepts. */
export const STEP_NAME = /^[A-Za-z0-9][A-Za-z0-9._()-]{0,99}$/;
/** A line a script publishes on purpose: its text is printed, masked. */
export const PUBLIC_PREFIX = '::nikatru-public::';
/** A line a script hands to the private detail on purpose, green or red: its text, masked. */
export const DETAIL_PREFIX = '::nikatru-detail::';
/** A tool's proof line (header, THE EVIDENCE LINE): a machine prefix ordinary output cannot hit by accident. What follows it
 *  reaches the PUBLIC log only as closed-list words and numbers (evidenceLines); the line as printed stays in the private log. */
export const EVIDENCE_PREFIX = '::nikatru-evidence::';
/** What the public log shows in front of a step's proof line. */
export const EVIDENCE_SHOWN = 'EVIDENCE:';
/** The one word an off-list token becomes: the shape of the line survives, its text never does. */
export const EVIDENCE_UNLISTED = 'unlisted';
export const EVIDENCE_MAX_LINES = 20;
export const EVIDENCE_MAX_CHARS = 300;
/** THE CLOSED LIST (header): every word a proof line may carry onto the public log, lower case. A tool name, a rail name, a
 *  verdict or a unit: never a value. A word that is not here prints as EVIDENCE_UNLISTED, so a tool that wants a new word adds
 *  it here, in review, and its test (quiet-step-evidence.test.mjs) pins each cited tool's every line shape to zero unlisted. */
export const EVIDENCE_WORDS = Object.freeze([
  // the cited tools
  'live-rail-config', 'check-jwks-error-rate', 'check-edge-shield', 'money-reconcile',
  'check-prod-provenance',
  // the Actions consumers' shares of a day (claude-usage-ledger.mjs usageEvidence)
  'claude-usage-ledger', 'actions-review', 'actions-triage', 'actions-translate', 'actions-unknown', 'unknown', 'missing', 'run(s)', 'line(s)',
  // the reds nobody explained (claude-usage-ledger.mjs untriagedLine)
  'claude-triage', 'reds', 'without', 'triage', 'usage', 'helper', 'failed', 'stopped',
  // its exit-2 causes (check-prod-provenance.mjs LOOK_CAUSES, pinned by prod-provenance-could-not-look.test.mjs)
  'could-not-look', 'credential', 'point-read', 'table-rule', 'd1-read', 'migration-history', 'attestation', 'release-lane', 'walk',
  'github-read', 'register', 'crash', 'unclassified',
  // the rails they name (pinned to live-rail-config.mjs RAILS and money-reconcile.mjs RAILS by the test)
  'paddle', 'razorpay', 'razorpay-worker', 'razorpay-ledger', 'apple-iap', 'play-billing',
  // verdicts, units and joiners
  'exit', 'ok', 'miss', 'not', 'no', 'none', 'read', 'unread', 'read-back', 'asked', 'checked', 'of', 'served', 'plan(s)', 'equal',
  'differ', 'rail', 'route(s)', 'probe(s)', 'shielded', 'unanswered', 'release', 'pinned', 'any', 'before', 'probe', 'day(s)',
  'judged', 'bound', '5xx', '5xx/day', 'stale', 'starts/day', 'worst', 'most', 'finding(s)', 'coverage', 'lost', 'evidence', '(excused)',
  '·', '=',
]);
const EVIDENCE_WORD_SET = new Set(EVIDENCE_WORDS);
/** A number a proof line may carry: a count (<= 7 digits, so no id or account number rides as a "count"), a share, a ratio
 *  of two counts, a UTC day. Nothing else that is all digits. */
const EVIDENCE_NUMBER = [/^\d{1,7}$/, /^\d{1,3}\.\d{2}%$/, /^\d{1,7}\/\d{1,7}$/, /^\d{4}-\d{2}-\d{2}$/];
/** PURE. One proof line's public text: each whitespace-separated token kept only when it is on EVIDENCE_WORDS (any case) or an
 *  EVIDENCE_NUMBER, after one trailing `,` `:` or `;`; anything else, a message, a URL, a path, an id, a secret, becomes
 *  EVIDENCE_UNLISTED. There is no text left to mask or redact: nothing free is quoted. */
export function evidenceText(line) {
  return String(line ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => {
      const m = /^(.*?)([,:;]?)$/s.exec(tok);
      const word = m[1];
      const ok = EVIDENCE_WORD_SET.has(word.toLowerCase()) || EVIDENCE_NUMBER.some((re) => re.test(word));
      return ok ? `${word}${m[2]}` : EVIDENCE_UNLISTED;
    })
    .join(' ');
}
/** PURE. The public lines for a step's proof lines (each the text after EVIDENCE_PREFIX): closed words and numbers only
 *  (evidenceText), each <= EVIDENCE_MAX_CHARS, at most EVIDENCE_MAX_LINES, and one more line counting what was cut. The
 *  cut is above the LAST line, which is always kept: a tool's exit verdict closes its proof (money-reconcile). */
export function evidenceLines(lines) {
  const show = (l) => {
    const t = `${EVIDENCE_SHOWN} ${evidenceText(l)}`;
    return t.length > EVIDENCE_MAX_CHARS ? `${t.slice(0, EVIDENCE_MAX_CHARS - 1)}…` : t;
  };
  if (lines.length <= EVIDENCE_MAX_LINES) return lines.map(show);
  return [...lines.slice(0, EVIDENCE_MAX_LINES - 1).map(show), `${EVIDENCE_SHOWN} ${lines.length - EVIDENCE_MAX_LINES} more line(s) cut`, show(lines.at(-1))];
}
/** ⏱ 2026-11-07 · the forced-red drill (header): the step name a `workflow_dispatch` run's `red_drill` input names. */
export const RED_DRILL_ENV = 'NIKATRU_RED_DRILL';
export const RED_DRILL_BANNER = 'RED DRILL: forced red by the dispatch input red_drill. The command itself exited 0; the tail below is its real output.';
/** ⏱ 2026-11-12 · c1116y-triage-shell-manual (O-C1111-NIT-TRIAGE-LOOSE-ENDS item 3): the events a drill may fire on. A
 *  root whose shell keeps no `workflow_dispatch` (public-shell.json leadDispatch `manual: false`: claude-triage.yml)
 *  binds RED_DRILL_ENV to its lead dispatch's client_payload.inputs.red_drill, so `repository_dispatch` is one; every
 *  other root binds `inputs.red_drill`, which is EMPTY on a repository_dispatch, so its bridge dispatches stay untouched. */
export const RED_DRILL_EVENTS = Object.freeze(['workflow_dispatch', 'repository_dispatch']);
/** O-CI-COLLECT-OUTPUTS-OVER-JOB-CAP-1121-LIVE: a run with at least 12 RED JOBS needs a drill of several steps. RED_DRILL_ENV names
 *  several steps, separated by commas (spaces around each name are ignored): each named step is drilled, every other
 *  step is untouched, and a name still matches EXACTLY (a prefix, a glob or a near-spelling never does). The probe's
 *  names are declared in tooling/ops/live-event-closes.json (row `drill`) and checked against the workflow there. */
export const RED_DRILL_SEPARATOR = ',';
/** PURE. The step names a drill value names: trimmed, empty pieces dropped. */
export const redDrillNames = (value) => (typeof value === 'string' ? value.split(RED_DRILL_SEPARATOR).map((n) => n.trim()).filter((n) => n !== '') : []);
/** PURE. Whether this step is one a drill forces red: a RED_DRILL_EVENTS run whose RED_DRILL_ENV names `name` exactly
 *  (alone, or as one piece of a comma list). */
export const isRedDrill = (env, name) => RED_DRILL_EVENTS.includes(env.GITHUB_EVENT_NAME) && typeof name === 'string' && name !== '' && redDrillNames(env[RED_DRILL_ENV]).includes(name);
/** An environment variable whose value is a credential by its name. */
export const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|_KEY$|^KEY$|DSN|SALT|AUTH|COOKIE|SIGNING|P12|KEYSTORE)/i;
const MIN_MASK = 6;

/** The values to mask: every secret-named variable's value, and every `::add-mask::` value seen. */
export function maskValues(env, added = []) {
  const vals = new Set(added.filter((v) => v.length >= MIN_MASK));
  for (const [k, v] of Object.entries(env)) if (SECRET_NAME.test(k) && typeof v === 'string' && v.length >= MIN_MASK) vals.add(v);
  return [...vals].sort((a, b) => b.length - a.length);
}

export function mask(text, values) {
  let out = text;
  for (const v of values) out = out.split(v).join('***');
  return out;
}

/** The last `n` lines of `text`. */
export function tail(text, n = TAIL_LINES) {
  const lines = text.replace(/\n$/, '').split('\n');
  return { text: lines.slice(-n).join('\n'), cut: Math.max(0, lines.length - n) };
}

// ⏱ 2026-10-12 · red-detail-failures-first. A red test step's detail named NO failing test: PR #429's run
// 38262466034 failed the apps leg of the workspace gate (3183 passed, 10 failed), and the detail the bridge
// posted was the TAIL of the output, cut again to the hand-off's 16 KiB by tooling/ci/shell-report.py — about
// a hundred passing lines and the counts. The ten names were in neither the sealed public log nor the detail,
// so the lane that owned the PR stopped blind and the lead re-ran the suite on Box A to learn them. So a red
// section now leads with the failing tests (name, file, the first lines of each failure), then the counts,
// then the tail under OUTPUT_TAIL_MARK, and shell-report.py cuts a section's TAIL first, never its failures.
/** The line that opens a red section's tail: everything above it is the part a size cut keeps. */
export const OUTPUT_TAIL_MARK = '#### output tail';
/** The directory a step's test runners write machine-readable results to (`flutter test --file-reporter json:<dir>/<x>.json`). */
export const RESULTS_ENV = 'NIKATRU_TEST_RESULTS';
/** At most this many failures are named, each with at most FAIL_LINES lines of LINE_CHARS characters... */
export const MAX_FAILURES = 30;
export const FAIL_LINES = 6;
const LINE_CHARS = 240;
/** A result file larger than this is not read (a JSON reporter writes a few hundred bytes per test). */
const RESULT_MAX_BYTES = 64 * 1024 * 1024;
/** ...and the whole failures block stays within this, so the tail keeps room under the hand-off's 16 KiB. */
export const FAILURES_MAX_BYTES = 8 * 1024;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

// ⏱ 2026-11-11 · fix1110b round 5 (lead re-review 11:42Z). ONE line is ONE line. tooling/ci/shell-report.py reads
// the detail split on LINE_BREAK, the same set as here: a CR, LF, CRLF, U+2028 or U+2029 inside a test name, a file name
// or a finding's text would otherwise start a line of its own and could fake a header or a mark. oneLine shows each as
// a visible escape (`\r`, `\n`, `\u2028`, `\u2029`) instead.
/** The line breaks the detail is split on, here and in tooling/ci/shell-report.py (LINE_BREAK). */
export const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/;
const BREAK_SHOWN = { '\r': '\\r', '\n': '\\n', '\u2028': '\\u2028', '\u2029': '\\u2029' };
/** PURE. `s` on one line: each break character shown as its escape. */
export const oneLine = (s) => String(s).replace(/[\r\n\u2028\u2029]/g, (c) => BREAK_SHOWN[c]);
const clip = (raw) => {
  const s = oneLine(raw);
  return s.length > LINE_CHARS ? `${s.slice(0, LINE_CHARS - 1)}…` : s;
};

// ⏱ 2026-10-12 · review of #447 (a ReDoS pass over the new readers): a step's output is untrusted text, and
// `(.+?)\s*─*$`, `.*\d+ (?:failed|passed).*` and `(\d+) failed` each took over a second on one 40 000-character
// line. The readers match with linear patterns and trim the Playwright rule by hand.
/** `s` without its trailing spaces and `─` rule, by a scan from the end (a regex for it backtracks on a long run). */
function trimRule(s) {
  let end = s.length;
  while (end > 0 && (s[end - 1] === '─' || /\s/.test(s[end - 1]))) end -= 1;
  return s.slice(0, end);
}

/** Up to FAIL_LINES non-blank lines of `lines` from `i`, until `stop(line)` says the failure's text is over. */
function firstLines(lines, i, stop) {
  const out = [];
  for (let j = i; j < lines.length && out.length < FAIL_LINES; j += 1) {
    if (stop(lines[j])) break;
    if (lines[j].trim()) out.push(clip(lines[j].trim()));
  }
  return out;
}

/** What a widget test's `error` event says, whatever failed: its reason is in the exception block the framework PRINTED. */
export const DART_POINTER = 'Test failed. See exception logs above.';
/** The last line of a Dart failure read whole from the JSON reporter; a cut one ends with a count of what is missing. */
export const DART_WHOLE = '(the whole failure)';
/** Stands under a block whose stack ran through `expectLater` or a golden comparator: a golden comparison is behind it. */
export const DART_COMPARED = '(thrown through a golden comparison)';
const DART_COMPARISON = /\(package:flutter_test\/src\/_goldens_\w+\.dart:|\bexpectLater\b.*\(package:flutter_test\/src\/widget_tester\.dart:/;
/** What closes a failure's text that is not all there: `missing` lines, of the text and of what the cut took. */
const moreLines = (missing) => `(${missing} more line(s) of this failure, in the full log)`;
const MORE_LINES = /^\((\d+) more line\(s\) of this failure, in the full log\)$/;
/** The lines of one error or one exception block, and of one test, that a failure's text shows. */
const DART_BLOCK_LINES = 8;
const DART_TEST_LINES = 48;
const DART_BLOCK = /^══╡ (EXCEPTION CAUGHT BY [^╞]{1,80}) ╞═+$/;
const DART_BLOCK_END = /^═{20,}$/;
const DART_STACK = /^When the exception was thrown, this was the stack:/;

/** The non-blank lines of one error, trimmed and clipped: a matcher's `Actual:` value (the widget's own dump, of any
 *  length) on its one line, and the golden comparator's note on where it left its diff images left out. */
function dartErrorLines(lines) {
  const out = [];
  let actual = false;
  let path = false;
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (path && /^\/\S*\/failures$/.test(l)) {
      path = false;
      continue;
    }
    path = false;
    if (/^Failure feedback can be found at(?: \/\S*\/failures)?$/.test(l)) {
      path = l.endsWith(' at');
      continue;
    }
    if (/^(?:Expected|Which): /.test(l)) actual = false;
    if (actual) out[out.length - 1] += ` ${l}`;
    else out.push(l);
    if (/^Actual: /.test(l)) actual = true;
  }
  return out.map(clip);
}

/** PURE. Whether error event [e] of [test] is the framework's own pointer to the blocks it printed. The framework registers
 *  it for a `testWidgets` test alone, names the test, throws nothing (no failure, an empty stack). A test that says the same
 *  words with `fail` or `throw` differs in one of these. */
function isDartPointer(e, test) {
  const [head, ...rest] = `${e.error ?? ''}`.split('\n');
  const described = /^The test description was: ([\s\S]*)$/.exec(rest.join('\n').trimEnd());
  return head === DART_POINTER && described !== null && `${test?.name ?? ''}`.endsWith(described[1])
    && e.isFailure === false && e.stackTrace === '' && test?.url === 'package:flutter_test/src/widget_tester.dart';
}

/**
 * PURE. One failed Dart test's text, from its `error` events and what it printed. The errors come first, every one of
 * them. Then the exception blocks the framework printed, each under its own `══╡ … ╞══` line and cut at the stack, with
 * DART_COMPARED when that stack ran through a golden comparison: a widget test's error names no reason (DART_POINTER), its
 * blocks do. Nothing else a test prints is shown: it is the test's own text, it proves nothing about why it failed, and it
 * is in the full log. A line that only looks like one of this function's own (a block's head, DART_POINTER, DART_COMPARED,
 * DART_WHOLE) is marked with `. `, so no error or block passes for more than it is. The last line is DART_WHOLE, or says
 * how much is missing.
 */
export function dartFailureLines(errors, prints, test = null) {
  const out = [];
  let missing = 0;
  const add = (lines, cap) => {
    const room = Math.max(0, Math.min(cap, DART_TEST_LINES - out.length));
    out.push(...lines.slice(0, room));
    missing += Math.max(0, lines.length - room);
  };
  const own = (l) => (l.startsWith('══╡') || [DART_POINTER, DART_COMPARED, DART_WHOLE].includes(l) || MORE_LINES.test(l) ? `. ${l}` : l);
  for (const e of errors) {
    if (isDartPointer(e, test)) add([DART_POINTER], 1);
    else add(dartErrorLines(`${e.error ?? ''}`.split('\n')).map(own), DART_BLOCK_LINES);
  }
  let block = null;
  const close = (whole) => {
    if (!block) return;
    add([`══╡ ${block.by} ╞══`, ...dartErrorLines(block.lines).map(own)], DART_BLOCK_LINES + 1);
    if (block.compared) add([DART_COMPARED], 1);
    if (!whole) missing += 1;
    block = null;
  };
  for (const l of prints.join('\n').split(LINE_BREAK)) {
    const head = DART_BLOCK.exec(l);
    if (head) {
      close(false);
      block = { by: head[1], lines: [], stack: false, compared: false };
    } else if (block && DART_BLOCK_END.test(l)) close(true);
    else if (block && DART_STACK.test(l)) block.stack = true;
    else if (block && !block.stack) block.lines.push(l);
    else if (block && DART_COMPARISON.test(l)) block.compared = true;
  }
  close(false);
  return [...out, missing ? moreLines(missing) : DART_WHOLE];
}

/** What a JSON run's counts end with when no `done` event says that every test ran: how many failed is not known. */
export const DART_NOT_ENDED = 'and the run never ended: more may have failed';
/** The failures and counts in a `flutter test` / `dart test` JSON reporter stream (`--file-reporter json:<path>`).
 *  `clean` masks a decoded string: a value the JSON escaped is not the text a mask over the raw stream looked for. */
export function parseDartJson(text, clean = (s) => s) {
  const suites = new Map();
  const tests = new Map();
  const errors = new Map();
  const prints = new Map();
  const ended = new Set();
  const late = new Map();
  const push = (map, id, line) => (map.has(id) ? map.get(id).push(line) : map.set(id, [line]));
  const failures = [];
  let passed = 0;
  let skipped = 0;
  let any = false;
  let whole = false;
  for (const raw of text.split('\n')) {
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'suite' && e.suite) suites.set(e.suite.id, e.suite.path);
    else if (e.type === 'testStart' && e.test) tests.set(e.test.id, e.test);
    else if (e.type === 'error') push(ended.has(e.testID) ? late : errors, e.testID, { ...e, error: clean(`${e.error ?? ''}`) });
    else if (e.type === 'done') whole = typeof e.success === 'boolean';
    else if (e.type === 'print') push(prints, e.testID, clean(`${e.message ?? ''}`));
    else if (e.type === 'testDone') {
      any = true;
      ended.add(e.testID);
      const said = errors.get(e.testID) ?? [];
      const printed = prints.get(e.testID) ?? [];
      prints.delete(e.testID);
      if (e.hidden) continue;
      if (e.skipped) skipped += 1;
      else if (e.result === 'success') passed += 1;
      else {
        const t = tests.get(e.testID) ?? {};
        const file = suites.get(t.suiteID) ?? t.root_url?.replace(/^file:\/\//, '') ?? '';
        const name = clean(`${t.name ?? `test ${e.testID}`}`);
        failures.push({ name, file: `${file}${t.root_line ?? t.line ? `:${t.root_line ?? t.line}` : ''}`, lines: dartFailureLines(said, printed, { ...t, name }) });
      }
    }
  }
  // An error a test threw after it had ended: its own result says success, and the run is red for it.
  for (const [id, said] of late) failures.push({ name: clean(`${tests.get(id)?.name ?? `test ${id}`} (after it had ended)`), file: suites.get(tests.get(id)?.suiteID) ?? '', lines: dartFailureLines(said, []) });
  if (!any) return null;
  return { failures, failed: failures.length, counts: `${passed} passed, ${skipped} skipped, ${failures.length} failed${whole ? '' : `, ${DART_NOT_ENDED}`}` };
}

const DART_PROGRESS = /^([\w.-]+: )?\d+:\d+ \+(\d+)(?: ~(\d+))?(?: -(\d+))?: (.*)$/;
/** `flutter test` / `dart test`, expanded or compact reporter: a test's `[E]` line, then its error. */
function parseDartText(lines) {
  const failures = [];
  let counts = null;
  let failed = 0;
  lines.forEach((l, i) => {
    const m = DART_PROGRESS.exec(l);
    if (!m) return;
    counts = `${m[2]} passed, ${m[3] ?? 0} skipped, ${m[4] ?? 0} failed`;
    failed = Number(m[4] ?? 0);
    const name = / \[E\]$/.test(m[5]) ? m[5].slice(0, -4) : null;
    if (!name) return;
    const file = /^(\S+\.dart): /.exec(name)?.[1] ?? '';
    // melos exec puts its package prefix on every line; the error's lines lose it, the test's name keeps the file.
    const own = (x) => (m[1] && x.startsWith(m[1]) ? x.slice(m[1].length) : x);
    failures.push({ name, file, lines: firstLines(lines.slice(i + 1).map(own), 0, (x) => DART_PROGRESS.test(x)) });
  });
  return counts ? { failures, failed, dart: true, counts: `dart/flutter test: ${counts}` } : null;
}

// ⏱ 2026-11-04 · club-integration-1104: a red `dart test` step (1,078 passed, 1 failed) reached the report as
// `(earlier detail cut to fit the report)` and no failing test's name. On a runner GITHUB_ACTIONS=true, so
// package:test's default reporter is `github`, not the expanded one parseDartText reads: a failure is a
// `::group::❌ <name> (failed)` line, its error, `::endgroup::`, and the run ends `::error::N tests passed, M failed.`
// Without a result file (the `dart test` legs write none) the step named nothing, so its tail was all a cut kept.
const DART_GITHUB_FAIL = /^(?:([\w.-]+): )?(?:::group::)?❌ (.*) \(failed\)$/;
const DART_GITHUB_DONE = /^(?:[\w.-]+: )?(?:::error::|🎉 |✅ )(\d+) tests? passed\b/;
/** `flutter test` / `dart test`, github reporter (package:test's default on GitHub Actions): `❌ … (failed)` groups. */
function parseDartGithub(lines) {
  const failures = [];
  let counts = null;
  let failed = 0;
  lines.forEach((l, i) => {
    const done = l.length < 400 ? DART_GITHUB_DONE.exec(l) : null;
    if (done) {
      const f = Number(/, (\d+) failed\b/.exec(l)?.[1] ?? 0);
      const s = Number(/, (\d+) skipped\b/.exec(l)?.[1] ?? 0);
      counts = `${done[1]} passed, ${s} skipped, ${f} failed`;
      failed = f;
      return;
    }
    const m = DART_GITHUB_FAIL.exec(l);
    if (!m) return;
    const name = m[2];
    const file = /^(\S+\.dart): /.exec(name)?.[1] ?? /^loading (\S+\.dart)$/.exec(name)?.[1] ?? '';
    const own = (x) => (m[1] && x.startsWith(`${m[1]}: `) ? x.slice(m[1].length + 2) : x);
    failures.push({ name, file, lines: firstLines(lines.slice(i + 1).map(own), 0, (x) => /^::endgroup::$|^::group::/.test(x) || DART_GITHUB_FAIL.test(x)) });
  });
  if (!counts && failures.length === 0) return null;
  return { failures, failed: Math.max(failed, failures.length), dart: true, counts: counts ? `dart/flutter test: ${counts}` : null };
}

/** node --test, TAP reporter: `not ok N - name` and its YAML block (a parent whose subtests failed is not named). */
function parseNodeTap(lines) {
  const failures = [];
  const count = {};
  lines.forEach((l, i) => {
    const c = /^# (tests|pass|fail|skipped|todo) (\d+)$/.exec(l);
    if (c) count[c[1]] = c[2];
    const m = /^(\s*)not ok \d+ - (.*?)(?: # .*)?$/.exec(l);
    if (!m) return;
    const block = [];
    for (let j = i + 1; j < lines.length && !/^\s*\.\.\.$/.test(lines[j]) && !/^\s*(?:not )?ok \d+ /.test(lines[j]); j += 1) block.push(lines[j]);
    if (block.some((b) => /failureType: 'subtestsFailed'/.test(b))) return;
    const file = /location: '(.*)'/.exec(block.join('\n'))?.[1] ?? '';
    const at = block.findIndex((b) => /^\s*error: /.test(b));
    const err = at < 0 ? [] : [block[at].replace(/^\s*error: (?:\|-|')?/, '').replace(/'$/, ''), ...block.slice(at + 1)];
    failures.push({ name: m[2], file, lines: firstLines(err, 0, (x) => /^\s*(?:code|name|expected|actual|operator|stack|failureType|location):/.test(x)) });
  });
  if (count.fail === undefined && failures.length === 0) return null;
  return { failures, failed: Number(count.fail ?? failures.length), counts: `node --test: ${count.pass ?? '?'} passed, ${count.fail ?? failures.length} failed${count.tests ? ` of ${count.tests}` : ''}` };
}

/** node --test, spec reporter: its closing `✖ failing tests:` block, `test at <file>` then `✖ <name>` then the error. */
function parseNodeSpec(lines) {
  const count = {};
  for (const l of lines) {
    const c = /^ℹ (tests|pass|fail) (\d+)$/.exec(l);
    if (c) count[c[1]] = c[2];
  }
  const start = lines.findIndex((l) => /^✖ failing tests:$/.test(l));
  const failures = [];
  if (start >= 0) {
    let file = '';
    for (let i = start + 1; i < lines.length; i += 1) {
      const at = /^test at (.+)$/.exec(lines[i]);
      if (at) file = at[1];
      const m = /^\s*✖ (.*?)(?: \([\d.]+m?s\))?$/.exec(lines[i]);
      if (!m) continue;
      const err = firstLines(lines, i + 1, (x) => /^test at |^\s*✖ |^ℹ /.test(x));
      if (!/^\d+ subtests? failed$/.test(err[0] ?? '')) failures.push({ name: m[1], file, lines: err });
      file = '';
    }
  }
  if (count.fail === undefined && failures.length === 0) return null;
  return { failures, failed: Number(count.fail ?? failures.length), counts: `node --test: ${count.pass ?? '?'} passed, ${count.fail ?? failures.length} failed${count.tests ? ` of ${count.tests}` : ''}` };
}

/** vitest: the `Failed Tests` block's ` FAIL  <file> > <name>` headers, and its `Tests  …` summary. */
function parseVitest(lines) {
  const failures = [];
  const seen = new Set();
  let counts = null;
  lines.forEach((l, i) => {
    const t = /^\s*Tests\s{2,}(\S.*)$/.exec(l);
    if (t && /\b\d+ (?:failed|passed)\b/.test(t[1])) counts = `vitest: ${t[1].trim()}`;
    const m = /^\s*FAIL\s+(\S+) > (.+)$/.exec(l);
    if (!m || seen.has(l.trim())) return;
    seen.add(l.trim());
    failures.push({ name: m[2].trim(), file: m[1], lines: firstLines(lines, i + 1, (x) => /^\s*FAIL\s/.test(x) || x.includes('⎯')) });
  });
  return counts || failures.length ? { failures, failed: Number(/\b(\d+) failed/.exec(counts ?? '')?.[1] ?? failures.length), counts } : null;
}

/** Playwright (list or line reporter): the closing `  N) [project] › file:line:col › name` blocks and their counts. */
function parsePlaywright(lines) {
  // ⏱ 2026-10-12 · review of #447, finding 3: `  3 passed` is ordinary output too, so nothing is read before the
  // runner's own `Running N tests using M workers` header.
  const start = lines.findIndex((l) => /^Running \d+ tests? using \d+ workers?/.test(l));
  if (start < 0) return null;
  const failures = [];
  const count = [];
  let failed = 0;
  const run = lines.slice(start);
  run.forEach((l, i) => {
    const c = /^\s+(\d+) (failed|flaky|passed|skipped|did not run)(?: \(.*\))?$/.exec(l);
    if (c) count.push(`${c[1]} ${c[2]}`);
    if (c?.[2] === 'failed') failed = Number(c[1]);
    const m = /^\s+\d+\) (?:\[[^\]]+\] › )?(\S+?:\d+:\d+) › (.+)$/.exec(l);
    if (!m) return;
    failures.push({ name: trimRule(m[2]), file: m[1], lines: firstLines(run, i + 1, (x) => /^\s+\d+\) |^\s+\d+ (?:failed|flaky|passed)/.test(x)) });
  });
  return count.length || failures.length ? { failures, failed: Math.max(failed, failures.length), counts: count.length ? `playwright: ${count.join(', ')}` : null } : null;
}

// ⏱ 02d45c59 · bl-cix3-1-aw202611250125 (row O-E2E-REPORT-JOB-FAILS-ON-RED-LEG-1120). `flutter drive` with the
// integration_test driver prints ONE line, `result {"result":"false","failureDetails":["{\"methodName\":…,
// \"details\":…}"]}`: each failure is a JSON string inside the JSON, its assertion escaped. No reader read it and no
// FINDING pattern matches it, so e2e.yml run 44693886744's red leg reached the private home as `(last line)
// Application finished.` while `Expected: not <200>` and `flow_steps.dart 1363:3` sat unread in the cut tail.
/** The driver's line, after an optional `<package>: ` prefix: only its fixed head is matched, the JSON is parsed. */
const DRIVE_RESULT_HEAD = /^(?:[\w.-]+: )?result \{/;
/** A stack frame `<file>.dart <line>:<col>` (the web and VM formats), the first of the test's own code. */
const DRIVE_FRAME = /^(\S+\.dart) (\d+):\d+(?:\s|$)/;
const DRIVE_FRAMEWORK = /^(?:dart-sdk\/|dart:|package:(?:matcher|flutter_test|test_api|test|flutter|integration_test|stack_trace|async)\/)/;

/** One `failureDetails` entry: its test's name, the first frame of the test's own code, the thrown text. */
function driveFailure(entry) {
  let d = entry;
  if (typeof entry === 'string') {
    try {
      d = JSON.parse(entry);
    } catch {
      return { name: '(an integration test whose failure is not JSON)', file: '', lines: firstLines(entry.split('\n'), 0, () => false) };
    }
  }
  const name = typeof d?.methodName === 'string' && d.methodName ? d.methodName : '(an integration test with no name)';
  const text = String(d?.details ?? '').split('\n');
  const thrown = text.findIndex((l) => /^The following .* was thrown\b/.test(l));
  const lines = firstLines(text, thrown + 1, (x) => /^When the exception was thrown|^═/.test(x));
  let file = '';
  for (const l of text) {
    const m = DRIVE_FRAME.exec(l.trim());
    if (m && !DRIVE_FRAMEWORK.test(m[1])) {
      file = `${m[1]}:${m[2]}`;
      break;
    }
  }
  return { name, file, lines };
}

/** `flutter drive` + integration_test: the driver's `result {…}` line(s), each failure from its failureDetails. */
function parseFlutterDrive(lines) {
  const failures = [];
  let runs = 0;
  let red = 0;
  for (const l of lines) {
    const head = DRIVE_RESULT_HEAD.exec(l);
    if (!head) continue;
    let r;
    try {
      r = JSON.parse(l.slice(head[0].length - 1));
    } catch {
      continue;
    }
    if (!r || typeof r !== 'object' || !('result' in r)) continue;
    runs += 1;
    if (r.result === true || r.result === 'true') continue;
    red += 1;
    for (const f of Array.isArray(r.failureDetails) ? r.failureDetails : []) failures.push(driveFailure(f));
  }
  if (runs === 0) return null;
  return { failures, failed: Math.max(red, failures.length), counts: `flutter drive (integration_test): ${runs - red} passed, ${red} failed run(s)${failures.length ? `, ${failures.length} failing test(s)` : ''}` };
}

/**
 * The failing tests and counts in a red step's output and its machine-readable result files: a JSON result
 * wins over its text, and a test named by two readers is named once. Null when the output holds no test results.
 */
export function testFailures(captured, resultFiles = [], clean = (s) => s) {
  const lines = captured.replace(ANSI, '').split('\n').map((l) => l.replace(/\r$/, ''));
  const found = [];
  const silent = [];
  for (const r of resultFiles) {
    const got = parseDartJson(r.text, clean);
    if (got) found.push({ ...got, counts: `flutter test (${r.name}): ${got.counts}` });
    else silent.push(`flutter test (${r.name}): no result in its file: what it ran, and what failed, is not known`);
  }
  // The text is read too: a step can run more than one runner, and a result file is written only by the legs that ask.
  const fromText = [parseDartText, parseDartGithub, parseNodeTap, parseNodeSpec, parseVitest, parsePlaywright, parseFlutterDrive].map((p) => p(lines)).filter(Boolean);
  if (found.length === 0) found.push(...fromText);
  else {
    // ⏱ 2026-10-12 · review of #447, finding 4: a package that died before its reporter wrote JSON (a compile
    // error, a crash) still names its `[E]` tests in the text, so only a text failure the JSON already names
    // is dropped — by file and name — and the text's counts give way to the files'.
    const inJson = new Set(found.flatMap((r) => r.failures).map((f) => `${f.file.replace(/:\d+$/, '')}\0${f.name}`));
    // A one-suite run prints no path before a test's name (either text reporter), so a text failure with no file
    // is the JSON's when the JSON names it at all.
    const namesInJson = new Set(found.flatMap((r) => r.failures).map((f) => f.name));
    const known = (f) => inJson.has(`${f.file}\0${f.name.replace(/^\S+\.dart: /, '')}`) || (!f.file && namesInJson.has(f.name));
    for (const r of fromText) {
      if (!r.dart) found.push(r);
      else found.push({ ...r, counts: null, failures: r.failures.filter((f) => !known(f)) });
    }
  }
  // ⏱ 2026-10-12 · review of #447, finding 3: a guard's `12:30 +5: deploying` or `  3 passed` is not a test run that
  // failed. The block is written only when a failing test was read or a runner counted one.
  if (!found.some((r) => r.failures.length > 0 || r.failed > 0)) return null;
  const failures = [];
  const seen = new Set();
  for (const f of found.flatMap((r) => r.failures)) {
    const key = `${f.file}\0${f.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    failures.push(f);
  }
  return { failures, counts: [...found.map((r) => r.counts).filter(Boolean), ...silent] };
}

/** The room a text is given before a later one is served: about two exception blocks, so ordinary failures stay whole. */
const FAILURE_FAIR_BYTES = 640;
/**
 * The failures block of a red section: within MAX_FAILURES and FAILURES_MAX_BYTES, the rest counted, never silently
 * dropped. Every NAME gets its room before any text does, so one test's long text never costs another its name. Then every
 * text gets its first lines, in order: up to a fair share, and the room left over goes to those that were cut. A text that
 * does not fit is cut to fit and says how many lines are missing.
 */
export function failuresBlock(found) {
  const out = [`#### failing tests (${found.failures.length})`, ''];
  const size = (l) => Buffer.byteLength(l) + 1;
  const note = size(`    ${moreLines(99999)}`);
  const named = [];
  let room = FAILURES_MAX_BYTES;
  for (const f of found.failures.slice(0, MAX_FAILURES)) {
    const head = `✖ ${clip(f.name)}${f.file ? ` — ${clip(f.file)}` : ''}`;
    const cost = size(head) + (f.lines.length ? note : 0);
    if (cost > room) break;
    room -= cost;
    const cut = MORE_LINES.exec(f.lines.at(-1) ?? '');
    named.push({ head, lines: (cut ? f.lines.slice(0, -1) : f.lines).map((l) => `    ${l}`), missing: Number(cut?.[1] ?? 0), shown: 0, bytes: 0 });
  }
  const grow = (t, cap) => {
    while (t.shown < t.lines.length) {
      const next = size(t.lines[t.shown]);
      if (next > room || t.bytes + next > cap) return;
      t.bytes += next;
      room -= next;
      t.shown += 1;
    }
  };
  const fair = Math.max(FAILURE_FAIR_BYTES, Math.floor(room / Math.max(1, named.length)));
  for (const cap of [fair, Infinity]) for (const t of named) grow(t, cap);
  for (const t of named) {
    // DART_WHOLE closes a text that is all there, in the room its note would have taken; a cut text never shows it.
    const closed = t.lines.at(-1) === `    ${DART_WHOLE}`;
    const lines = closed ? t.lines.slice(0, -1) : t.lines;
    const missing = Math.max(0, lines.length - t.shown) + t.missing;
    out.push(t.head, ...lines.slice(0, t.shown), ...(missing ? [`    ${moreLines(missing)}`] : closed ? [t.lines.at(-1)] : []));
  }
  const shown = named.length;
  if (shown < found.failures.length) out.push(`(${found.failures.length - shown} more failing test(s) not shown; see the counts)`);
  if (found.failures.length === 0) out.push('(the runner reported failures, but no failing test could be read from its output)');
  out.push('', '#### counts', '', ...(found.counts.length ? found.counts.map(oneLine) : ['(no counts in the output)']), '');
  return out;
}

// ⏱ 2026-11-11 · fix1110b #1 (row O-RED-DETAIL-COMPLETE). The failures-first head named failing TESTS only. A guard
// runner (affected-guards: ~1,350 status lines) reports its one ✗ line in the MIDDLE of its output, so the 400-line
// tail lost it on both club-1110 rehearsals and the fix lanes guessed. A red section now opens with every FINDING line
// of the whole output, from any tool, by its line number, within FINDINGS_MAX_BYTES, the rest counted, never dropped
// silently. A red step whose output matches no finding pattern names its last non-blank line instead (said so), so no
// red section is ever without the line that most likely says why.
/**
 * What a finding line is: a guard's ✗/✖/❌, a FINDING or FAIL/FAILED verdict, a TAP `not ok`, an `Error:` (any case
 * before the colon, at a word start), a TypeScript `error TS1234`, a runner `##[error]` / `::error`, an `exit N`
 * (N ≥ 1) verdict line, and the crash shapes that name no verdict word (improvement IMP-Q08: a red step whose only
 * line was one of these reached the report as LOST DETAIL): a thrown class (`TypeError:`, `SyntaxError:`,
 * `Error [ERR_MODULE_NOT_FOUND]:`, Python's `KeyError:` / `ValueError:`), git's `fatal:`, Go's `panic:`, a Python
 * `Traceback`, `npm ERR!`, a line that STARTS with 🔴 (a passing `✔ 🔴 <red control>` test name is not one) and a `COVERAGE LOST` verdict. Literal alternatives, no nested quantifier: linear on a long line, and only the first
 * FINDING_SCAN_CHARS of a line are read.
 */
export const FINDING = /(?:[✗✖❌]|^\s*🔴|\bFINDINGS?\b|\bFAIL(?:ED|URE)?\b|^\s*not ok\b|(?:^|[\s:(\[])(?:error|Error|ERROR):|\berror TS\d|##\[error\]|::error\b|\bexit(?:ed)?(?: with)?(?: code)? [1-9]|\b(?:[A-Z][A-Za-z]{0,40})?(?:Error|Exception)(?: \[[A-Z0-9_]{1,60}\])?:|^\s*(?:fatal|panic):|^Traceback \(most recent call last\)|\bnpm ERR!|\bCOVERAGE LOST\b)/;
const FINDING_SCAN_CHARS = 2000;
/** The finding lines block stays within this; the rest are counted. */
export const FINDINGS_MAX_BYTES = 6 * 1024;
/** The mark each finding line carries in the detail (tooling/ci/shell-report.py FINDING_MARK keeps these lines first). */
export const FINDING_MARK = '» ';
/**
 * ⏱ 2026-11-11 · fix1110b round 2 (lead re-review, part 2: FAIL CLOSED). The mark of the no-match fallback line. It is
 * NOT FINDING_MARK: the last output line is a guess at why the step failed, not a finding, and shell-report.py
 * has_detail counts only FINDING_MARK lines (and a stored full log) as detail.
 */
export const LAST_LINE_MARK = '(last line) ';
/** IMP-Q08: the fallback's one line when the red step printed nothing at all, so its section is never a bare header. */
export const NO_OUTPUT_LINE = `${LAST_LINE_MARK}the step printed nothing on stdout or stderr before it exited`;

/** PURE. Every finding line of `text`: [{n (1-based line number), text}], in output order. */
export function findingLines(text) {
  const out = [];
  const lines = text.replace(ANSI, '').split('\n');
  lines.forEach((l, i) => {
    const s = l.replace(/\r$/, '');
    if (s.trim() && FINDING.test(s.slice(0, FINDING_SCAN_CHARS))) out.push({ n: i + 1, text: s.trim() });
  });
  if (out.length === 0) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const s = lines[i].replace(/\r$/, '').trim();
      if (s) return { lines: [{ n: i + 1, text: s }], fallback: true };
    }
    return { lines: [], fallback: true };
  }
  return { lines: out, fallback: false };
}

/** The finding lines block of a red section: within FINDINGS_MAX_BYTES, the rest counted ("N more finding lines"). */
export function findingsBlock(found) {
  if (found.lines.length === 0) return ['#### finding lines (none: the step printed nothing)', '', NO_OUTPUT_LINE, ''];
  const head = found.fallback ? '#### finding lines (none matched a finding pattern; the last output line)' : `#### finding lines (${found.lines.length})`;
  const out = [head, ''];
  let bytes = 0;
  let shown = 0;
  for (const f of found.lines) {
    const line = `${found.fallback ? LAST_LINE_MARK : FINDING_MARK}L${f.n}: ${clip(f.text)}`;
    const size = Buffer.byteLength(`${line}\n`);
    if (bytes + size > FINDINGS_MAX_BYTES) break;
    out.push(line);
    bytes += size;
    shown += 1;
  }
  if (shown < found.lines.length) out.push(`(${found.lines.length - shown} more finding lines in the full log)`);
  out.push('');
  return out;
}

// ⏱ 2026-11-11 · fix1110b #2 (row O-RED-DETAIL-COMPLETE). A red step's section is a summary; the owner's standard is
// a log as complete as a public repository's job log, kept private. So a red step also leaves its WHOLE output, masked
// as the section is, in $RUNNER_TEMP/RED_LOG_DIR/<name>.log, and its section says so on one RED_LOG_PENDING line. The
// job's red-log step (tooling/ops/bridge-artifact.mjs red-logs) stores each such file in the bridge's private home
// (POST /artifact) and writes a receipt beside it; the hand-off (tooling/ci/shell-report.py handoff) turns the line
// into `full log: stored <key> …` or `full log: NOT stored (<why>)` before it seals the detail.
/** The directory under RUNNER_TEMP a red step's full masked log is left in. */
export const RED_LOG_DIR = 'nikatru-red-logs';
/** The section line a red step's full log is named on until the hand-off says where it went. */
export const RED_LOG_PENDING = 'full log: pending upload (red-log ';

/** The env a generated quiet step of a MATRIX job carries its leg in (gen-public-shell.mjs stepLegEnv: `strategy.job-index`).
 *  Every leg of a matrix runs the same step under the same `--name`, so without it N red shards each leave a log of the
 *  SAME file name, and the report job, which answers each detail's `full log:` line by that file name
 *  (tooling/ci/shell-report.py store_red_logs), gives every shard the answer of the last one it stored. */
export const STEP_LEG_ENV = 'NIKATRU_STEP_LEG';
/** PURE. The base a red step's full log is written under: `<name>(<leg>)` in a matrix leg, else `<name>`. A leg that is not
 *  a small decimal (unset, empty, text) adds nothing. The public `RED <name> exit N` line keeps `<name>` as it is, so
 *  tooling/ops/guard-yield.mjs SEALED_RED still parses it. `(` `)` are in STEP_NAME and in shell-report.py RED_LOG_FILE. */
export function redLogBase(name, env = {}) {
  const leg = String(env?.[STEP_LEG_ENV] ?? '');
  return /^(0|[1-9][0-9]{0,2})$/.test(leg) ? `${name}(${leg})` : name;
}

/**
 * Writes the masked full log of a red step, exclusively (`wx`: a name already taken by an earlier step of the job is
 * never overwritten); returns the file's base name (`<name>.log`, `<name>-2.log` …), or null when it could not write
 * (the section then names no log, and the report says LOST DETAIL if nothing else names the failure).
 */
export function writeRedLog(dir, name, text) {
  try {
    mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 100; i += 1) {
      const base = i === 1 ? `${name}.log` : `${name}-${i}.log`;
      try {
        writeFileSync(join(dir, base), text, { flag: 'wx' });
        return base;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
  } catch {
    // no full log: the detail section stands without its line
  }
  return null;
}

// ⏱ 2026-11-11 · fix1110b round 4 (lead final re-review, BLOCKER). The detail's STRUCTURE is the lines this wrapper
// writes: section headers (`### RED|NOTE`), `####` block heads, FINDING_MARK / LAST_LINE_MARK lines, `✖ ` failing tests
// and the `full log: ` line. A step's own output (its tail, its step summary, a note) is untrusted text: a line of it
// shaped like any of those would fake a section or a mark for tooling/ci/shell-report.py. Such a line is kept, prefixed
// with OUTPUT_ESCAPE, so nothing the step printed can ever be read as structure.
export const OUTPUT_ESCAPE = '  ';
const STRUCTURE = /^(?:#{1,6} |» |✖ |full log: |\(last line\) )/;
/** PURE. `text` with every line shaped like detail structure prefixed by OUTPUT_ESCAPE. */
// fix1110b round 5: split on every LINE_BREAK (a progress bar's lone CR included), so a line hiding behind a CR is
// escaped too; the lines are joined with '\n', so no other break reaches the detail.
export const escapeOutput = (text) => text.split(LINE_BREAK).map((l) => (STRUCTURE.test(l) ? `${OUTPUT_ESCAPE}${l}` : l)).join('\n');

/** The detail section for one GREEN step's `DETAIL_PREFIX` lines. */
export function noteSection(name, notes, values) {
  return `${[`### NOTE ${name}`, '', ...notes.map((n) => escapeOutput(mask(n, values))), ''].join('\n')}\n`;
}

/**
 * The detail section for one red step. When the output holds test results, the failing tests and the counts
 * come FIRST and the tail follows under OUTPUT_TAIL_MARK; masking covers every part, the names included.
 */
export function detailSection(name, code, captured, summary, values, resultFiles = [], drill = false, redLog = null) {
  const t = tail(captured);
  const parts = [`### RED ${name} exit ${code}`, '', ...(drill ? [RED_DRILL_BANNER, ''] : [])];

  // Masked BEFORE it is read, so a clipped line can never leave half a secret showing.
  const masked = mask(captured, values);
  const found = testFailures(masked, resultFiles.map((r) => ({ name: r.name, text: mask(r.text, values) })), (t) => mask(t, values));
  if (found) parts.push(...failuresBlock(found).map((l) => mask(l, values)));
  // fix1110b #1: then the finding lines of the WHOLE output, from any tool, above the tail, read from the masked text.
  const findings = findingsBlock(findingLines(masked));
  parts.push(...findings);
  // fix1110b #2: where the whole output is, last above the tail (shell-report.py keeps the line in every cut).
  if (redLog) parts.push(`${RED_LOG_PENDING}${redLog})`, '');
  if (found || findings.length || redLog) parts.push(OUTPUT_TAIL_MARK, '');
  if (t.cut) parts.push(`(last ${TAIL_LINES} lines; ${t.cut} earlier line(s) not shown)`, '');
  parts.push(escapeOutput(mask(t.text, values)), '');
  if (summary.trim()) parts.push('#### step summary', '', escapeOutput(mask(summary.trim(), values)), '');
  return `${parts.join('\n')}\n`;
}

/** The JSON result files a step's runners wrote to its RESULTS_ENV directory, name-sorted; one over RESULT_MAX_BYTES is not
 *  read, and stands as a file with no result in it. */
export function resultFiles(dir) {
  if (!existsSync(dir)) return [];
  return listDir(dir).filter((f) => f.endsWith('.json')).sort().flatMap((f) => {
    const fd = openSync(join(dir, f), 'r');
    try {
      const st = fstatSync(fd);
      return st.isFile() ? [{ name: f.replace(/\.json$/, ''), text: st.size > RESULT_MAX_BYTES ? '' : readFileSync(fd, 'utf8') }] : [];
    } finally {
      closeSync(fd);
    }
  });
}

/** The argv the runner's default shell would run `file` with, on `platform`. */
export function defaultShellArgv(file, platform = process.platform) {
  if (platform === 'win32') {
    // pwsh dot-sources only a .ps1, so the script is copied into a directory of its own.
    const ps1 = join(mkdtempSync(join(tmpdir(), 'quiet-ps1-')), 'step.ps1');
    const body = readFileSync(file, 'utf8');
    writeFileSync(ps1, `$ErrorActionPreference = 'stop'\n${body}\nif ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }\n`);
    return ['pwsh', '-command', `. '${ps1}'`];
  }
  return ['bash', '-e', file];
}

/** `--stdin-script` hands the step's script in as this process's stdin (a heredoc on the one line of the workflow): it is
 *  written to a file of this run, and its path becomes the command's last argument. The script then reads an EMPTY stdin,
 *  as a step on the runner does, never the rest of itself. */
export function scriptFromStdin(cmd, work, text) {
  const file = join(work, 'step.sh');
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  return [...cmd, file];
}

export function parseArgs(argv) {
  const out = { name: null, defaultShell: null, cmd: [], public: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      out.cmd = argv.slice(i + 1);
      break;
    }
    if (a === '--name') out.name = argv[++i] ?? null;
    else if (a === '--default-shell') out.defaultShell = argv[++i] ?? null;
    else if (a === '--public') out.public = true;
    else if (a === '--stdin-script') out.stdinScript = true;
    else return { error: `unknown argument ${a}` };
  }
  if (!out.name || !STEP_NAME.test(out.name)) return { error: '--name <name> is required: letters, digits and ._()- only' };
  if (out.defaultShell && out.cmd.length) return { error: 'give --default-shell <file> or -- <cmd...>, not both' };
  if (!out.defaultShell && out.cmd.length === 0) return { error: 'no command after --' };
  if (out.stdinScript && out.defaultShell) return { error: '--stdin-script needs the shell after --, not --default-shell' };
  return out;
}

/**
 * Runs the step. Returns {code, line}. `io` is for tests: {env, tempDir, stdout, platform, drainMs}.
 */
export async function runQuiet(opts, io = {}) {
  const env = io.env ?? process.env;
  const drainMs = io.drainMs ?? DRAIN_MS;
  // The detail goes to the job's own RUNNER_TEMP, where the job's hand-off step reads it. Off a runner
  // there is no such directory, and a fixed name in the shared temp dir is guessable, so it goes
  // to this step's private directory instead.
  const runnerTemp = io.tempDir ?? env.RUNNER_TEMP ?? null;
  const say = io.stdout ?? ((s) => process.stdout.write(s));
  const work = mkdtempSync(join(runnerTemp ?? tmpdir(), 'quiet-'));
  const logPath = join(work, `${opts.name}.log`);
  const summaryPath = join(work, `${opts.name}.summary.md`);
  writeFileSync(summaryPath, '');
  const resultsDir = join(work, 'results');
  mkdirSync(resultsDir);
  const script = opts.stdinScript ? (io.readScript ?? (() => readFileSync(0, 'utf8')))() : null;
  // A heredoc that arrived empty is a step that would do nothing and say ok: never a pass.
  if (script !== null && script.trim() === '') throw new Error('--stdin-script got no script on stdin');
  const cmd = opts.defaultShell ? defaultShellArgv(opts.defaultShell, io.platform) : script === null ? opts.cmd : scriptFromStdin(opts.cmd, work, script);
  const log = createWriteStream(logPath);
  const added = [];
  const notes = [];
  const evidence = [];
  let pending = '';
  const scan = (chunk) => {
    pending += chunk.toString('utf8');
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const l of lines) {
      const m = /^::add-mask::(.*)$/.exec(l.replace(/\r$/, ''));
      if (m) {
        added.push(m[1]);
        say(`${l}\n`);
      } else if (l.startsWith(EVIDENCE_PREFIX)) {
        evidence.push(l.slice(EVIDENCE_PREFIX.length));
      } else if (l.startsWith(DETAIL_PREFIX)) {
        notes.push(l.slice(DETAIL_PREFIX.length).replace(/\r$/, ''));
      } else if (opts.public && l.startsWith(PUBLIC_PREFIX)) {
        say(`${mask(l.slice(PUBLIC_PREFIX.length).replace(/\r$/, ''), maskValues(env, added))}\n`);
      }
    }
  };
  const started = Date.now();
  const code = await new Promise((done) => {
    let child;
    try {
      child = spawn(cmd[0], cmd.slice(1), { env: { ...env, GITHUB_STEP_SUMMARY: summaryPath, [RESULTS_ENV]: resultsDir }, stdio: [script === null ? 'inherit' : 'ignore', 'pipe', 'pipe'] });
    } catch (e) {
      log.write(`quiet-step: could not start ${cmd[0]}: ${e.message}\n`);
      done(127);
      return;
    }
    for (const s of [child.stdout, child.stderr]) {
      s.on('data', (c) => {
        log.write(c);
        scan(c);
      });
    }
    child.on('error', (e) => {
      log.write(`quiet-step: could not start ${cmd[0]}: ${e.message}\n`);
      done(127);
    });
    // 🔴 Settle on 'exit', never on 'close' alone (2026-10-09 · e2e-unhang). 'close' waits for every
    // holder of the stdout/stderr pipes, and a background grandchild the step started and never
    // reaped (E2E's `chromedriver &`) holds them for ever: the step then hung to the job's 30-minute
    // limit with its exit code already known. After 'exit' the pipes get DRAIN_MS to flush what the
    // child wrote, then are dropped.
    let settled = false;
    const settle = (c) => {
      if (settled) return;
      settled = true;
      done(c);
    };
    child.on('close', (c, signal) => settle(c ?? (signal ? 128 : 1)));
    child.on('exit', (c, signal) => {
      const verdict = c ?? (signal ? 128 : 1);
      const timer = setTimeout(() => {
        for (const s of [child.stdout, child.stderr]) s.destroy();
        log.write(`quiet-step: the command exited ${verdict}, but a process it left behind still held its output after ${drainMs} ms; stopped reading\n`);
        settle(verdict);
      }, drainMs);
      timer.unref();
    });
  });
  // A last line with no newline is still a line: an `::add-mask::` there must be passed
  // through and masked like any other.
  if (pending !== '') scan('\n');
  await new Promise((r) => log.end(r));
  const ms = Date.now() - started;
  // THE EVIDENCE LINE (header): printed whatever the verdict, closed-list words and numbers only.
  if (evidence.length) for (const l of evidenceLines(evidence)) say(`${l}\n`);
  // ⏱ 2026-11-07 · the forced-red drill (header): a green step the drill names goes red; a red one stays as it is.
  const drill = code === 0 && isRedDrill(env, opts.name);
  if (drill) return redStep({ opts, code: 1, logPath, summaryPath, runnerTemp, work, env, added, resultsDir, say, drill, notes });
  if (code === 0) {
    if (notes.length) appendFileSync(join(runnerTemp ?? work, DETAIL_FILE), noteSection(opts.name, notes, maskValues(env, added)));
    const line = `ok ${opts.name} ${ms}`;
    say(`${line}\n`);
    return { code, line };
  }
  return redStep({ opts, code, logPath, summaryPath, runnerTemp, work, env, added, resultsDir, say, drill: false, notes });
}

/** A red step's detail section and public line (`(drill)` when the drill forced it). */
function redStep({ opts, code, logPath, summaryPath, runnerTemp, work, env, added, resultsDir, say, drill, notes }) {
  const captured = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const summary = readFileSync(summaryPath, 'utf8');
  // A drilled step was green, so a `::nikatru-detail::` note it printed is kept, as its green run would have.
  if (drill && notes.length) appendFileSync(join(runnerTemp ?? work, DETAIL_FILE), noteSection(opts.name, notes, maskValues(env, added)));
  const values = maskValues(env, added);
  // fix1110b #2: the whole output, masked, for the job's red-log upload (only on a runner: off one nothing uploads).
  const redLog = runnerTemp ? writeRedLog(join(runnerTemp, RED_LOG_DIR), redLogBase(opts.name, env), mask(captured, values)) : null;
  appendFileSync(join(runnerTemp ?? work, DETAIL_FILE), detailSection(opts.name, code, captured, summary, values, resultFiles(resultsDir), drill, redLog));
  const line = `RED ${opts.name} exit ${code}${drill ? ' (drill)' : ''}`;
  say(`${line}\n`);
  return { code, line };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    // Nothing was run, so there is no verdict to pass through: not a pass, and not a red of the step's.
    console.error(`x COVERAGE LOST - quiet-step: ${opts.error}; nothing was run`);
    return 2;
  }
  try {
    return (await runQuiet(opts)).code;
  } catch (e) {
    console.error(`x COVERAGE LOST - quiet-step: ${String(e.message ?? e).slice(0, 200)}`);
    return 2;
  }
}

if (import.meta.main) process.exit(await main());
