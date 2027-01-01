// ─────────────────────────────────────────────────────────────────────────────
// run-jobs.mjs — the ONE reader of a GitHub Actions run's WHOLE job list.
// Pure given `fetchPage(page)`: no network, no filesystem, no exit.
//
// `GET /repos/<o>/<r>/actions/runs/<id>/jobs` caps `per_page` at 100, and a
// ci.yml run on main now carries more (measured 2026-10-05, run 37226679788:
// 177 jobs under `filter=all` over its two attempts, 91 under `filter=latest`,
// which grows with every call child). A reader that takes ONE page reads every job on page 2 as
// ABSENT — a silent green wherever absent is neutral — or, where the reader
// checks `total_count`, a COVERAGE LOST every week (ops-watch run 37340481875,
// "Failed-run ledger and guard yield", 2026-10-05). So the pages are walked
// until the jobs collected equal `total_count`, bounded by ceil(total / 100) + 1
// pages and by RUN_JOB_PAGES, and a list that still does not add up THROWS —
// never a short answer.
//
// ⏱ 2026-10-13 (fix/jobs-api-page-size): the page is 50, NOT the API's ceiling of 100.
// Measured by curl against CI run 38472512528 (PR #558, 3 attempts, ~70 jobs):
// `jobs?per_page=100&filter=latest` answered HTTP 502 to 4 of 8 reads (and 6 of 12
// earlier), `per_page=50` 8 of 8 ok, `per_page=30` 8 of 8 ok — GitHub times out
// building a 100-job page of a heavy run while githubstatus.com reads green. That
// red the report job, lane-guards.security-scan.16 (COVERAGE LOST) and
// autopilot-watch the same night. Every reader of a run's job list takes its page
// size from JOB_PAGE_SIZE below, and jobsPagePath refuses a URL that asks otherwise.
//
// Used by tooling/ci/assert-ops-register.mjs (ADR 095 §4), tooling/ops/triage-failed-runs.mjs,
// safe-rerun.mjs and tooling/autopilot/watch.mjs (and tooling/ci/land-next.mjs,
// until it was retired on 2026-10-06).
// ─────────────────────────────────────────────────────────────────────────────

/** The page size of EVERY read of a run's job list: half the API's ceiling of
 *  100, which GitHub answers with a 502 on a heavy run (see the block above). */
export const JOB_PAGE_SIZE = 50;

/** Pages of JOB_PAGE_SIZE read before a run's job list is refused as too long to
 *  walk: 19 pages with one to spare, 950 jobs, as 10 pages of 100 read before. */
export const RUN_JOB_PAGES = 20;

/** PURE. The most pages a list of `total` jobs may take: every full page, the
 *  partial one, and ONE more for a job added between two page reads. */
export function jobPageBound(total, { size = JOB_PAGE_SIZE, pages = RUN_JOB_PAGES } = {}) {
  return Math.min(pages, Math.ceil(total / size) + 1);
}

/** PURE. Page `page` of a job-list URL: page 1 keeps the URL it always had.
 *  Throws on a `base` that does not ask for `per_page=JOB_PAGE_SIZE`, so no reader
 *  can drift back to a page GitHub cannot build. */
export function jobsPagePath(base, page) {
  if (!new RegExp(`[?&]per_page=${JOB_PAGE_SIZE}(&|$)`).test(base)) throw new Error(`a run's job list is read in pages of ${JOB_PAGE_SIZE} (run-jobs.mjs JOB_PAGE_SIZE), and ${base} asks otherwise`);
  return page > 1 ? `${base}&page=${page}` : base;
}

/** PURE given `fetchPage(page)` (1-based; each call is one request, so a
 *  caller's request ceiling counts every page). One run's WHOLE job list, as
 *  `{ total_count, jobs }`. Throws when a page carries no `jobs` array or no
 *  integer `total_count`, when a page comes back empty short of the total, and
 *  when the bounded pages still do not add up to the total. */
export async function collectRunJobs(runId, fetchPage, shape = {}) {
  const st = { jobs: [], total: null };
  for (let page = 1; st.total === null || page <= jobPageBound(st.total, shape); page++) {
    if (takeJobsPage(st, await fetchPage(page), page, runId)) return { total_count: st.total, jobs: st.jobs };
  }
  return shortJobList(st, runId, shape);
}

/** ⏱ 2026-11-14 · fix-land-proof-gate-1114: the SAME walk for a synchronous caller (tooling/ops/land-merge.mjs reads a
 *  branch proof's jobs inside its synchronous gate): `fetchPage(page)` returns the page body itself. One page rule
 *  (takeJobsPage / shortJobList) for both, never a second copy. */
export function collectRunJobsSync(runId, fetchPage) {
  const st = { jobs: [], total: null };
  for (let page = 1; st.total === null || page <= jobPageBound(st.total); page++) {
    if (takeJobsPage(st, fetchPage(page), page, runId)) return { total_count: st.total, jobs: st.jobs };
  }
  return shortJobList(st, runId);
}

/** PURE. Takes one page into `st`; true when the list is whole. Throws on a malformed or short page. */
function takeJobsPage(st, body, page, runId) {
  if (!Array.isArray(body?.jobs)) throw new Error(`the job list of run ${runId} came back without a jobs array (page ${page})`);
  if (!Number.isInteger(body?.total_count)) throw new Error(`the job list of run ${runId} came back without a total_count, so a job past page ${page} would read as absent`);
  st.total = body.total_count;
  st.jobs.push(...body.jobs);
  if (st.jobs.length >= st.total) return true;
  if (body.jobs.length === 0) throw new Error(`run ${runId} reports ${st.total} job(s) and page ${page} came back empty after ${st.jobs.length}`);
  return false;
}

/** Throws: the bounded pages ran out before the list added up. */
function shortJobList({ jobs, total }, runId, { size = JOB_PAGE_SIZE, pages = RUN_JOB_PAGES } = {}) {
  // The real cap is (pages - 1) pages: past it the bound has no spare page left for a job added mid-walk.
  if (Math.ceil(total / size) + 1 > pages) throw new Error(`run ${runId} lists ${total} jobs, more than the ${(pages - 1) * size} that ${pages} pages read with one to spare, and ${jobs.length} came back, so the rest would read as absent`);
  throw new Error(`run ${runId} reports ${total} job(s) but ${jobPageBound(total, { size, pages })} page(s) carried ${jobs.length}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// THE GATEWAY FALLBACK (row O-PR-RECHECK-502-ON-BIG-RUNS, its ALSO limb; lane fixfirst-prior-run-502-1202).
// A pages-of-50 read of a heavy run's `/runs/<id>/jobs` can still answer 502 on EVERY bounded re-ask: three
// import-only dispatches of translations wave 46713437809 (515 jobs) were refused "UNKNOWN (HTTP 502)" in the plan
// step, while the row's own measurement (CI run 43919246308) had pages of 30 and `attempts/<n>/jobs` answer 200
// where the run-level list kept answering 502. So a reader that hits a gateway refusal (502/503/504) re-walks the
// SAME run's latest attempt as `/runs/<id>/attempts/<n>/jobs` in pages of FALLBACK_JOB_PAGE_SIZE, under its own
// ceiling. Every other failure — a 4xx, a short list, a malformed page — is final, and a fallback that fails too
// THROWS naming both reads: never a short answer. JOB_PAGE_SIZE stays the FIRST ask of every reader (the guard
// assert-run-jobs-reader.mjs J1 holds them to it); only this module asks for the smaller page, and pr-recheck.sh (a
// shell step, which cannot import it; J1 admits FALLBACK_JOB_PAGE_SIZE in a workflow read, nothing smaller).
// ─────────────────────────────────────────────────────────────────────────────

/** The fallback page: GitHub answered every page of 30 on the runs where 50 and 100 answered 502. */
export const FALLBACK_JOB_PAGE_SIZE = 30;
/** @ceiling 33 pages of 30 = 32 read with one to spare = 960 jobs, the ~950 RUN_JOB_PAGES × JOB_PAGE_SIZE reads (a wave
 *  is at most 2 × 256 matrix jobs plus a handful: 515 measured on run 46713437809, 19 pages). Past it the list THROWS. */
export const FALLBACK_JOB_PAGES = 33;

/** PURE. A failure that is a gateway refusal (HTTP 502, 503 or 504): its `status`, or its message in any of the readers'
 *  spellings (`HTTP 502`, `answered 502`, `GitHub API returned 502`). */
export const isGatewayRefusal = (err) =>
  (Number.isInteger(err?.status) && err.status >= 502 && err.status <= 504) ||
  /\b(?:HTTP |answered (?:HTTP )?|returned (?:HTTP )?)50[234]\b/.test(String(err?.message ?? err ?? ''));

/** PURE. Page `page` of the latest attempt's job list under `runPath` (`…/actions/runs/<id>`, or '' for a reader whose
 *  get() is already rooted at the run), in pages of FALLBACK_JOB_PAGE_SIZE. Throws on an attempt that is not a
 *  positive integer: the fallback never guesses which attempt it read. */
export function attemptJobsPagePath(runPath, attempt, page) {
  if (!Number.isInteger(Number(attempt)) || Number(attempt) < 1) throw new Error(`the attempts fallback needs the run's run_attempt (a positive integer), not ${JSON.stringify(attempt)}`);
  const base = `${runPath}/attempts/${Number(attempt)}/jobs?per_page=${FALLBACK_JOB_PAGE_SIZE}`;
  return page > 1 ? `${base}&page=${page}` : base;
}

/** One run's WHOLE job list, `{ total_count, jobs, via }`: `fetchPage(page)` reads the run-level list (pages of
 *  JOB_PAGE_SIZE) and, ONLY when that walk failed on a gateway refusal and the run's attempt is known,
 *  `fetchAttemptPage(page, attempt)` re-walks that attempt in pages of FALLBACK_JOB_PAGE_SIZE (`via: 'attempt'`).
 *  `attempt` is the run's run_attempt, or an async function that reads it (asked only on the fallback); when it cannot
 *  be had, the FIRST failure is thrown unchanged (its message and status). `note(line)` says the switch. */
export async function collectRunJobsOrAttempt(runId, { fetchPage, fetchAttemptPage, attempt, note = () => {} }) {
  try {
    return { ...(await collectRunJobs(runId, fetchPage)), via: 'run' };
  } catch (first) {
    if (!isGatewayRefusal(first) || !fetchAttemptPage || attempt == null) throw first;
    let n;
    try {
      n = Number(typeof attempt === 'function' ? await attempt() : attempt);
    } catch {
      throw first;
    }
    if (!Number.isInteger(n) || n < 1) throw first;
    note(`the job list of run ${runId} answered a gateway refusal (${first.message}); re-reading attempt ${n} in pages of ${FALLBACK_JOB_PAGE_SIZE}`);
    try {
      // review of #1815, c6 (fixlist-b-1221): GitHub's docs say only that attempts/<n>/jobs "Lists jobs for a specific
      // workflow run attempt"; they do not say whether a PARTIAL re-run's attempt lists the jobs it did not re-run, while
      // filter=latest is "jobs from the most recent execution". So the fallback does not assume they match: past attempt
      // 1 it also walks the earlier attempts, newest first, and keeps each job NAME's newest record. If attempt n lists
      // every job this is the same list; if it lists only the re-run jobs, the rest come from the attempt that ran them.
      const shape = { size: FALLBACK_JOB_PAGE_SIZE, pages: FALLBACK_JOB_PAGES };
      const newest = await collectRunJobs(runId, (page) => fetchAttemptPage(page, n), shape);
      if (n === 1) return { ...newest, via: 'attempt' };
      const keyOf = (j) => (typeof j?.name === 'string' ? `name:${j.name}` : `id:${j?.id}`);
      const seen = new Set(newest.jobs.map(keyOf));
      const jobs = [...newest.jobs];
      for (let k = n - 1; k >= 1; k--) {
        const older = await collectRunJobs(runId, (page) => fetchAttemptPage(page, k), shape);
        for (const j of older.jobs) if (!seen.has(keyOf(j))) { seen.add(keyOf(j)); jobs.push(j); }
      }
      return { total_count: jobs.length, jobs, via: 'attempt' };
    } catch (second) {
      throw Object.assign(new Error(`the job list of run ${runId} could not be read: ${first.message}; and its attempts/${n}/jobs fallback: ${second.message}`, { cause: first }), Number.isInteger(first?.status) ? { status: first.status } : {});
    }
  }
}

/** Attempts of one run read for its whole history: a run asked again more often THROWS, never a short answer. */
export const HISTORY_ATTEMPTS = 60;

/**
 * Every job of EVERY attempt of a run, `{ total_count, jobs }`: what `filter=all` lists. A big run asked again a few times passes
 * what one walk reads (run 51754477893 of main, 25 December 2026: 1006 jobs over five attempts, and the failure ledger
 * graded nothing), and GitHub ends one list at 1000, so such a run is read attempt by attempt instead, each a whole walk of its own.
 * `fetchPage(page)` reads the list of all attempts, `fetchAttemptPage(page, n)` one attempt in pages of `shape`,
 * `attempts()` GitHub's count of them. Fewer jobs than the first page promised THROWS.
 */
export async function collectEveryAttempt(runId, { fetchPage, fetchAttemptPage, attempts, shape = { size: FALLBACK_JOB_PAGE_SIZE, pages: FALLBACK_JOB_PAGES } }) {
  const first = await fetchPage(1);
  const total = first?.total_count;
  if (!Number.isInteger(total) || total <= (RUN_JOB_PAGES - 1) * JOB_PAGE_SIZE) return collectRunJobs(runId, (page) => (page === 1 ? first : fetchPage(page)));
  const count = await attempts();
  if (!Number.isInteger(count) || count < 1 || count > HISTORY_ATTEMPTS) throw new Error(`run ${runId} lists ${total} jobs and says ${JSON.stringify(count)} attempts, which is no count from 1 to ${HISTORY_ATTEMPTS}, so its jobs were not read`);
  const jobs = [];
  // The first attempt first, the order of the list of all attempts.
  for (let n = 1; n <= count; n++) jobs.push(...(await collectRunJobs(runId, (page) => fetchAttemptPage(page, n), shape)).jobs);
  const carried = new Set(jobs.map((j) => j?.id)).size;
  if (carried < total) throw new Error(`run ${runId} lists ${total} jobs and its ${count} attempts carried ${carried}, so the rest would read as absent`);
  return { total_count: jobs.length, jobs };
}

// Did a job ask for a Mac, and did it never get one? One home for both words (ruling ci:mac-shortage-not-blocking-1225), here
// because each reader of a run's jobs already loads this file: mac-shortage.mjs asks them of a lane, a version and a commit's
// debts, gate-verdict.mjs of main's whole run before a store submit.
// GitHub names a Mac by its system or by its Xcode (xcode-27, tooling/versions.json runner_macos_next).
const MAC_LABEL = /^(?:macos|xcode)-\d+(?:-[a-z0-9]+)*$/;

/** PURE. Does every label of the job ask for one of GitHub's Macs? No label is no Mac. */
export const asksForAMac = (job) => Array.isArray(job?.labels) && job.labels.length > 0 && job.labels.every((l) => MAC_LABEL.test(String(l)));

/**
 * PURE. Is this job one that a later attempt only wrote down again? When a person asks one job of a run again, GitHub lists
 * every other one anew: it ends before it begins, and one that never had a machine says runner null, not 0, and has lost
 * GitHub's message (run 51701855053, attempt 2). One that had a machine keeps its runner and its steps.
 */
export const writtenDownAgain = (job) => job?.runner_id === null && Date.parse(job.completed_at ?? '') < Date.parse(job.created_at ?? '');

/** PURE. Did this job never get a machine, by the jobs API alone: cancelled, runner 0 without a name, and not one step. */
export const noMachine = (job) =>
  job?.status === 'completed' && job.conclusion === 'cancelled' && (job.runner_id === 0 || writtenDownAgain(job)) && (job.runner_name ?? '') === '' && Array.isArray(job.steps) && job.steps.length === 0;
