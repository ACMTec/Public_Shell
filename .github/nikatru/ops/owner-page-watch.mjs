#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// owner-page-watch.mjs — THE OWNER PAGE THAT SURVIVES A CLOUDFLARE OUTAGE, A HOSTINGER OUTAGE AND A MAIL DRAIN.
//
// ⏱ 2026-10-17 · live-ops-containment (T-65, a constraint on PT P0-5's phone page). Every page this platform
// sends left through one of three things that fail together with what they report on:
//   · ntfy (the `nikatru-page` topic of tooling/ops/alarm-chains.json) is served from Box B THROUGH THE CLOUDFLARE
//     TUNNEL (tooling/edge/zone.json, ntfy.nikatru.com `proxied: true`) — a Cloudflare or a Hostinger outage takes
//     the page with the site; live-probe.mjs (the minute probe on the ops box) pages there, and runs there;
//   · the platform Worker's owner page (services/platform/src/lib/owner-page.ts) runs ON Cloudflare, pages only
//     after two six-hourly misses, and mails through Resend on the free key password resets share — a mail drain
//     loses it;
//   · GlitchTip's alerts run on Box B and relay through Resend.
// This runner is the second path, on neither: GitHub's runners probe the customer path (the rows of
// tooling/ops/live-probes.json, judged by live-probe.mjs's own `judge`, its `page-channel` row included), EVERY HOUR,
// and page when a row fails twice INSIDE the run (RECHECK_AFTER_MS apart: an hourly backstop has no next minute, and a
// single dropped request must not wake the owner) through:
//   1. OWNER_PAGE_PUSH_URL — a push endpoint that is on neither Cloudflare nor our boxes: the external monitor's
//      push API or a phone-push topic (docs/ops/owner-paging.md). A URL in our own zone, or on any host
//      tooling/edge/zone.json says Cloudflare fronts, is REFUSED (it is the tunnel), and a push that answers through Cloudflare (a `cf-ray` header) is a FINDING: delivered today,
//      lost in the outage it exists for. Optional bearer: OWNER_PAGE_PUSH_TOKEN.
//   2. OWNER_PAGE_HEARTBEAT_URL — the external uptime monitor's heartbeat (O-17, an owner account with its own
//      app or SMS). Beaten ONLY on a run that saw everything healthy and could page: a miss, a run that cannot
//      page, and GitHub Actions stopping altogether all end the beats, and the monitor pages by its own channel.
// Neither path uses Cloudflare, Hostinger or mail. The monitor ALSO probes the Worker itself (its own account's
// setting, O-17): this runner never stands in for it.
//
// Usage: node tooling/ops/owner-page-watch.mjs [--dry-run] [--probes <file>]
//   --dry-run  probe and judge, print the page it would send; send and beat nothing.
// ops-watch.yml's `alert` job pages through THIS file's channels() and zone rules too: tooling/ops/ops-issue.mjs --page-alert.
// Env (names only; values never printed): OWNER_PAGE_PUSH_URL, OWNER_PAGE_PUSH_TOKEN, OWNER_PAGE_HEARTBEAT_URL.
// Exit: 0 the run could page — every probe healthy (heartbeat beaten), or the page delivered. A probe that is DOWN
//       is a page, never a red run · 1 a FINDING: the page went out through Cloudflare · 2 COVERAGE LOST — the probes
//       unreadable, NEITHER channel configured (nothing can page: precondition O-17), a push URL in our own zone, or
//       a page owed and delivered on no channel.
// ─────────────────────────────────────────────────────────────────────────────
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { judge, liveAnswer, validateProbes } from './live-probe.mjs';
import { fetchWithBoundedRetry, isTransportFailure, nap, neverSent, sendWithBoundedRetry } from './bounded-retry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROBES_FILE = join(HERE, 'live-probes.json');
export const ENV_NAMES = Object.freeze({ push: 'OWNER_PAGE_PUSH_URL', pushToken: 'OWNER_PAGE_PUSH_TOKEN', heartbeat: 'OWNER_PAGE_HEARTBEAT_URL' });
/** Our zone's ONE source: its name and its DNS records, each saying whether Cloudflare fronts it (`proxied`). */
export const ZONE_FILE = join(HERE, '..', 'edge', 'zone.json');
/**
 * The id of the live-probes.json row that probes the page channel itself (the ntfy server every box-side page goes
 * to). Its loss is invisible to anything that pages through it, so only an off-box watch can say it; a probes file
 * without that row is refused (COVERAGE LOST), never a pass over everything else.
 */
export const PAGE_CHANNEL_ID = 'page-channel';

/** PURE. `{ zone, proxiedHosts }` from a parsed tooling/edge/zone.json; throws when it names no zone. */
export function zoneFacts(doc) {
  if (typeof doc?.zone !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(doc.zone)) throw new Error(`${ZONE_FILE} names no zone`);
  const proxiedHosts = (doc?.dns?.records ?? []).filter((r) => r?.proxied === true && typeof r?.name === 'string').map((r) => r.name.toLowerCase());
  return { zone: doc.zone.toLowerCase(), proxiedHosts };
}
// @ceiling none — a client-side request timeout, not a vendor limit
export const SEND_TIMEOUT_MS = 10_000;
/**
 * The blip filter, inside ONE run (review of #740, finding 2). live-probe.mjs pages on two consecutive failed
 * minute-runs ("a dropped TCP connection must never wake the owner"); an hourly run has no next minute, so every
 * row that fails is probed ONCE more after this pause and pages only if it fails again. 45 s: past a TCP reset and a
 * single edge retry, and well inside the job's 10 minutes.
 */
// @ceiling none — a local wait inside one run, not a vendor limit
export const RECHECK_AFTER_MS = 45_000;

/** PURE. The configured channels, or `{ error }`. A push URL must be https, outside OUR zone and on no host
 *  zone.json says Cloudflare fronts (`zone` is zoneFacts' answer). */
export function channels(env, { zone, proxiedHosts }) {
  const push = (env[ENV_NAMES.push] ?? '').trim() || null;
  const heartbeat = (env[ENV_NAMES.heartbeat] ?? '').trim() || null;
  for (const [name, url] of [[ENV_NAMES.push, push], [ENV_NAMES.heartbeat, heartbeat]]) {
    if (url === null) continue;
    let u;
    try {
      u = new URL(url);
    } catch {
      return { error: `${name} is not a URL` };
    }
    if (u.protocol !== 'https:') return { error: `${name} must be https` };
    const host = u.hostname.toLowerCase();
    if (host === zone || host.endsWith(`.${zone}`) || proxiedHosts.includes(host)) return { error: `${name} is in ${zone}, which Cloudflare fronts (the tunnel; tooling/edge/zone.json): a page through it is lost in the outage it is for` };
  }
  if (push === null && heartbeat === null) return { error: `neither ${ENV_NAMES.push} nor ${ENV_NAMES.heartbeat} is set, so NOTHING can page (precondition O-17: docs/ops/owner-paging.md)` };
  return { push, pushToken: (env[ENV_NAMES.pushToken] ?? '').trim() || null, heartbeat };
}

/** PURE. The page text: one line per probe that is down. */
export function composePage(down, at) {
  return [`NIKATRU DOWN (off-Cloudflare watch, ${at}): ${down.length} check(s) failing.`, ...down.map((d) => `- ${d.id}: ${d.why}${d.next ? ` NEXT: ${d.next}` : ''}`), 'What to do, per part: docs/ops/night-runbook.md. A deploy went out? docs/ops/rollback.md first.'].join('\n');
}

/**
 * PURE. Whether a page of these down rows must wake the owner. The minute runner's own words (live-probe.mjs `compose`),
 * for a watch that keeps no state and pages every hour: a once-per-state row (a stale status page, a market book) never
 * wakes; a `wakes: false` row (our alarm machine, no customer) wakes once, so not when the topic already holds its page
 * (`sentTitles`, null when it could not be read); every other row always does.
 */
export function wakesNow(down, rows, title, sentTitles) {
  const row = new Map(rows.map((r) => [r.id, r]));
  const loud = down.filter((d) => row.get(d.id)?.alert !== 'once-per-state');
  if (loud.some((d) => row.get(d.id)?.wakes !== false)) return true;
  return loud.length > 0 && !sentTitles?.includes(title);
}

/** PURE. Whether an answer came through Cloudflare. */
export const viaCloudflare = (headers) => Boolean(headers && (headers['cf-ray'] || /cloudflare/i.test(headers.server ?? '')));

/** PURE. `text` without the secrets it may quote: a token, or an address (its path is the secret part) whole or in part. */
export function redact(text, ...secrets) {
  const parts = secrets.filter(Boolean).flatMap((v) => (URL.canParse(v) && new URL(v).pathname.length > 1 ? [v, new URL(v).pathname] : [v]));
  return parts.reduce((acc, part) => acc.split(part).join('<redacted>'), String(text));
}

/**
 * ⏱ 4d92e5b6 · O-STD-OWNER-PUSH-ONE-SENDER(-CODEMOD): THE ONE SENDER of a CI-side owner page over OWNER_PAGE_PUSH_URL.
 * The hourly watch, kill-switch-dispatch.mjs, org-move.mjs --duty --page and ops-issue.mjs --page-alert all page through
 * it (it was ops-issue.mjs sendPushBounded, moved here; the one-shot sendPush it replaces is gone). The POST runs under
 * the shared send plan (bounded-retry.mjs sendWithBoundedRetry): re-sent only when it provably never left the runner,
 * so one dropped connection does not lose the page and no page is sent twice. `{ ok, status, headers, id? }` (headers
 * lower-cased; `id` the delivery id of a delivered page), never throws. tooling/ci/test/ops-bounded-retry.test.mjs
 * refuses a new one-shot or a per-file copy (B8c, ONE PAGE SENDER).
 * `wakes: false` is a page that can wait for the morning: ntfy `high`, loud by day, silent in Do Not Disturb. Only
 * `urgent` can break through it, and only once the phone allows it (docs/ops/owner-paging.md, "What rings at night").
 * ⏱ 90bac3b0 · review minor 10: a failed send carries the error's MESSAGE (the URL and the token cut out, never
 * printed), and `mayHaveBeenDelivered: true` when an attempt may have reached the push service: one that hung to the
 * ceiling or failed on the wire after the connect (the send plan re-sends only a never-sent connect error). Such a
 * page is NOT "refused / NOT paged" — the owner may well have it — and the error text says so.
 */
export async function sendPage(url, token, title, text, fetchImpl = globalThis.fetch, { quiet = false, wakes = true, actions, delay, ...opts } = {}) {
  const headers = { 'content-type': 'text/plain; charset=utf-8', title, priority: 'urgent', tags: 'rotating_light', ...(wakes ? {} : { priority: 'high', tags: 'warning' }), ...(quiet ? { priority: 'low', tags: 'repeat' } : {}), ...(actions ? { actions } : {}), ...(delay ? { delay } : {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  // Did any attempt get past the connect? An attempt still pending (the ceiling ended it) or one that failed on the
  // wire without being provably unsent may have delivered the page.
  let reachable = false;
  let pending = 0;
  const attempt = async (signal) => {
    pending += 1;
    try {
      return await fetchImpl(url, { method: 'POST', body: text, headers, signal });
    } catch (e) {
      if (!neverSent(e) && isTransportFailure(e)) reachable = true;
      throw e;
    } finally {
      pending -= 1;
    }
  };
  try {
    const res = await sendWithBoundedRetry(({ signal }) => attempt(signal), { timeoutMs: SEND_TIMEOUT_MS, slowPath: () => {}, ...opts });
    const out = { ok: res.ok, status: res.status, headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])) };
    if (res.ok) out.id = await deliveryId(res);
    return out;
  } catch (e) {
    const may = reachable || pending > 0;
    const why = redact(e?.message ? `${e.name ?? 'Error'}: ${e.message}` : e?.name ?? 'send failed', url, token);
    return { ok: false, status: 0, headers: {}, error: may ? `the page MAY HAVE BEEN DELIVERED (not sent again): ${why}` : why, mayHaveBeenDelivered: may };
  }
}

/**
 * ⏱ 4d92e5b6 · O-R52-OPS-001 (lead ruling 10:06:28Z, limb B): the delivery id ntfy gives a published message (its
 * JSON answer's `id`), so an unattended page leaves a record the lead can quote (alarm-chains.json chainsObserved).
 * Only a plain token ([A-Za-z0-9_-], at most 64) is taken: anything else — no body, not JSON, no id, a value that
 * could carry a `::` workflow command or a newline — is null, and the page is still delivered. Never throws.
 * (Moved with sendPage from ops-issue.mjs at ef32360b.)
 */
export async function deliveryId(res) {
  try {
    const id = JSON.parse(await res.text())?.id;
    const v = typeof id === 'number' ? String(id) : id;
    return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** How far back a page topic is read: ntfy keeps a message 12 h by default (docs.ntfy.sh/config, cache-duration). */
export const TOPIC_SINCE = '12h';

/** PURE. The messages in ntfy's answer to a poll (one JSON object a line), or null when the answer is not ntfy's. */
export function parseTopic(body) {
  const messages = [];
  for (const line of String(body).split('\n')) {
    if (line.trim() === '') continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      e = null;
    }
    if (e === null || typeof e !== 'object' || typeof e.event !== 'string') return null;
    if (e.event === 'message') messages.push(e);
  }
  return messages;
}

/** The page topic's cached messages: `{ messages }`, or `{ error }` (never the URL). Never throws. */
export async function readTopic(url, token, fetchImpl = globalThis.fetch, opts = {}) {
  try {
    const u = new URL(url);
    const got = await fetchWithBoundedRetry(
      ({ signal }) => fetchImpl(`${u.origin}${u.pathname}/json?poll=1&since=${TOPIC_SINCE}`, { redirect: 'manual', signal, headers: token ? { authorization: `Bearer ${token}` } : {} }),
      { ...opts, readBody: async (res) => ({ status: res.status, body: await res.text() }) },
    );
    if (got.status !== 200) return { error: `the topic answered HTTP ${got.status}` };
    const messages = parseTopic(got.body);
    return messages === null ? { error: "the answer is not ntfy's" } : { messages };
  } catch (e) {
    return { error: `the topic did not answer (${redact(e?.message || e?.name || 'error', url, token)})` };
  }
}

/** The default heartbeat: GET the monitor's URL, `{ ok, status }`, never throws. Under the same send plan as the page
 *  (one ceiling, SEND_TIMEOUT_MS: B8 refuses a second timer in an importer of the plan). */
export async function beat(url, fetchImpl = globalThis.fetch, opts = {}) {
  try {
    const res = await sendWithBoundedRetry(({ signal }) => fetchImpl(url, { method: 'GET', signal }), { timeoutMs: SEND_TIMEOUT_MS, slowPath: () => {}, ...opts });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, status: 0, error: redact(e?.message || e?.name || 'fetch failed', url) };
  }
}

/**
 * PURE. ONCE-PER-STATE between hourly runs (review of 947431e1, prior #1). A row with `alert: "once-per-state"` (the
 * status page's freshness, the market books) pages ONCE when it turns down and ONCE when it recovers, never every hour.
 * `prior` is the state file of the previous run (`{ rows: { <id>: "down" } }`, or null when there is none); `downIds`
 * the rows down after this run's second look; `rows` the probes document's rows. Returns:
 *   page      the down rows that still page this run (every row on the outage ladder; a once-per-state row only on
 *             its turn to down)
 *   held      the once-per-state rows still down from an earlier run: already paged, so neither paged nor counted
 *             against the heartbeat
 *   recovered the once-per-state rows down last run and up now: ONE recovery page
 *   next      the state to write (a turned row is written `down` only once its page is delivered: `markPaged`)
 * A row that left the probes file drops out of the state. No state file (first run, lost cache) is no history: a
 * down once-per-state row pages, as it would on its turn.
 */
export function oncePerStateStep(prior, downIds, rows) {
  const once = new Set(rows.filter((r) => r?.alert === 'once-per-state').map((r) => r.id));
  const was = new Set(Object.entries(prior?.rows ?? {}).filter(([id, v]) => v === 'down' && once.has(id)).map(([id]) => id));
  const down = new Set(downIds);
  const held = [...down].filter((id) => once.has(id) && was.has(id)).sort();
  const page = [...down].filter((id) => !held.includes(id)).sort();
  const recovered = [...was].filter((id) => !down.has(id)).sort();
  const keep = Object.fromEntries(held.map((id) => [id, 'down']));
  const turned = page.filter((id) => once.has(id));
  return { page, held, recovered, turned, next: { rows: keep } };
}

/** The size a once-per-state file may have: `{ rows: { <id>: "down" } }` for a handful of rows. */
// @ceiling none — a local file-shape bound, not a vendor limit
export const STATE_MAX_BYTES = 4096;
/** The default reader of the --state file: at most STATE_MAX_BYTES, a JSON object whose `rows` maps ids to the word
 *  `down`. Anything else throws, and the run treats it as no history (a down once-per-state row pages). The file comes
 *  from a cache entry, which is not authenticated: oncePerStateStep keeps only once-per-state ids from it, so the
 *  most a planted entry can do is hold back a once-per-state row's hourly page (the minute runner still pages it). */
export function readStateFile(path) {
  const text = readFileSync(path, 'utf8');
  if (Buffer.byteLength(text) > STATE_MAX_BYTES) throw new Error(`the state file is over ${STATE_MAX_BYTES} bytes`);
  const doc = JSON.parse(text);
  const rows = doc?.rows;
  if (rows === null || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('the state file has no `rows` object');
  for (const [id, v] of Object.entries(rows)) if (!/^[a-z0-9-]{1,64}$/.test(id) || v !== 'down') throw new Error(`the state file holds an entry that is not <id>: "down" (${id.slice(0, 64)})`);
  return { rows };
}

/** PURE. The state with the once-per-state rows whose page was delivered marked `down`. */
export function markPaged(next, turned) {
  return { rows: { ...next.rows, ...Object.fromEntries(turned.map((id) => [id, 'down'])) } };
}

/**
 * One run. Every effect is injectable (the tests pass fakes; nothing real is reached):
 *   answer(row, timeoutMs) → {status, body} | {error}   send(url, token, title, text, fetch, {wakes}) → {ok, status, headers}
 *   topic(url, token) → {messages} | {error}
 *   beat(url) → {ok, status}   readProbes() → the probes document   env, now() → Date, log(line)
 *   readState(path) → the previous run's once-per-state file or null   writeState(path, doc)
 * Returns `{ code, down, paged, beaten }`.
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    env = process.env,
    answer = liveAnswer,
    send = sendPage,
    topic = readTopic,
    beat: beatImpl = beat,
    now = () => new Date(),
    log = (line) => process.stdout.write(`${line}\n`),
    sleep = nap,
    readState = readStateFile,
    writeState = (path, doc) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, `${JSON.stringify(doc)}\n`)),
  } = deps;
  // Every flag is declared: an undeclared one (a mistyped --dry-run above all) is refused before any probe, page or
  // heartbeat, so a typo can never run the real thing.
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { 'dry-run': { type: 'boolean' }, probes: { type: 'string' }, state: { type: 'string' } }, allowPositionals: true, strict: true }));
  } catch (e) {
    log(`REFUSED, nothing probed, paged or beaten: ${e.message}\nusage: owner-page-watch.mjs [--dry-run] [--probes <file>] [--state <file>]`);
    return { code: 2, down: [], paged: false, beaten: false };
  }
  const dryRun = values['dry-run'] === true;
  const at = now().toISOString();
  const readProbes = deps.readProbes ?? (() => JSON.parse(readFileSync(values.probes ?? PROBES_FILE, 'utf8')));
  const readZone = deps.readZone ?? (() => JSON.parse(readFileSync(ZONE_FILE, 'utf8')));
  const lost = (msg, extra = {}) => (log(`COVERAGE LOST: ${msg}`), { code: 2, down: [], paged: false, beaten: false, ...extra });

  let doc;
  try {
    doc = readProbes();
  } catch (e) {
    return lost(`the probes file is unreadable: ${e.message}`);
  }
  const errors = validateProbes(doc);
  if (errors.length) return lost(`the probes file is invalid: ${errors.join('; ')}`);
  if (!doc.rows.some((r) => r.id === PAGE_CHANNEL_ID)) return lost(`the probes file has no \`${PAGE_CHANNEL_ID}\` row: the page channel itself would go unwatched`);
  let zone;
  try {
    zone = zoneFacts(readZone());
  } catch (e) {
    return lost(`the zone register is unreadable: ${e.message}`);
  }
  const ch = channels(env, zone);
  if (ch.error && !dryRun) return lost(ch.error);

  // ⏱ 84104c94 · O-R52-WEB-021: a freshness row (the status page's /status.json) is judged by THIS run's clock.
  const probe = (rows) => Promise.all(rows.map(async (row) => ({ id: row.id, ...(row.next ? { next: row.next } : {}), ...judge(row, await answer(row, doc.alerting.timeoutMs), { nowMs: now().getTime() }) })));
  const first = await probe(doc.rows);
  for (const r of first) log(`${r.ok ? 'ok  ' : 'miss'} ${r.id}: ${r.why}`);
  let down = first.filter((r) => !r.ok);
  if (down.length > 0) {
    // One more look at the rows that failed, after a pause: only a second miss pages.
    log(`${down.length} row(s) failed once — probing them again in ${RECHECK_AFTER_MS / 1000}s before any page.`);
    await sleep(RECHECK_AFTER_MS);
    const again = await probe(doc.rows.filter((row) => down.some((d) => d.id === row.id)));
    for (const r of again) log(`${r.ok ? 'ok  ' : 'DOWN'} ${r.id} (second look): ${r.why}`);
    down = again.filter((r) => !r.ok);
  }

  // Once-per-state between runs (oncePerStateStep): with --state, a once-per-state row pages on its turn and on its
  // recovery only. Without --state every down row pages every run, as before (a hand run keeps no history).
  const statePath = values.state ?? null;
  let step = null;
  if (statePath !== null) {
    let prior = null;
    try {
      prior = readState(statePath);
    } catch (e) {
      log(`no once-per-state history (${e?.code ?? e?.message ?? 'unreadable'}): a down once-per-state row pages on this run as on its turn.`);
    }
    step = oncePerStateStep(prior, down.map((d) => d.id), doc.rows);
    for (const id of step.held) log(`held ${id}: still down, paged on its turn (once-per-state); no page this run.`);
    down = down.filter((d) => step.page.includes(d.id));
  }
  const recovered = step?.recovered ?? [];
  const keepState = (doc2) => {
    if (statePath === null || dryRun) return;
    try {
      writeState(statePath, doc2);
    } catch (e) {
      log(`WARNING: the once-per-state file could not be written (${e?.message ?? e}): the next run pages its rows again.`);
    }
  };

  if (dryRun) {
    if (recovered.length) log(`DRY RUN — would send ONE recovery page: ${recovered.join(', ')}`);
    log(down.length ? `DRY RUN — would page:\n${composePage(down, at)}` : 'DRY RUN — all healthy; would beat the heartbeat.');
    if (ch.error) log(`NOTE: ${ch.error}`);
    return { code: down.length ? 1 : 0, down, paged: false, beaten: false };
  }

  if (down.length === 0) {
    let next = step?.next ?? { rows: {} };
    if (recovered.length) {
      const r = ch.push === null ? { ok: false, status: 0, error: `no ${ENV_NAMES.push}` } : await send(ch.push, ch.pushToken, `NIKATRU RECOVERED: ${recovered.join(', ')}`.slice(0, 120), `RECOVERED at ${at}: ${recovered.join(', ')} (once-per-state: paged once when it turned, once now).`, undefined, { wakes: false });
      if (r.ok) log(`RECOVERY PAGED: ${recovered.join(', ')}.`);
      else {
        log(`WARNING: the recovery page for ${recovered.join(', ')} was not delivered (${r.status ? `HTTP ${r.status}` : r.error}); the next run sends it again.`);
        next = markPaged(next, recovered);
      }
    }
    keepState(next);
    if (ch.heartbeat === null) {
      log(`ALL HEALTHY. No heartbeat configured (${ENV_NAMES.heartbeat}): the external monitor cannot see this watch stop (precondition O-17).`);
      return { code: 0, down, paged: false, beaten: false };
    }
    const b = await beatImpl(ch.heartbeat);
    if (!b.ok) return lost(`all healthy, but the heartbeat was refused (HTTP ${b.status}${b.error ? `, ${b.error}` : ''}): the monitor will page for a watch that is running`, { down });
    log('ALL HEALTHY. Heartbeat beaten.');
    return { code: 0, down, paged: false, beaten: true };
  }

  // A page is owed. The heartbeat is NOT beaten: its absence is the second channel.
  const text = `${composePage(down, at)}${recovered.length ? `\nRECOVERED: ${recovered.join(', ')}` : ''}`;
  log(`PAGE OWED:\n${text}`);
  const delivered = () => keepState(markPaged(step?.next ?? { rows: {} }, step?.turned ?? []));
  const undelivered = () => keepState(markPaged(step?.next ?? { rows: {} }, recovered));
  if (ch.push === null) {
    if (ch.heartbeat === null) return (undelivered(), lost('a page is owed and no channel is configured', { down }));
    log(`PAGED by withholding the heartbeat only (no ${ENV_NAMES.push}): the monitor pages after its own grace period.`);
    // One withheld beat is no delivered page, and a recovery has no channel: the turn stays owed, so the beat stays withheld.
    undelivered();
    return { code: 0, down, paged: true, beaten: false };
  }
  const title = `NIKATRU DOWN: ${down.map((d) => d.id).join(', ')}`.slice(0, 120);
  const soft = !wakesNow(down, doc.rows, title, [title]);
  const wakes = soft ? wakesNow(down, doc.rows, title, (await topic(ch.push, ch.pushToken)).messages?.map((m) => m.title) ?? null) : true;
  const sent = await send(ch.push, ch.pushToken, title, text, undefined, { wakes });
  if (!sent.ok) {
    undelivered();
    if (ch.heartbeat !== null) {
      log(sent.mayHaveBeenDelivered
        ? `WARNING: the push may have been delivered, its answer was lost (${sent.error}); the withheld heartbeat still pages.`
        : `WARNING: the push was refused (HTTP ${sent.status}${sent.error ? `, ${sent.error}` : ''}); the withheld heartbeat still pages.`);
      return { code: 2, down, paged: true, beaten: false };
    }
    if (sent.mayHaveBeenDelivered) return lost(`the page may have been delivered but its answer was lost (${sent.error}), so delivery is unconfirmed, and no heartbeat is configured`, { down });
    return lost(`the page could not be delivered (HTTP ${sent.status}${sent.error ? `, ${sent.error}` : ''}) and no heartbeat is configured`, { down });
  }
  delivered();
  if (viaCloudflare(sent.headers)) {
    log(`FINDING: the page was delivered, but ${ENV_NAMES.push} answered through Cloudflare (cf-ray): in a Cloudflare outage it is lost. Point it at a push service Cloudflare does not front.`);
    return { code: 1, down, paged: true, beaten: false };
  }
  log(`PAGED: the push answered HTTP ${sent.status}, off Cloudflare.`);
  return { code: 0, down, paged: true, beaten: false };
}

const isThisModule = () => {
  try {
    return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};
if (isThisModule()) {
  main().then(
    (r) => process.exit(r.code),
    (e) => {
      process.stdout.write(`COVERAGE LOST: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
