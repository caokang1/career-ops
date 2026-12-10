// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// RemoteJobScan provider — AI / Web3 / crypto remote-jobs board
// (https://remotejobscan.com, Chinese UI by default, English with ?lang=en).
// Target list: `job_boards:`, one entry for the whole board.
//
// Source. The site's own listing API (/api/jobs/) answers 403 unless the
// browser first runs a key handshake, and returns an XOR-obfuscated body:
// that is a deliberate anti-automation gate, and career-ops does not work
// around it. What the site publishes openly for crawlers is used instead
// (robots.txt: `Allow: /`, verified 2026-12-07):
//
//   GET /sitemap.xml     one <url> per posting:
//       <loc>https://remotejobscan.com/job/<id>/<slug>/</loc><lastmod>YYYY-MM-DD</lastmod>
//   GET /job/<id>/<slug>/?lang=en    server-rendered schema.org JobPosting JSON-LD:
//       title, hiringOrganization.name, employmentType, jobLocationType
//       (TELECOMMUTE for remote roles), datePosted, description
//
// The sitemap is the whole inventory in one request (4,636 postings on
// 2026-12-07), but it carries no company and the title only as a slug, so
// a default scan returns slug titles with an empty company. Opt in to the
// JSON-LD detail per posting with
//   remotejobscan: { fetchDetails: true, detailLimit: 40 }
// It runs only for rows the scan's own title filter keeps (`ctx.titleWanted`,
// present when the entry sets `filter_on: [title]`), newest lastmod first,
// bounded by detailLimit, paced, retry-wrapped, skipped during health probes,
// and fails open (the sitemap row is kept).
//
// Location. The detail page states no place: remote rows carry
// `applicantLocationRequirements: Worldwide` even for a role titled
// "(AMER)" or "APAC", and non-remote rows carry no location at all. That
// value is a site default, not the employer's statement, so it is NOT copied
// into `location` (it would let a US-only role through a China location
// filter). `location` stays empty; TELECOMMUTE becomes workplaceType
// 'remote'. Region words, when the employer gave them, are in the title.
//
// The sitemap still lists postings years old (lastmod back to 2021): rows
// whose lastmod is older than `max_age_days` (default 60, 0 = keep all) are
// dropped and counted in providerStats. lastmod is not mapped to postedAt.
//
// portals.yml entry:
//   - name: RemoteJobScan
//     provider: remotejobscan
//     filter_on: [title]
//     remotejobscan: { fetchDetails: true, detailLimit: 40 }

import { titleFromSlug } from './eploy.mjs';
import { intInRange } from './_config-utils.mjs';
import { decodeEntities } from './_html-entities.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { fetchTextWithRetry, sleep } from './_http.mjs';
import { flattenJsonLd, isJobPosting } from './_json-ld.mjs';
import { employmentTypeField } from './_employment-type.mjs';

const ORIGIN = 'https://remotejobscan.com';
const SITEMAP_URL = `${ORIGIN}/sitemap.xml`;
const HOSTS = new Set(['remotejobscan.com', 'www.remotejobscan.com']);
const JOB_LOC_RE = /^https:\/\/(?:www\.)?remotejobscan\.com\/job\/(\d{1,12})\/([a-z0-9][a-z0-9-]{0,300})\/?$/;
const SITEMAP_TIMEOUT_MS = 30_000;
const SITEMAP_MAX_BYTES = 52_428_800; // sitemaps.org ceiling
const MAX_ROWS = 50_000;
const DEFAULT_MAX_AGE_DAYS = 60;
const DEFAULT_DETAIL_LIMIT = 25;
const DETAIL_LIMIT_CAP = 200;
const DETAIL_DELAY_MS = 500;
const DAY_MS = 86_400_000;

/**
 * Parse the board sitemap. Exported for unit tests.
 * Throws when the body is not a sitemap urlset (a challenge or error page must
 * not read as an empty board); a urlset with no job URLs is an empty board.
 * @param {unknown} xml
 * @returns {{ id: string, slug: string, url: string, lastmod?: number }[]}
 */
export function parseRemoteJobScanSitemap(xml) {
  if (typeof xml !== 'string' || !/<urlset\b/i.test(xml)) {
    const got = typeof xml === 'string' ? `${xml.length} bytes of non-sitemap text` : typeof xml;
    throw new Error(`remotejobscan: unexpected sitemap response — expected an XML <urlset>, got ${got}`);
  }
  const rows = [];
  const seen = new Set();
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const locM = /<loc>\s*([^<]+?)\s*<\/loc>/.exec(m[1]);
    if (!locM) continue;
    const loc = decodeEntities(locM[1]);
    const jm = JOB_LOC_RE.exec(loc);
    if (!jm) continue; // home, company and static pages
    const [, id, slug] = jm;
    if (seen.has(id)) continue;
    seen.add(id);
    const lmM = /<lastmod>\s*([^<]+?)\s*<\/lastmod>/.exec(m[1]);
    const lastmod = lmM ? Date.parse(lmM[1]) : NaN;
    rows.push({ id, slug, url: `${ORIGIN}/job/${id}/${slug}/`, ...(Number.isNaN(lastmod) ? {} : { lastmod }) });
    if (rows.length >= MAX_ROWS) break;
  }
  return rows;
}

/**
 * The JobPosting JSON-LD of a detail page, normalized. `{}` when absent or
 * malformed; never throws. Exported for unit tests.
 * @param {unknown} html
 * @returns {{ title?: string, company?: string, description?: string, postedAt?: number, workplaceType?: 'remote', employmentType?: string }}
 */
export function parseRemoteJobScanDetail(html) {
  if (typeof html !== 'string') return {};
  for (const m of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let parsed;
    try { parsed = JSON.parse(m[1]); } catch { continue; }
    const posting = flattenJsonLd(parsed).find(isJobPosting);
    if (!posting) continue;
    /** @type {any} */
    const out = {};
    const title = typeof posting.title === 'string' ? decodeEntities(posting.title).replace(/\s+/g, ' ').trim() : '';
    if (title) out.title = title;
    const org = posting.hiringOrganization;
    const company = typeof org === 'string' ? org : typeof org?.name === 'string' ? org.name : '';
    if (company.trim()) out.company = decodeEntities(company).trim();
    const description = typeof posting.description === 'string' ? htmlToText(posting.description) : '';
    if (description) out.description = description;
    const date = typeof posting.datePosted === 'string' ? Date.parse(posting.datePosted) : NaN;
    if (!Number.isNaN(date)) out.postedAt = date;
    const locType = Array.isArray(posting.jobLocationType) ? posting.jobLocationType : [posting.jobLocationType];
    if (locType.some((t) => typeof t === 'string' && t.toUpperCase() === 'TELECOMMUTE')) out.workplaceType = 'remote';
    const types = Array.isArray(posting.employmentType) ? posting.employmentType : [posting.employmentType];
    const firstType = types.find((t) => typeof t === 'string' && t.trim());
    if (firstType) Object.assign(out, employmentTypeField(firstType));
    return out;
  }
  return {};
}

function hasExplicitUrl(entry) {
  const u = entry?.careers_url;
  return !(u === undefined || u === null || u === '');
}

/** careers_url, when given, must be on remotejobscan.com. */
function isBoardUrl(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && HOSTS.has(u.hostname) && !u.port;
  } catch {
    return false;
  }
}

/** @type {Provider} */
export default {
  id: 'remotejobscan',

  detect(entry) {
    if (isBoardUrl(entry?.careers_url)) return { url: SITEMAP_URL };
    if (entry?.provider === 'remotejobscan' && !hasExplicitUrl(entry)) return { url: SITEMAP_URL };
    return null;
  },

  async fetch(entry, ctx) {
    const name = entry?.name || 'RemoteJobScan';
    if (hasExplicitUrl(entry) && !isBoardUrl(entry.careers_url)) {
      throw new Error(`remotejobscan: ${name}: careers_url must be https://remotejobscan.com/ (or leave it out)`);
    }
    const probing = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0;
    const maxAgeDays = intInRange(entry?.max_age_days, DEFAULT_MAX_AGE_DAYS, 0, 3650);
    const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * DAY_MS : -Infinity;

    const xml = await fetchTextWithRetry(ctx, SITEMAP_URL, {
      redirect: 'error', timeoutMs: SITEMAP_TIMEOUT_MS, maxBytes: SITEMAP_MAX_BYTES,
    });
    const rows = parseRemoteJobScanSitemap(xml);
    const stats = { dropped: {} };
    /** @type {(import('./_types.js').Job & { _lastmod?: number })[]} */
    const jobs = [];
    for (const row of rows) {
      if (row.lastmod !== undefined && row.lastmod < cutoff) {
        stats.dropped.max_age_days = (stats.dropped.max_age_days || 0) + 1;
        continue;
      }
      const title = titleFromSlug(row.slug);
      if (!title) continue;
      jobs.push({ title, url: row.url, company: '', location: '', _lastmod: row.lastmod });
    }
    // Newest first, so a detailLimit spends its budget on fresh postings.
    jobs.sort((a, b) => (b._lastmod ?? 0) - (a._lastmod ?? 0));
    for (const j of jobs) delete j._lastmod;
    Object.defineProperty(jobs, 'providerStats', { value: stats, enumerable: false });

    const cfg = entry?.remotejobscan && typeof entry.remotejobscan === 'object' ? entry.remotejobscan : {};
    if (cfg.fetchDetails !== true || probing) return jobs;

    const detailLimit = intInRange(cfg.detailLimit, DEFAULT_DETAIL_LIMIT, 1, DETAIL_LIMIT_CAP);
    const titleWanted = typeof ctx?.titleWanted === 'function' ? ctx.titleWanted : null;
    const targets = (titleWanted ? jobs.filter((j) => titleWanted(j.title)) : jobs).slice(0, detailLimit);
    let first = true;
    for (const job of targets) {
      if (!first) await sleep(DETAIL_DELAY_MS, ctx);
      first = false;
      try {
        const html = await fetchTextWithRetry(ctx, `${job.url}?lang=en`, { redirect: 'error' });
        const d = parseRemoteJobScanDetail(html);
        if (d.title) job.title = d.title;
        if (d.company) job.company = d.company;
        if (d.description) job.description = d.description;
        if (d.postedAt !== undefined) job.postedAt = d.postedAt;
        if (d.workplaceType) job.workplaceType = d.workplaceType;
        if (d.employmentType) job.employmentType = /** @type {any} */ (d.employmentType);
      } catch (err) {
        console.error(`⚠️  remotejobscan: detail for ${job.url} failed (${/** @type {any} */ (err)?.message}) — kept the sitemap row`);
      }
    }
    return jobs;
  },
};
