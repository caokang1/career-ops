// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Remotesome provider — all-remote tech talent board (https://remotesome.com).
// Target list: `job_boards:` (one board, many employers).
//
// No documented API; this reads the JSON endpoint the public job list at
// https://app.remotesome.com/jobs calls itself, without login, token or cookie
// (verified live 2026-12-07, 76 active postings):
//
//   GET https://app.remotesome.com/api/user-service/public/jobs/list
//       ?perPage=<n>&page=<n>[&roles=BACKEND,FULLSTACK]
//   → { totalItems, data: [ { id, state: "ACTIVE", createdAt,
//         company: { id, data: { name } },
//         data: { positionTitle, role: "BACKEND", contractType,
//                 countries: ["Argentina", …], worldwide: bool,
//                 timezoneFrom: "UTC+0", timezoneTo: "UTC+8",
//                 salaryFrom, salaryTo, salaryCurrency,
//                 textSections: [ { order, htmlText } ] } } ] }
//
// The list carries the full posting text, so `description` costs no extra
// request. Each posting's public page is https://app.remotesome.com/jobs/<id>
// (applying there needs a free Remotesome talent account; reading does not).
//
// Location: the board is remote-only, so "Remote" is not appended (it would
// pass every row through a location_filter that allows "Remote"). The
// location is what the posting restricts: its countries, "Worldwide" when the
// poster ticked worldwide, and the required timezone window ("UTC+0 to
// UTC+8"), so a filter on "Worldwide" / "UTC+8" / a country name can judge it.
// A posting with none of them has an empty location.
//
// portals.yml entry:
//   - name: Remotesome
//     provider: remotesome
//     remotesome:
//       roles: [BACKEND, FULLSTACK]   # optional: the board's own role filter
//     enabled: true
//
// Role values seen live: BACKEND, FULLSTACK, FRONTEND, DEVOPS, DATA_ENGINEER,
// DATA_SCIENCE, DATA_ANALYST, MACHINE_LEARNING, QA_ENGINEER, UI_UX_DESIGNER,
// PRODUCT_MANAGER, PROJECT_MANAGER. Many postings carry no role at all and are
// left out by a roles filter, so leave `roles` unset for full recall (the
// whole board is one request).

import { fetchJsonWithRetry, sleep } from './_http.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { employmentTypeField } from './_employment-type.mjs';
import { safeEncodeURIComponent } from './_safe-url.mjs';
import { markTruncated } from '../lib/board-truncation.mjs';

const ORIGIN = 'https://app.remotesome.com';
export const LIST_URL = `${ORIGIN}/api/user-service/public/jobs/list`;
const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 5;   // 500 postings; the board held 76 when written
const MAX_PAGES_CAP = 20;
const INTER_PAGE_DELAY_MS = 500;
const ROLE_RE = /^[A-Z][A-Z_]{1,39}$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const TZ_RE = /^UTC[+-]\d{1,2}(?:[.:]\d{1,2})?$/;

/** @param {any} entry */
function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return Math.min(v, MAX_PAGES_CAP);
  return DEFAULT_MAX_PAGES;
}

/**
 * The entry's `remotesome.roles`, validated. A bad value is a config error and
 * throws, rather than silently widening or emptying the board.
 * @param {any} entry
 * @returns {string[]}
 */
export function resolveRoles(entry) {
  const raw = entry?.remotesome?.roles;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((r) => {
    const role = typeof r === 'string' ? r.trim().toUpperCase() : '';
    if (!ROLE_RE.test(role)) throw new Error(`remotesome: invalid role ${JSON.stringify(r)} in remotesome.roles (expected e.g. BACKEND)`);
    return role;
  });
}

/** @param {number} page 1-based @param {string[]} roles */
export function buildListUrl(page, roles = []) {
  const roleParam = roles.length ? `&roles=${roles.join(',')}` : '';
  return `${LIST_URL}?perPage=${PAGE_SIZE}&page=${page}${roleParam}`;
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function toEpochMs(value) {
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** "UTC+0 to UTC+8", "UTC+1", or '' when the posting states no window. */
export function timezoneWindow(from, to) {
  const a = TZ_RE.test(cleanText(from)) ? cleanText(from) : '';
  const b = TZ_RE.test(cleanText(to)) ? cleanText(to) : '';
  if (a && b) return a === b ? a : `${a} to ${b}`;
  return a || b;
}

/**
 * Normalize one list page's rows.
 * @param {any[]} rows
 * @returns {import('./_types.js').Job[]}
 */
export function parseRemotesomeJobs(rows) {
  /** @type {import('./_types.js').Job[]} */
  const jobs = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.state === 'string' && row.state !== 'ACTIVE') continue;
    const d = row.data && typeof row.data === 'object' ? row.data : {};
    const title = cleanText(d.positionTitle);
    if (!title || typeof row.id !== 'string' || !ID_RE.test(row.id)) continue;
    const seg = safeEncodeURIComponent(row.id);
    if (seg === null) continue;

    const countries = [...new Set((Array.isArray(d.countries) ? d.countries : []).map(cleanText).filter(Boolean))];
    const tz = timezoneWindow(d.timezoneFrom, d.timezoneTo);
    const location = [countries.join(' / '), d.worldwide === true ? 'Worldwide' : '', tz].filter(Boolean).join(' · ');

    /** @type {import('./_types.js').Job} */
    const job = {
      title,
      url: `${ORIGIN}/jobs/${seg}`,
      company: cleanText(row.company?.data?.name),
      location,
      ...(countries.length ? { locations: countries } : {}),
      ...employmentTypeField(cleanText(d.contractType)),
    };
    const postedAt = toEpochMs(row.createdAt);
    if (postedAt !== undefined) job.postedAt = postedAt;

    const lo = positiveNumber(d.salaryFrom);
    const hi = positiveNumber(d.salaryTo);
    const currency = cleanText(d.salaryCurrency);
    if ((lo !== undefined || hi !== undefined) && /^[A-Z]{3}$/.test(currency)) {
      job.salary = {
        min: Math.min(lo ?? hi, hi ?? lo),
        max: Math.max(lo ?? hi, hi ?? lo),
        currency,
        posted: { ...(lo !== undefined ? { min: lo } : {}), ...(hi !== undefined ? { max: hi } : {}) },
      };
    }

    const sections = (Array.isArray(d.textSections) ? d.textSections : [])
      .filter((s) => s && typeof s.htmlText === 'string' && s.htmlText.trim())
      .sort((x, y) => (Number(x.order) || 0) - (Number(y.order) || 0));
    const description = htmlToText(sections.map((s) => s.htmlText).join('\n\n'));
    if (description) job.description = description;

    const companyId = row.company?.id;
    if (typeof companyId === 'string' && ID_RE.test(companyId)) {
      job.listingIdentity = { ats_provider: 'remotesome', board_slug: companyId, posting_id: row.id };
    }
    jobs.push(job);
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'remotesome',

  detect(entry) {
    return entry?.provider === 'remotesome' ? { url: LIST_URL } : null;
  },

  async fetch(entry, ctx) {
    const roles = resolveRoles(entry);
    const maxPages = resolveMaxPages(entry);
    const probing = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0;
    const pagesToFetch = probing ? Math.min(maxPages, ctx.maxPages) : maxPages;

    /** @type {import('./_types.js').Job[]} */
    const jobs = [];
    const seen = new Set();
    let rawSeen = 0;
    let total = Infinity;
    let lastRawCount = 0;
    let stopReason = 'complete';
    let page = 1;
    for (; page <= pagesToFetch; page++) {
      if (page > 1) await sleep(INTER_PAGE_DELAY_MS, ctx);
      let payload;
      try {
        payload = /** @type {any} */ (await fetchJsonWithRetry(ctx, buildListUrl(page, roles), { redirect: 'error' }));
      } catch (err) {
        if (page === 1 || probing) throw err;
        console.error(`⚠️  remotesome: page ${page} failed (${/** @type {Error} */ (err).message}) — keeping ${jobs.length} jobs`);
        stopReason = 'fetch-error';
        break;
      }
      const rows = payload && Array.isArray(payload.data) ? payload.data : null;
      if (!rows) {
        const got = payload && typeof payload === 'object' ? Object.keys(payload).join(', ') : typeof payload;
        throw new Error(`remotesome: unexpected response — expected data[], got: [${got}]`);
      }
      if (Number.isSafeInteger(payload.totalItems) && payload.totalItems >= 0) total = payload.totalItems;
      lastRawCount = rows.length;
      rawSeen += rows.length;
      for (const job of parseRemotesomeJobs(rows)) {
        if (seen.has(job.url)) continue;
        seen.add(job.url);
        jobs.push(job);
      }
      if (rows.length < PAGE_SIZE || rawSeen >= total) break;
    }
    if (stopReason === 'complete' && page > pagesToFetch && lastRawCount >= PAGE_SIZE && rawSeen < total && !probing) {
      stopReason = 'cap';
      console.error(`⚠️  remotesome: truncated at max_pages=${maxPages} (${jobs.length} jobs) — raise max_pages on this entry for more`);
    }
    if (stopReason === 'cap') return markTruncated(jobs, 'page-cap', { fetched: jobs.length, ...(Number.isFinite(total) ? { total } : {}) });
    if (stopReason === 'fetch-error') return markTruncated(jobs, 'fetch-error', { fetched: jobs.length });
    return jobs;
  },
};
