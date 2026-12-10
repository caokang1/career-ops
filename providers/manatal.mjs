// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Manatal provider — single-company ATS adapter (→ tracked_companies:).
// Manatal hosts each customer's careers page at
//   https://www.careers-page.com/<slug>
// and that page reads the public, no-auth "open" API (no token, no cookie;
// verified live 2026-12-07 on https://www.careers-page.com/idr, 11 postings):
//
//   GET https://api.manatal.com/open/v3/career-page/<slug>/jobs/?page_size=<n>&page=<n>
//   → Django REST Framework pagination: { count, next, previous, results: [
//       { id, hash, position_name, description (HTML), country, state, city,
//         address, zipcode, location_display: "Beijing, China",
//         is_remote: true|false|null, contract_details: "full_time",
//         is_salary_visible, is_pinned_in_career_page } ] }
//
// An unknown slug is a 404 (surfaces as an error, not an empty board). The
// list carries the full posting HTML, so `description` costs no extra request.
// Each posting's public page is https://www.careers-page.com/<slug>/job/<hash>.
// No posting date in the payload.
//
// Location: `location_display` as given; when the posting sets is_remote: true,
// " · Remote" is appended (as the careers page badges it) and workplaceType is
// "remote". `locations` carries the place alone.
//
// detect(): claims a careers_url on careers-page.com (www. or bare). Manatal
// customers on a branded domain are not detected; point careers_url at the
// careers-page.com URL instead.
//
// portals.yml entry (tracked_companies:):
//   - name: IDR
//     careers_url: https://www.careers-page.com/idr
//     enabled: true

import { fetchJsonWithRetry, sleep } from './_http.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { employmentTypeField } from './_employment-type.mjs';
import { safeEncodeURIComponent } from './_safe-url.mjs';
import { markTruncated } from '../lib/board-truncation.mjs';

const PAGE_HOSTS = new Set(['www.careers-page.com', 'careers-page.com']);
const PAGE_ORIGIN = 'https://www.careers-page.com';
export const API_BASE = 'https://api.manatal.com/open/v3/career-page';
// Observed slugs: lowercase company handles ("idr"). Checked before the slug is
// interpolated into an API path.
const SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
const HASH_RE = /^[A-Za-z0-9]{1,32}$/;
const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 5;   // 500 postings; Manatal customers are SMBs
const MAX_PAGES_CAP = 20;
const INTER_PAGE_DELAY_MS = 300;

/**
 * The board slug a careers_url names, or null for any other host / shape.
 * Only the hostname is a trust boundary; the slug is the first path segment.
 * @param {any} entry
 * @returns {string | null}
 */
export function resolveSlug(entry) {
  const raw = typeof entry?.careers_url === 'string' ? entry.careers_url : '';
  if (!raw) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  if (parsed.protocol !== 'https:' || !PAGE_HOSTS.has(parsed.hostname)) return null;
  const slug = parsed.pathname.split('/').filter(Boolean)[0] || '';
  return SLUG_RE.test(slug) ? slug : null;
}

/** @param {string} slug @param {number} page 1-based */
export function buildListUrl(slug, page) {
  return `${API_BASE}/${encodeURIComponent(slug)}/jobs/?page_size=${PAGE_SIZE}&page=${page}`;
}

/** @param {any} entry */
function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return Math.min(v, MAX_PAGES_CAP);
  return DEFAULT_MAX_PAGES;
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Normalize one list page's rows.
 * @param {any[]} rows
 * @param {string} slug
 * @param {string} company
 * @returns {import('./_types.js').Job[]}
 */
export function parseManatalJobs(rows, slug, company = '') {
  const slugSeg = encodeURIComponent(slug);
  /** @type {import('./_types.js').Job[]} */
  const jobs = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const title = cleanText(row.position_name);
    if (!title || typeof row.hash !== 'string' || !HASH_RE.test(row.hash)) continue;
    const seg = safeEncodeURIComponent(row.hash);
    if (seg === null) continue;

    const place = cleanText(row.location_display)
      || [row.city, row.state, row.country].map(cleanText).filter(Boolean).join(', ');
    const remote = row.is_remote === true;
    /** @type {import('./_types.js').Job} */
    const job = {
      title,
      url: `${PAGE_ORIGIN}/${slugSeg}/job/${seg}`,
      company,
      location: [place, remote ? 'Remote' : ''].filter(Boolean).join(' · '),
      ...(place ? { locations: [place] } : {}),
      ...(remote ? { workplaceType: 'remote' } : {}),
      ...employmentTypeField(cleanText(row.contract_details)),
    };
    const country = cleanText(row.country);
    if (country) job.country = country;
    const description = typeof row.description === 'string' ? htmlToText(row.description) : '';
    if (description) job.description = description;
    if (Number.isSafeInteger(row.id) && row.id > 0) {
      job.listingIdentity = { ats_provider: 'manatal', board_slug: slug, posting_id: String(row.id) };
    }
    jobs.push(job);
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'manatal',

  detect(entry) {
    const slug = resolveSlug(entry);
    return slug ? { url: buildListUrl(slug, 1) } : null;
  },

  async fetch(entry, ctx) {
    const slug = resolveSlug(entry);
    if (!slug) throw new Error(`manatal: careers_url must be https://www.careers-page.com/<slug>, got ${JSON.stringify(entry?.careers_url)}`);
    const company = cleanText(entry?.name);
    const maxPages = resolveMaxPages(entry);
    const probing = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0;
    const pagesToFetch = probing ? Math.min(maxPages, ctx.maxPages) : maxPages;

    /** @type {import('./_types.js').Job[]} */
    const jobs = [];
    const seen = new Set();
    let total = Infinity;
    let rawSeen = 0;
    let hasNext = false;
    let stopReason = 'complete';
    for (let page = 1; page <= pagesToFetch; page++) {
      if (page > 1) await sleep(INTER_PAGE_DELAY_MS, ctx);
      let payload;
      try {
        payload = /** @type {any} */ (await fetchJsonWithRetry(ctx, buildListUrl(slug, page), { redirect: 'error' }));
      } catch (err) {
        if (page === 1 || probing) throw err;
        console.error(`⚠️  manatal: ${slug} page ${page} failed (${/** @type {Error} */ (err).message}) — keeping ${jobs.length} jobs`);
        stopReason = 'fetch-error';
        break;
      }
      const rows = payload && Array.isArray(payload.results) ? payload.results : null;
      if (!rows) {
        const got = payload && typeof payload === 'object' ? Object.keys(payload).join(', ') : typeof payload;
        throw new Error(`manatal: unexpected response — expected results[], got: [${got}]`);
      }
      if (Number.isSafeInteger(payload.count) && payload.count >= 0) total = payload.count;
      rawSeen += rows.length;
      for (const job of parseManatalJobs(rows, slug, company)) {
        if (seen.has(job.url)) continue;
        seen.add(job.url);
        jobs.push(job);
      }
      hasNext = typeof payload.next === 'string' && payload.next !== '';
      if (!hasNext || rows.length < PAGE_SIZE || rawSeen >= total) { hasNext = false; break; }
    }
    if (stopReason === 'complete' && hasNext && !probing) {
      console.error(`⚠️  manatal: ${slug} truncated at max_pages=${maxPages} (${jobs.length} jobs) — raise max_pages on this entry for more`);
      return markTruncated(jobs, 'page-cap', { fetched: jobs.length, ...(Number.isFinite(total) ? { total } : {}) });
    }
    if (stopReason === 'fetch-error') return markTruncated(jobs, 'fetch-error', { fetched: jobs.length });
    return jobs;
  },
};
