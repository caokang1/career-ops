// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// AJINGA (菁客, ajinga.com) careers provider — a Chinese recruiting/ATS SaaS
// used by employers such as HSBC China (汇丰环球 13957, 汇丰科技 13956).
// Target list: `tracked_companies:` — one entry per AJINGA company id.
//
// No official API; this reads the endpoints the public careers page itself
// calls, without login or cookies (verified live 2026-12-05):
//
//   GET /search-company-jobs/?company_id=<id>&page=<n>&page_size=<k>
//       &job_industry_id=0&job_type_id=0
//   → { count, total_count, isLastPage, data: [ { pk, title, en_title,
//       cn_title, cities: ["广州市"], role_type: "全职", created_time,
//       updated_time: "YYYY-MM-DD", is_overseas, company: { name } } ] }
//
//   GET /django_rest/job-detail/info/<job_id>/?job_id=<id>&company_id=<id>
//   → { code: 200, data: { data: { job: { description: "<p>…</p>" } } } }
//
// The list carries no description, so the default scan reads only the list
// (one request per 100 postings). Opt in to per-posting detail with
//   ajinga: { fetchDetails: true, detailLimit: 50 }
// on the entry (bounded, skipped during health probes), as eploy.mjs does.
//
// portals.yml entry example:
//   - name: 汇丰科技 HSBC Technology China
//     careers_url: https://www.ajinga.com/recruiting/company/13956/job-list
//   - name: 汇丰环球 HSBC GSC
//     careers_url: https://www.ajinga.com/recruiting/company/13957/job-list
//     ajinga: { fetchDetails: true, detailLimit: 60 }
//
// Query parameters on careers_url (lReferId, aj_source, … referral tags) are
// ignored: only the company id is load-bearing.

import { sleep } from './_http.mjs';
import { htmlToText } from './_html-to-text.mjs';
import { employmentTypeField } from './_employment-type.mjs';
import { markTruncated } from '../lib/board-truncation.mjs';

const HOSTS = new Set(['www.ajinga.com', 'ajinga.com']);
const ORIGIN = 'https://www.ajinga.com';
const COMPANY_PATH_RE = /^\/recruiting\/company\/(\d{1,12})(?:\/(?:job-list\/?)?)?$/;
const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10; // 1,000 postings per company
const INTER_REQUEST_DELAY_MS = 300;
const DESCRIPTION_CAP = 6000;

// AJINGA's role_type is a Chinese label; the shared normalizer reads English.
const ROLE_TYPE_EN = new Map([
  ['全职', 'Full-time'],
  ['兼职', 'Part-time'],
  ['实习', 'Internship'],
  ['合同', 'Contract'],
  ['临时', 'Temporary'],
]);

/**
 * @param {unknown} url
 * @returns {string | null} the AJINGA company id, or null when the URL is not an AJINGA company page.
 */
export function parseCompanyId(url) {
  if (typeof url !== 'string') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return null;
  const m = COMPANY_PATH_RE.exec(u.pathname);
  if (!m) return null;
  const id = m[1].replace(/^0+/, '');
  return id ? id : null;
}

export function jobUrl(companyId, jobId) {
  return `${ORIGIN}/recruiting/company/${companyId}/job/${jobId}/job-detail`;
}

/** "YYYY-MM-DD" in China time → epoch ms at local midnight, else undefined. */
function chinaDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return undefined;
  const ts = Date.parse(`${value.trim()}T00:00:00+08:00`);
  return Number.isFinite(ts) ? ts : undefined;
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Normalize one list page.
 * @param {any} payload
 * @param {string} companyId
 * @param {string} companyName
 * @returns {import('./_types.js').Job[]}
 */
export function parseAjingaJobs(payload, companyId, companyName) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  /** @type {import('./_types.js').Job[]} */
  const jobs = [];
  for (const row of rows) {
    const pk = row?.pk;
    if (!Number.isSafeInteger(pk) || pk <= 0) continue;
    const title = cleanText(row.title) || cleanText(row.en_title) || cleanText(row.cn_title);
    if (!title) continue;
    const cities = (Array.isArray(row.cities) ? row.cities : []).map(cleanText).filter(Boolean);
    // Chinese city names carry no country word, so a location_filter that
    // allows "中国"/"China" would drop every posting; AJINGA states whether a
    // job is overseas, so domestic postings say so explicitly.
    const location = [cities.join(' / '), row.is_overseas === false ? '中国' : ''].filter(Boolean).join(' · ');
    const roleType = cleanText(row.role_type);
    /** @type {import('./_types.js').Job} */
    const job = {
      title,
      url: jobUrl(companyId, pk),
      company: companyName || cleanText(row.company?.name) || `AJINGA ${companyId}`,
      location,
      ...(cities.length ? { locations: cities } : {}),
      postedAt: chinaDate(row.updated_time) ?? chinaDate(row.created_time),
      ...employmentTypeField(ROLE_TYPE_EN.get(roleType) ?? roleType),
      listingIdentity: { ats_provider: 'ajinga', board_slug: companyId, posting_id: String(pk) },
    };
    if (job.postedAt === undefined) delete job.postedAt;
    jobs.push(job);
  }
  return jobs;
}

/** Plain-text JD from a detail payload, or '' when absent. */
export function parseAjingaDescription(payload) {
  const job = payload?.data?.data?.job;
  const html = typeof job?.description === 'string' && job.description.trim()
    ? job.description
    : typeof job?.cn_description === 'string' ? job.cn_description : '';
  return html ? htmlToText(html).slice(0, DESCRIPTION_CAP) : '';
}

function intInRange(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** @type {Provider} */
export default {
  id: 'ajinga',

  detect(entry) {
    const url = entry?.careers_url;
    return parseCompanyId(url) ? { url: /** @type {string} */ (url) } : null;
  },

  async fetch(entry, ctx) {
    const companyId = parseCompanyId(entry.careers_url);
    if (!companyId) {
      throw new Error('ajinga: careers_url must be https://www.ajinga.com/recruiting/company/<id>/job-list');
    }
    const probing = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0;
    const entryMaxPages = intInRange(entry.max_pages, DEFAULT_MAX_PAGES, 1, 50);
    const maxPages = probing ? Math.min(entryMaxPages, ctx.maxPages) : entryMaxPages;

    /** @type {Map<string, import('./_types.js').Job>} */
    const seen = new Map();
    let total = Infinity;
    for (let page = 1; page <= maxPages; page++) {
      if (page > 1) await sleep(INTER_REQUEST_DELAY_MS, ctx);
      const listUrl = `${ORIGIN}/search-company-jobs/?page=${page}&page_size=${PAGE_SIZE}`
        + `&company_id=${companyId}&job_industry_id=0&job_type_id=0`;
      let payload;
      try {
        payload = /** @type {any} */ (await ctx.fetchJson(listUrl, { redirect: 'error' }));
      } catch (err) {
        if (page === 1) throw err;
        console.error(`  ⚠ ajinga: company ${companyId} page ${page} failed (${err.message}) — keeping the ${seen.size} jobs collected so far`);
        return markTruncated([...seen.values()], 'fetch-error', { fetched: seen.size });
      }
      if (!Array.isArray(payload?.data)) {
        throw new Error(`ajinga: company ${companyId} returned no job list (not an AJINGA company page?)`);
      }
      if (Number.isSafeInteger(payload.total_count)) total = payload.total_count;
      for (const job of parseAjingaJobs(payload, companyId, entry.name)) {
        if (!seen.has(job.url)) seen.set(job.url, job);
      }
      if (payload.isLastPage === true || payload.data.length < PAGE_SIZE || seen.size >= total) break;
      if (page === maxPages && seen.size < total) {
        return markTruncated([...seen.values()], 'page-cap', { fetched: seen.size, total });
      }
    }

    const jobs = [...seen.values()];
    const cfg = entry?.ajinga && typeof entry.ajinga === 'object' ? entry.ajinga : {};
    if (cfg.fetchDetails !== true || probing) return jobs;

    const detailLimit = intInRange(cfg.detailLimit, 25, 1, 200);
    for (const job of jobs.slice(0, detailLimit)) {
      const jobId = job.listingIdentity?.posting_id;
      if (!jobId) continue;
      await sleep(INTER_REQUEST_DELAY_MS, ctx);
      try {
        const detail = await ctx.fetchJson(
          `${ORIGIN}/django_rest/job-detail/info/${jobId}/?job_id=${jobId}&company_id=${companyId}`,
          { redirect: 'error' },
        );
        const description = parseAjingaDescription(detail);
        if (description) job.description = description;
      } catch (err) {
        console.error(`  ⚠ ajinga: detail for job ${jobId} failed (${err.message}) — listed without description`);
      }
    }
    return jobs;
  },
};
