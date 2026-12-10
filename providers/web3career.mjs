// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// web3.career provider — Web3 / crypto job board (many employers).
// Target list: `job_boards:`, one entry per listing view.
//
// Source: the board's own server-rendered listing pages, read as any visitor
// sees them (no login, no cookies). Its JSON API (docs.bondex.app) needs a
// token issued through a Turnstile-guarded sign-up form, so it is not used.
// Every listing view is a path on https://web3.career, newest first, 15 rows
// a page, paginated with `?page=N`:
//
//   /remote-jobs              all remote postings
//   /backend+remote-jobs      tag + remote (tags combine with "+")
//   /java+remote-jobs
//   /web3-jobs-asia           region / country / city views
//   /web3-jobs-china
//
// Each row is `<tr data-jobid=N class="… table_row">` carrying the title
// (<h2>), the company (<h3>), the location links (📍 Chicago, IL, United States
// / Remote / Hong Kong) and `<time datetime="2026-12-05 08:12:50+07:00">`.
// Verified live 2026-12-07 with the default career-ops User-Agent. A page
// number past the end answers with the last page (a short page), so the walk
// ends on a short page or on a page whose ids were all already seen.
//
// The board fronts Cloudflare. A challenge (403 + cf-mitigated, or a 200
// "Just a moment…" interstitial) is reported as a named error; this provider
// never retries a challenge or works around it.
//
// portals.yml entry:
//   - name: web3.career — Backend (remote)
//     careers_url: https://web3.career/backend+remote-jobs
//     max_pages: 10          # optional: pages of 15 (default 10, cap 60)
//     max_age_days: 45       # optional: stop once a whole page is older (default 45, 0 = off)
//
// Every view keeps years of postings (backend+remote reaches back to 2021), so
// a walk to the true end is hundreds of pages of stale rows. The walk stops,
// as complete, at the first page whose rows are all older than max_age_days;
// rows on the pages read are returned as listed (scan.mjs applies its own age
// filter).
//
// `provider: web3career` with no careers_url reads /remote-jobs.

import { decodeEntities } from './_html-entities.mjs';
import { fetchTextWithRetry, sleep } from './_http.mjs';
import { markTruncated } from '../lib/board-truncation.mjs';

const ORIGIN = 'https://web3.career';
const HOSTS = new Set(['web3.career', 'www.web3.career']);
const DEFAULT_PATH = '/remote-jobs';
// Listing views are lowercase slugs joined by "+" ("/backend+remote-jobs").
const LIST_PATH_RE = /^\/(?:[a-z0-9][a-z0-9+-]{0,120})?$/;
// Detail links: /<slug>/<jobid>.
const JOB_HREF_RE = /^\/[a-z0-9][a-z0-9-]{0,300}\/(\d{1,12})$/;
const PAGE_SIZE = 15;
const DEFAULT_MAX_PAGES = 10;
const MAX_PAGES_CAP = 60;
const DEFAULT_MAX_AGE_DAYS = 45;
const MAX_AGE_DAYS_CAP = 3650;
const DAY_MS = 86_400_000;
// Cloudflare-fronted board with no stated Crawl-delay: one page a second.
const INTER_PAGE_DELAY_MS = 1000;

/**
 * Resolve the listing path from an entry. Returns null for a URL that is not
 * a web3.career listing view; never throws.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function listingPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname) || u.port) return null;
  const path = u.pathname.replace(/\/+$/, '') || '/';
  if (!LIST_PATH_RE.test(path)) return null;
  // A job detail page (/<slug>/<id>) is not a listing view.
  if (JOB_HREF_RE.test(path)) return null;
  return path;
}

/**
 * @param {string} path - From listingPath().
 * @param {number} page - 1-based.
 */
export function buildListUrl(path, page) {
  return page > 1 ? `${ORIGIN}${path}?page=${page}` : `${ORIGIN}${path}`;
}

/** "2026-12-05 08:12:50+07:00" → epoch ms, else undefined. */
export function parseWeb3Date(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const iso = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2').replace(/ ([+-]\d{2}:?\d{2})$/, '$1');
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? undefined : ts;
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]*(>?)/g, (tag, close) => (close ? ' ' : tag))).replace(/\s+/g, ' ').trim();
}

function isChallengePage(html) {
  return /<title>\s*Just a moment/i.test(html) || /challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform/i.test(html);
}

/**
 * Parse one listing page. Exported for unit tests.
 * @param {string} html
 * @returns {{ jobs: import('./_types.js').Job[], rawCount: number, signal: boolean }}
 *   `rawCount` counts posting rows the page carried (before malformed rows were
 *   dropped); `signal` says whether the page carried any posting markup at all.
 */
export function parseWeb3CareerPage(html) {
  /** @type {import('./_types.js').Job[]} */
  const jobs = [];
  if (typeof html !== 'string') return { jobs, rawCount: 0, signal: false };
  const signal = /<tr data-jobid=\d/.test(html) || /tableTurboRowClick\(event, '\/[a-z0-9-]+\/\d+'\)/.test(html);
  let rawCount = 0;
  for (const m of html.matchAll(/<tr data-jobid=["']?(\d{1,12})["']?[^>]*>([\s\S]*?)<\/tr>/g)) {
    rawCount++;
    const jobId = m[1];
    const body = m[2];
    const titleM = /<h2\b[^>]*>([\s\S]*?)<\/h2>/.exec(body);
    const title = titleM ? stripTags(titleM[1]) : '';
    if (!title) continue;
    // The detail link must be this row's own posting.
    let href = '';
    for (const h of body.matchAll(/href="([^"]+)"/g)) {
      const hm = JOB_HREF_RE.exec(h[1]);
      if (hm && hm[1] === jobId) { href = h[1]; break; }
    }
    if (!href) continue;
    const companyM = /<h3\b[^>]*>([\s\S]*?)<\/h3>/.exec(body);
    const company = companyM ? stripTags(companyM[1]) : '';
    const locM = /class=["']?job-location-mobile["']?[^>]*>([\s\S]*?)<\/span>\s*<\/div>/.exec(body);
    // Place parts are <a> links ("Chicago", "IL", "United States") or a bare
    // <span> ("Remote"), separated by comma spans, after a 📍 pin span.
    const parts = locM
      ? stripTags(locM[1].replace(/<span\b[^>]*job-loc-pin[^>]*>[\s\S]*?<\/span>/g, ' '))
        .replace(/📍/gu, ' ')
        .split(',')
        .map((p) => p.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      : [];
    // "Chicago, IL, United States" is one place split over three links;
    // "Remote" is a work model, not a place (Job.locations excludes it).
    const location = parts.join(', ');
    const places = parts.filter((p) => !/^remote$/i.test(p));
    const timeM = /<time\b[^>]*datetime="([^"]+)"/.exec(body);
    const postedAt = timeM ? parseWeb3Date(decodeEntities(timeM[1])) : undefined;
    /** @type {import('./_types.js').Job} */
    const job = {
      title,
      url: `${ORIGIN}${href}`,
      company,
      location,
      ...(places.length ? { locations: [places.join(', ')] } : {}),
      ...(postedAt !== undefined ? { postedAt } : {}),
      listingIdentity: { ats_provider: 'web3career', board_slug: 'web3.career', posting_id: jobId },
    };
    jobs.push(job);
  }
  return { jobs, rawCount, signal };
}

function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return Math.min(v, MAX_PAGES_CAP);
  return DEFAULT_MAX_PAGES;
}

/** max_age_days: a non-negative integer (0 = no recency stop), else the default. */
export function resolveMaxAgeDays(entry) {
  const v = entry?.max_age_days;
  if (Number.isInteger(v) && v >= 0) return Math.min(v, MAX_AGE_DAYS_CAP);
  return DEFAULT_MAX_AGE_DAYS;
}

/** @type {Provider} */
export default {
  id: 'web3career',

  detect(entry) {
    const path = listingPath(entry?.careers_url);
    if (path) return { url: buildListUrl(path, 1) };
    if (entry?.provider === 'web3career' && (entry?.careers_url === undefined || entry?.careers_url === null || entry?.careers_url === '')) {
      return { url: buildListUrl(DEFAULT_PATH, 1) };
    }
    return null;
  },

  async fetch(entry, ctx) {
    const name = entry?.name || 'web3.career';
    const hasUrl = !(entry?.careers_url === undefined || entry?.careers_url === null || entry?.careers_url === '');
    const path = hasUrl ? listingPath(entry.careers_url) : DEFAULT_PATH;
    if (!path) {
      throw new Error(`web3career: ${name}: careers_url must be a https://web3.career listing view such as https://web3.career/backend+remote-jobs`);
    }
    const probing = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0;
    const maxPages = resolveMaxPages(entry);
    const pagesToFetch = probing ? Math.min(maxPages, ctx.maxPages) : maxPages;
    const maxAgeDays = resolveMaxAgeDays(entry);
    const now = Date.now();
    const cutoff = maxAgeDays > 0 ? now - maxAgeDays * DAY_MS : -Infinity;

    /** @type {Map<string, import('./_types.js').Job>} */
    const seen = new Map();
    let stopReason = 'complete';
    let lastPageFull = false;
    for (let page = 1; page <= pagesToFetch; page++) {
      if (page > 1) await sleep(INTER_PAGE_DELAY_MS, ctx);
      const url = buildListUrl(path, page);
      let html;
      try {
        html = await fetchTextWithRetry(ctx, url, { redirect: 'error' });
      } catch (err) {
        if (probing) throw err;
        const challenged = /** @type {any} */ (err)?.cfMitigated || /** @type {any} */ (err)?.status === 403;
        const msg = challenged
          ? `web3career: ${name}: Cloudflare challenged ${url} (HTTP ${/** @type {any} */ (err)?.status ?? '?'}); career-ops does not work around bot protection`
          : null;
        if (page === 1) throw msg ? new Error(msg, { cause: err }) : err;
        console.error(`⚠️  web3career: ${name} truncated at page ${page} (${seen.size} jobs kept): ${msg || /** @type {any} */ (err)?.message}`);
        stopReason = 'fetch-error';
        break;
      }
      if (typeof html === 'string' && isChallengePage(html)) {
        const msg = `web3career: ${name}: Cloudflare served a challenge page for ${url}; career-ops does not work around bot protection`;
        if (page === 1 || probing) throw new Error(msg);
        console.error(`⚠️  ${msg} — keeping ${seen.size} jobs`);
        stopReason = 'fetch-error';
        break;
      }
      const { jobs, rawCount, signal } = parseWeb3CareerPage(html);
      if (rawCount > 0 && jobs.length === 0 && page === 1) {
        throw new Error(`web3career: ${name}: ${url} carried ${rawCount} posting rows but none parsed — the page markup changed`);
      }
      if (rawCount === 0) {
        if (page === 1 && signal) {
          throw new Error(`web3career: ${name}: ${url} carried posting links but no rows parsed — the page markup changed`);
        }
        lastPageFull = false;
        break;
      }
      let added = 0;
      for (const job of jobs) {
        if (seen.has(job.url)) continue;
        seen.set(job.url, job);
        added++;
      }
      lastPageFull = rawCount >= PAGE_SIZE;
      // Short page, or a page past the end echoing one already read.
      if (!lastPageFull || added === 0) { lastPageFull = false; break; }
      // Newest first: a page with every dated row past the window ends the walk.
      const dated = jobs.filter((j) => j.postedAt !== undefined);
      if (dated.length === jobs.length && dated.length > 0 && dated.every((j) => /** @type {number} */ (j.postedAt) < cutoff)) {
        lastPageFull = false;
        break;
      }
    }

    const out = [...seen.values()];
    if (stopReason === 'complete' && lastPageFull && !probing) {
      console.error(`⚠️  web3career: ${name} truncated at max_pages=${maxPages} (${out.length} jobs) — raise max_pages on this entry for more`);
      return markTruncated(out, 'page-cap', { fetched: out.length });
    }
    if (stopReason !== 'complete') return markTruncated(out, stopReason, { fetched: out.length });
    return out;
  },
};
