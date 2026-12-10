// tests/providers/ajinga.test.mjs — AJINGA (菁客) careers provider: URL
// detection, list normalization, pagination, opt-in detail enrichment.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — ajinga (AJINGA / 菁客 company job list)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/ajinga.mjs')).href;
  const ajinga = (await import(modUrl)).default;
  const { parseCompanyId, parseAjingaJobs, parseAjingaDescription, jobUrl } = await import(modUrl);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));

  check(ajinga.id === 'ajinga', 'ajinga.id is "ajinga"');

  // ── detect / parseCompanyId ────────────────────────────────────────
  const listUrl = 'https://www.ajinga.com/recruiting/company/13957/job-list';
  check(ajinga.detect({ careers_url: listUrl })?.url === listUrl, 'detect() claims a /recruiting/company/{id}/job-list URL');
  check(
    parseCompanyId('https://www.ajinga.com/recruiting/company/13956/job-list?lReferId=10b5D0Td&aj_source=wechat_hsbc') === '13956',
    'parseCompanyId() ignores referral query parameters',
  );
  check(parseCompanyId('https://ajinga.com/recruiting/company/13957') === '13957', 'bare host and company root path are accepted');
  check(parseCompanyId('https://www.ajinga.com/recruiting/company/13957/') === '13957', 'trailing slash is accepted');
  check(parseCompanyId('http://www.ajinga.com/recruiting/company/13957/job-list') === null, 'http:// is rejected');
  check(parseCompanyId('https://evil.example/recruiting/company/13957/job-list') === null, 'another host is rejected');
  check(parseCompanyId('https://www.ajinga.com.evil.example/recruiting/company/1/job-list') === null, 'look-alike host is rejected');
  check(parseCompanyId('https://www.ajinga.com/recruiting/company/abc/job-list') === null, 'non-numeric id is rejected');
  check(parseCompanyId('https://www.ajinga.com/recruiting/company/0/job-list') === null, 'zero id is rejected');
  check(parseCompanyId('https://www.ajinga.com/recruiting/company/13957/job/224338/job-detail') === null, 'a job-detail URL is not a company board');
  check(ajinga.detect({ careers_url: 42 }) === null && ajinga.detect({}) === null, 'detect() returns null without a string careers_url');

  // ── parseAjingaJobs ────────────────────────────────────────────────
  const payload = {
    count: 3, total_count: 3, isLastPage: true,
    data: [
      { pk: 224338, title: ' Senior Software Engineer ', en_title: 'x', cities: ['广州市'], role_type: '全职', updated_time: '2026-12-05', created_time: '2026-12-03', is_overseas: false, company: { name: '汇丰环球' } },
      { pk: 223811, title: '', en_title: '', cn_title: '数据实习生', cities: ['西安市', '广州市'], role_type: '实习', created_time: '2026-11-30', is_overseas: false },
      { pk: 1, title: 'Overseas role', cities: [], role_type: '其他', updated_time: 'bad', is_overseas: true },
      { pk: 'x', title: 'bad id' },
      { pk: 5, title: '   ' },
    ],
  };
  const jobs = parseAjingaJobs(payload, '13957', '汇丰环球 HSBC GSC');
  check(jobs.length === 3, 'parseAjingaJobs() keeps rows with a positive integer pk and a title', `got ${jobs.length} jobs`);
  const [a, b, c] = jobs;
  check(a.title === 'Senior Software Engineer' && a.url === jobUrl('13957', 224338), 'title is trimmed and url is the public job-detail page');
  check(a.url === 'https://www.ajinga.com/recruiting/company/13957/job/224338/job-detail', 'job URL shape matches the careers site');
  check(a.company === '汇丰环球 HSBC GSC', 'company comes from the portals.yml entry name');
  check(a.location === '广州市 · 中国' && JSON.stringify(a.locations) === '["广州市"]', 'domestic postings carry the city plus 中国', JSON.stringify(a.location));
  check(a.postedAt === Date.parse('2026-12-05T00:00:00+08:00'), 'postedAt uses updated_time at China midnight');
  check(a.employmentType === 'full_time', '全职 maps to full_time', String(a.employmentType));
  check(
    JSON.stringify(a.listingIdentity) === JSON.stringify({ ats_provider: 'ajinga', board_slug: '13957', posting_id: '224338' }),
    'listingIdentity carries provider, company id and posting id as strings',
  );
  check(b.title === '数据实习生' && b.location === '西安市 / 广州市 · 中国', 'falls back to cn_title; multiple cities are joined', `${b.title} | ${b.location}`);
  check(b.employmentType === 'internship' && b.postedAt === Date.parse('2026-11-30T00:00:00+08:00'), '实习 maps to internship; created_time is the date fallback');
  check(c.location === '' && !('postedAt' in c) && !('employmentType' in c) && !('locations' in c), 'overseas row with no city/date/type leaves those keys off');
  check(parseAjingaJobs({}, '1', 'X').length === 0 && parseAjingaJobs(null, '1', 'X').length === 0, 'malformed payload yields no jobs');

  // ── parseAjingaDescription ─────────────────────────────────────────
  const desc = parseAjingaDescription({ code: 200, data: { data: { job: { description: '<p>Principal responsibilities</p><ul><li>Build Java services</li></ul>' } } } });
  check(desc.includes('Principal responsibilities') && desc.includes('Build Java services') && !desc.includes('<'), 'detail HTML becomes plain text', JSON.stringify(desc));
  check(parseAjingaDescription({ data: { data: { job: { description: '', cn_description: '<p>岗位职责</p>' } } } }) === '岗位职责', 'falls back to cn_description');
  check(parseAjingaDescription({}) === '', 'missing detail payload yields an empty description');

  // ── fetch: pagination, truncation, detail opt-in ───────────────────
  const mkRow = (pk) => ({ pk, title: `Role ${pk}`, cities: ['广州市'], role_type: '全职', updated_time: '2026-12-01', is_overseas: false });
  const mkCtx = (handler) => {
    const calls = [];
    return { calls, ctx: { fetchJson: async (url, opts) => { calls.push(url); return handler(url, opts); }, sleep: async () => {} } };
  };

  const pages = mkCtx((url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    if (page === 1) return { total_count: 150, isLastPage: false, data: Array.from({ length: 100 }, (_, i) => mkRow(1000 + i)) };
    return { total_count: 150, isLastPage: true, data: Array.from({ length: 50 }, (_, i) => mkRow(2000 + i)) };
  });
  const all = await ajinga.fetch({ name: 'HSBC', careers_url: listUrl }, pages.ctx);
  check(all.length === 150 && pages.calls.length === 2, 'fetch() walks pages until isLastPage', `${all.length} jobs, ${pages.calls.length} calls`);
  check(pages.calls.every((u) => u.startsWith('https://www.ajinga.com/search-company-jobs/?') && u.includes('company_id=13957') && u.includes('page_size=100')), 'list requests go to the AJINGA search endpoint for the company');
  check(!all.some((j) => 'description' in j), 'default scan makes no detail requests');

  const capped = mkCtx(() => ({ total_count: 500, isLastPage: false, data: Array.from({ length: 100 }, (_, i) => mkRow(Math.floor(Math.random() * 1e9) + i)) }));
  const cappedJobs = await ajinga.fetch({ name: 'HSBC', careers_url: listUrl, max_pages: 2 }, capped.ctx);
  check(capped.calls.length === 2 && cappedJobs.truncated?.reason === 'page-cap', 'max_pages caps the walk and marks the result truncated', JSON.stringify(cappedJobs.truncated));

  const partial = mkCtx((url) => {
    if (new URL(url).searchParams.get('page') === '1') return { total_count: 200, isLastPage: false, data: Array.from({ length: 100 }, (_, i) => mkRow(3000 + i)) };
    throw new Error('HTTP 502');
  });
  const partialJobs = await ajinga.fetch({ name: 'HSBC', careers_url: listUrl }, partial.ctx);
  check(partialJobs.length === 100 && partialJobs.truncated?.reason === 'fetch-error', 'a later-page failure keeps earlier jobs and marks the board partial');

  let threw = false;
  try { await ajinga.fetch({ name: 'HSBC', careers_url: listUrl }, mkCtx(() => { throw new Error('HTTP 500'); }).ctx); } catch { threw = true; }
  check(threw, 'a first-page failure throws (dead board reads as failure)');

  threw = false;
  try { await ajinga.fetch({ name: 'HSBC', careers_url: listUrl }, mkCtx(() => ({ code: 404 })).ctx); } catch { threw = true; }
  check(threw, 'a payload without a job list throws instead of reading as an empty board');

  const details = mkCtx((url) => {
    if (url.includes('/search-company-jobs/')) return { total_count: 3, isLastPage: true, data: [mkRow(1), mkRow(2), mkRow(3)] };
    const id = url.match(/job-detail\/info\/(\d+)\//)[1];
    if (id === '2') throw new Error('HTTP 500');
    return { data: { data: { job: { description: `<p>JD ${id}</p>` } } } };
  });
  const detailed = await ajinga.fetch({ name: 'HSBC', careers_url: listUrl, ajinga: { fetchDetails: true, detailLimit: 2 } }, details.ctx);
  check(detailed[0].description === 'JD 1', 'fetchDetails fills description from the detail endpoint');
  check(!('description' in detailed[1]) && !('description' in detailed[2]), 'a failed detail is skipped and detailLimit bounds the loop');
  check(details.calls.filter((u) => u.includes('/job-detail/info/')).length === 2, 'exactly detailLimit detail requests are made');

  const probe = mkCtx((url) => (url.includes('/search-company-jobs/') ? { total_count: 1, isLastPage: true, data: [mkRow(9)] } : (() => { throw new Error('detail during probe'); })()));
  await ajinga.fetch({ name: 'HSBC', careers_url: listUrl, ajinga: { fetchDetails: true } }, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1, 'health probes never fetch details');
} catch (e) {
  fail(`ajinga provider tests crashed: ${e.message}`);
}
