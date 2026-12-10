// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// PowerToFly (powertofly.com) provider: a board-wide job board (many
// employers, a diversity-hiring focus) for a `job_boards:` entry.
//
// Source: the JSON search endpoint the public /jobs/ page itself calls from
// its own script (jobs-list-react.js), read anonymously, without login,
// cookies or a CAPTCHA (verified live 2026-12-07):
//
//   GET https://powertofly.com/api/v1/jobs/search/?page=<n>&per_page=100
//       &fields=id,title,location,…&<the page's own search params>
//   → { data: [ { id, title, location: "Remote"|"Hybrid"|"Onsite",
//                 display_company_name, company: { name },
//                 city|state|country: { title } | null,
//                 secondary_locations: [ { city, state, country } ],
//                 published_on, employment_type, custom_apply_url,
//                 description: "<p>…</p>" } ],
//       meta: { page, per_page, total, pages, next_page } }
//
// The site's robots.txt lists `Disallow: /api/*`. Per the Source Indexing
// Policy (rule 6) robots.txt is written for crawlers and is not a gate for a
// provider that reads for one candidate; this provider stays on the same
// requests a visitor's browser makes, one page of 100 at a time, paced, with
// its own page ceiling. per_page above 100 is refused by the API (HTTP 400).
//
// `meta.total` counts index rows, not postings: the same id comes back more
// than once (Remote+Worldwide on 2026-12-07: total 969, 824 distinct ids,
// the same 824 under every ordering tried), so rows are de-duplicated and
// the walk ends on the source's own short page, never on `total`.
//
// The list carries the full JD (`description`) for free when the `fields`
// param asks for it, so no per-posting request is ever made.
//
// Filters are PowerToFly's own server-side search params, the same names the
// /jobs/ page puts in its URL. Either paste a /jobs/ search URL:
//
//   - name: PowerToFly — Remote Worldwide (Java)
//     careers_url: https://powertofly.com/jobs/?location_type=Remote&location_regions=Worldwide&keywords=Java
//
// or use an explicit `provider: powertofly` with a `powertofly:` block (keys
// there override the careers_url query):
//
//   - name: PowerToFly — Remote APAC
//     provider: powertofly
//     powertofly: { location_type: Remote, location_regions: APAC, keywords: Software Engineering }
//     max_pages: 10
//
// Known values (live, 2026-12-07): location_type Remote|Hybrid|Onsite;
// location_regions Worldwide|APAC|… (the region list the page offers);
// location is free text ("China", "Singapore, Singapore"); experience_level
// Junior|Mid-Level|Senior|Lead. With no filter the board is ~35,700 postings.
//
// Location text: `location` names every place the posting gives (primary,
// then secondary), with "Remote"/"Hybrid" prefixed from the dedicated
// work-model field. A remote posting with no place at all reads just
// "Remote": PowerToFly files those under its "Worldwide" region, but the
// posting itself states no eligibility, so none is invented here.
//
// Job.url is the employer's application link (`custom_apply_url`, Source
// Indexing Policy rule 2) with PowerToFly's utm/source tags removed; the
// PowerToFly detail page is the fallback.

import { hasControlChar } from './_config-utils.mjs';
import { fetchJsonWithRetry, sleep } from './_http.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { employmentTypeField } from './_employment-type.mjs';
import { workplaceField } from './_workplace-type.mjs';
import { markKeywordScope, markTruncated } from '../lib/board-truncation.mjs';

const ID = 'powertofly';
const ORIGIN = 'https://powertofly.com';
const SEARCH_URL = `${ORIGIN}/api/v1/jobs/search/`;
const HOSTS = new Set(['powertofly.com', 'www.powertofly.com']);
const PAGE_SIZE = 100; // the API's maximum (per_page=200 → HTTP 400)
const DEFAULT_MAX_PAGES = 10; // 1,000 postings; a filtered search is far smaller
const MAX_PAGES_CAP = 400; // the whole unfiltered board was 357 pages on 2026-12-07
const PAGE_DELAY_MS = 300;
const FIELDS = [
  'id', 'title', 'location', 'display_company_name', 'company', 'city', 'state', 'country',
  'secondary_locations', 'published_on', 'employment_type', 'custom_apply_url', 'description',
].join(',');
/** The /jobs/ page's own search params this provider forwards. */
export const FILTER_KEYS = Object.freeze([
  'keywords', 'location', 'location_type', 'location_regions', 'experience_level', 'primary_skills',
]);
const MAX_FILTER_LENGTH = 200;

/**
 * Is this a PowerToFly /jobs/ search page URL?
 * @param {unknown} raw
 * @returns {URL | null}
 */
function parseJobsPageUrl(raw) {
  if (typeof raw !== 'string') return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return null;
  if (u.pathname !== '/jobs' && u.pathname !== '/jobs/') return null;
  return u;
}

/**
 * The entry's search filters: the careers_url query (only FILTER_KEYS), then
 * the `powertofly:` block on top. Throws on a malformed value — a config
 * error, raised before any request. Exported for unit tests.
 *
 * @param {any} entry
 * @returns {Record<string, string>}
 */
export function powertoflyFilters(entry) {
  /** @type {Record<string, string>} */
  const filters = {};
  const where = `entry "${entry?.name ?? '?'}"`;
  if (entry?.careers_url !== undefined && entry?.careers_url !== null && entry?.careers_url !== '') {
    const u = parseJobsPageUrl(entry.careers_url);
    if (!u) throw new Error(`powertofly: careers_url in ${where} must be an https://powertofly.com/jobs/ search URL`);
    for (const key of FILTER_KEYS) {
      const v = u.searchParams.get(key);
      if (v !== null && v.trim()) filters[key] = v.trim();
    }
  }
  const block = entry?.powertofly && typeof entry.powertofly === 'object' ? entry.powertofly : {};
  for (const key of FILTER_KEYS) {
    const raw = block[key];
    if (raw === undefined || raw === null || raw === '') continue;
    filters[key] = typeof raw === 'string' ? raw.trim() : '';
  }
  for (const [key, value] of Object.entries(filters)) {
    if (!value || value.length > MAX_FILTER_LENGTH || hasControlChar(value)) {
      throw new Error(`powertofly: ${key} in ${where} must be one line of 1-${MAX_FILTER_LENGTH} characters`);
    }
  }
  return filters;
}

/**
 * One page's request URL. Exported for unit tests.
 * @param {Record<string, string>} filters
 * @param {number} page - 1-based.
 */
export function buildSearchUrl(filters, page) {
  const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE), fields: FIELDS });
  for (const key of FILTER_KEYS) if (filters[key]) params.set(key, filters[key]);
  return `${SEARCH_URL}?${params}`;
}

/** @param {any} entry */
export function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return Math.min(v, MAX_PAGES_CAP);
  return DEFAULT_MAX_PAGES;
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function toEpochMs(value) {
  if (!value || typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** "City, State, Country" from a place's {city,state,country} objects. */
function placeName(p) {
  if (!p || typeof p !== 'object') return '';
  const parts = [p.city, p.state, p.country].map((x) => cleanText(x?.title));
  const out = [];
  for (const part of parts) if (part && !out.includes(part)) out.push(part);
  return out.join(', ');
}

/**
 * The employer's application link with PowerToFly's attribution tags removed,
 * or the PowerToFly detail page. '' when neither is usable.
 * @param {any} row
 * @param {number} id
 */
export function resolvePowertoflyUrl(row, id) {
  const raw = typeof row?.custom_apply_url === 'string' ? row.custom_apply_url.trim() : '';
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:') {
        for (const key of [...u.searchParams.keys()]) {
          const lower = key.toLowerCase();
          if (lower.startsWith('utm_')) u.searchParams.delete(key);
          else if (lower === 'source' && /^powertofly$/i.test(u.searchParams.get(key) || '')) u.searchParams.delete(key);
        }
        return u.href;
      }
    } catch {
      // malformed: fall back to the board page
    }
  }
  return `${ORIGIN}/jobs/detail/${id}`;
}

/**
 * Normalize one search page. Exported for unit tests.
 * @param {any} payload
 * @returns {import('./_types.js').Job[]}
 */
export function parsePowertoflyJobs(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  /** @type {import('./_types.js').Job[]} */
  const jobs = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = row.id;
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const title = cleanText(row.title);
    if (!title) continue;

    const places = [];
    for (const p of [row, ...(Array.isArray(row.secondary_locations) ? row.secondary_locations : [])]) {
      const name = placeName(p);
      if (name && !places.includes(name)) places.push(name);
    }
    const work = workplaceField(row.location);
    const mode = work.workplaceType === 'remote' ? 'Remote' : work.workplaceType === 'hybrid' ? 'Hybrid' : '';
    const location = [mode, places.join(' / ')].filter(Boolean).join(' · ');

    const description = typeof row.description === 'string' && row.description.trim()
      ? htmlToText(row.description)
      : '';
    /** @type {import('./_types.js').Job} */
    const job = {
      title,
      url: resolvePowertoflyUrl(row, id),
      company: cleanText(row.display_company_name) || cleanText(row.company?.name),
      location,
      ...(places.length ? { locations: places } : {}),
      ...work,
      ...employmentTypeField(cleanText(row.employment_type)),
      ...(description ? { description } : {}),
      listingIdentity: { ats_provider: ID, board_slug: ID, posting_id: String(id) },
    };
    const postedAt = toEpochMs(row.published_on);
    if (postedAt !== undefined) job.postedAt = postedAt;
    jobs.push(job);
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: ID,

  detect(entry) {
    if (parseJobsPageUrl(entry?.careers_url)) return { url: /** @type {string} */ (entry.careers_url) };
    if (entry?.provider === ID) return { url: `${ORIGIN}/jobs/` };
    return null;
  },

  async fetch(entry, ctx) {
    const name = entry?.name || 'PowerToFly';
    const filters = powertoflyFilters(entry); // throws on bad config, before any request
    const maxPages = resolveMaxPages(entry);
    const probing = Number.isInteger(ctx?.maxPages) && /** @type {number} */ (ctx.maxPages) > 0;
    const pagesToFetch = probing ? Math.min(maxPages, /** @type {number} */ (ctx.maxPages)) : maxPages;

    /** @type {import('./_types.js').Job[]} */
    const jobs = [];
    const seen = new Set();
    let total;
    let stopReason = 'complete';
    let lastPageFull = false;
    for (let page = 1; page <= pagesToFetch; page++) {
      if (page > 1) await sleep(PAGE_DELAY_MS, ctx);
      let payload;
      try {
        payload = /** @type {any} */ (await fetchJsonWithRetry(ctx, buildSearchUrl(filters, page), { redirect: 'error' }));
      } catch (err) {
        if (probing || page === 1) throw err; // a probe reads ProbePageBudgetReached by identity
        console.error(`  ⚠ powertofly: ${name} page ${page} failed (${/** @type {any} */ (err)?.message}) — keeping the ${jobs.length} jobs collected so far`);
        stopReason = 'fetch-error';
        break;
      }
      const rows = payload && Array.isArray(payload.data) ? payload.data : null;
      if (!rows) {
        const got = payload && typeof payload === 'object' ? Object.keys(payload).join(', ') : typeof payload;
        const message = `powertofly: unexpected response — expected { data: [...] }, got: [${got}]`;
        if (page === 1) throw new Error(message);
        console.error(`  ⚠ powertofly: ${name} page ${page}: ${message} — keeping the ${jobs.length} jobs collected so far`);
        stopReason = 'unrecognised-page';
        break;
      }
      if (Number.isSafeInteger(payload.meta?.total)) total = payload.meta.total;
      for (const job of parsePowertoflyJobs(payload)) {
        if (seen.has(job.url)) continue;
        seen.add(job.url);
        jobs.push(job);
      }
      // The walk's own end: a short page or no next page (raw row count, not kept rows).
      lastPageFull = rows.length >= PAGE_SIZE && payload.meta?.next_page != null;
      if (!lastPageFull) break;
    }

    if (stopReason === 'complete' && lastPageFull && !probing) {
      console.error(`  ⚠ powertofly: ${name} truncated at max_pages=${maxPages} (${jobs.length} jobs${total ? ` of ${total}` : ''}) — raise max_pages on this entry, or narrow its filters`);
      markTruncated(jobs, 'page-cap', { fetched: jobs.length, ...(total ? { total } : {}) });
    } else if (stopReason !== 'complete') {
      markTruncated(jobs, stopReason, { fetched: jobs.length });
    }
    // A keyword search reads only what PowerToFly matches to it; say so.
    return filters.keywords ? markKeywordScope(jobs, 'keywords', [filters.keywords]) : jobs;
  },
};
