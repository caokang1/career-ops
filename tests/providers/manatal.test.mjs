// tests/providers/manatal.test.mjs — Manatal careers-page.com adapter: detect
// by host, slug guard before any request, list normalization (location/remote,
// description, identity), pagination via next, empty-vs-broken split, probe.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — manatal (careers-page.com open API)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/manatal.mjs')).href;
  const manatal = (await import(modUrl)).default;
  const { parseManatalJobs, resolveSlug, buildListUrl, API_BASE } = await import(modUrl);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));

  check(manatal.id === 'manatal', 'manatal.id is "manatal"');

  // ── detect / slug ──────────────────────────────────────────────────
  check(manatal.detect({ careers_url: 'https://www.careers-page.com/idr' })?.url === `${API_BASE}/idr/jobs/?page_size=100&page=1`, 'detect() claims a www.careers-page.com/<slug> URL');
  check(resolveSlug({ careers_url: 'https://careers-page.com/idr/job/6366XVX5?x=1' }) === 'idr', 'bare host and a job permalink resolve to the slug');
  check(manatal.detect({ careers_url: 'http://www.careers-page.com/idr' }) === null, 'non-https is not claimed');
  check(manatal.detect({ careers_url: 'https://www.careers-page.com.evil.example/idr' }) === null, 'look-alike host is not claimed');
  check(manatal.detect({ careers_url: 'https://www.careers-page.com/' }) === null, 'no slug → not claimed');
  check(manatal.detect({ careers_url: 'https://www.careers-page.com/%2e%2e' }) === null, 'a slug with escapes is not claimed');
  check(manatal.detect({}) === null && manatal.detect(null) === null, 'detect() returns null for junk');
  check(buildListUrl('idr', 3) === `${API_BASE}/idr/jobs/?page_size=100&page=3`, 'list URL carries page size and page');

  // ── parse ──────────────────────────────────────────────────────────
  const rows = [
    { id: 4337744, hash: '6366XVX5', position_name: ' Analyst - APAC (CN) ', description: '<p><strong>About IDR:</strong><br/>Expert network &amp; more</p>', country: 'China', state: '', city: 'Beijing', location_display: 'Beijing, China', is_remote: true, contract_details: 'full_time' },
    { id: 4391507, hash: '5W83X975', position_name: 'Analyst - US', country: 'Pakistan', city: 'Lahore', location_display: '', is_remote: false, contract_details: 'weird' },
    { id: 'x', hash: '4R44V8Y5', position_name: 'Client Services Manager - MY', location_display: 'Kuala Lumpur, Malaysia', is_remote: null },
    { id: 1, hash: 'bad/hash', position_name: 'Bad hash' },
    { id: 2, hash: 'AAAA', position_name: '  ' },
    { id: 3, position_name: 'No hash' },
    null,
  ];
  const jobs = parseManatalJobs(rows, 'idr', 'IDR');
  check(jobs.length === 3, 'rows without title or a usable hash are dropped', `got ${jobs.length}`);
  const [a, b, c] = jobs;
  check(a.title === 'Analyst - APAC (CN)' && a.url === 'https://www.careers-page.com/idr/job/6366XVX5' && a.company === 'IDR', 'title trimmed; url is the public job page; company from entry name');
  check(a.location === 'Beijing, China · Remote' && JSON.stringify(a.locations) === '["Beijing, China"]' && a.workplaceType === 'remote', 'is_remote appends "Remote" and sets workplaceType', JSON.stringify(a));
  check(a.country === 'China' && a.employmentType === 'full_time', 'country and employment type kept');
  check(a.description.includes('About IDR:') && a.description.includes('Expert network & more') && !a.description.includes('<'), 'description decoded from HTML');
  check(JSON.stringify(a.listingIdentity) === JSON.stringify({ ats_provider: 'manatal', board_slug: 'idr', posting_id: '4337744' }), 'listingIdentity is (manatal, slug, id)');
  check(b.location === 'Lahore, Pakistan' && !('workplaceType' in b) && !('employmentType' in b) && !('description' in b), 'falls back to city/country; unknown contract leaves key off');
  check(c.location === 'Kuala Lumpur, Malaysia' && !('listingIdentity' in c), 'non-integer id → no listingIdentity; null remote is not remote');

  // ── fetch ──────────────────────────────────────────────────────────
  const mkRow = (i) => ({ id: 1000 + Number(String(i).replace(/\D/g, '') || 0), hash: `H${String(i).replace(/\W/g, '')}`, position_name: `Role ${i}`, location_display: 'Manila, Philippines' });
  const mkCtx = (handler, extra = {}) => {
    const calls = [];
    return { calls, ctx: { fetchJson: async (url, opts) => { calls.push({ url, opts }); return handler(url, opts); }, sleep: async () => {}, ...extra } };
  };
  const entry = { name: 'IDR', careers_url: 'https://www.careers-page.com/idr' };

  const one = mkCtx(() => ({ count: 2, next: null, previous: null, results: [mkRow(1), mkRow(2)] }));
  const oneJobs = await manatal.fetch(entry, one.ctx);
  check(oneJobs.length === 2 && one.calls.length === 1 && !('truncated' in oneJobs), 'next: null → one request, complete board');
  check(one.calls.every((x) => x.opts?.redirect === 'error') && one.calls[0].url === buildListUrl('idr', 1), 'request is the fixed API URL with redirect: "error"');

  const pages = mkCtx((url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    return { count: 1000, next: `https://core.api.manatal.com/x/?page=${page + 1}`, results: Array.from({ length: 100 }, (_, i) => mkRow(`${page}x${i}`)) };
  });
  const origErr = console.error; const logged = []; console.error = (m) => logged.push(String(m));
  let capped;
  try { capped = await manatal.fetch(entry, pages.ctx); } finally { console.error = origErr; }
  check(pages.calls.length === 5 && capped.length === 500 && capped.truncated?.reason === 'page-cap', 'default 5-page ceiling marks page-cap', `${pages.calls.length} calls ${JSON.stringify(capped.truncated)}`);
  check(logged.some((m) => m.includes('raise max_pages')), 'cap warns to raise max_pages');
  const pages2 = mkCtx(pages.ctx.fetchJson);
  await manatal.fetch({ ...entry, max_pages: 2 }, { ...pages2.ctx, fetchJson: async (u, o) => { pages2.calls.push(u); return { count: 1000, next: 'x', results: Array.from({ length: 100 }, (_, i) => mkRow(`${pages2.calls.length}y${i}`)) }; } });
  check(pages2.calls.length === 2, 'entry max_pages caps the walk');

  const partial = mkCtx((url) => {
    if (new URL(url).searchParams.get('page') === '1') return { count: 300, next: 'x', results: Array.from({ length: 100 }, (_, i) => mkRow(i)) };
    const err = new Error('HTTP 500'); err.status = 500; throw err;
  });
  console.error = () => {};
  let partialJobs;
  try { partialJobs = await manatal.fetch(entry, partial.ctx); } finally { console.error = origErr; }
  check(partialJobs.length === 100 && partialJobs.truncated?.reason === 'fetch-error', 'a later-page failure keeps earlier jobs and marks fetch-error');

  const empty = await manatal.fetch(entry, mkCtx(() => ({ count: 0, next: null, results: [] })).ctx);
  check(Array.isArray(empty) && empty.length === 0, 'present-and-empty results[] → []');

  let threw;
  for (const [label, body] of [['{}', {}], ['results: null', { results: null }], ['results: {}', { results: {} }], ['a string', ''], ['null', null]]) {
    threw = false;
    try { await manatal.fetch(entry, mkCtx(() => body).ctx); } catch (e) { threw = /manatal: unexpected response/.test(e.message); }
    check(threw, `envelope ${label} throws a descriptive error`);
  }

  // host guard runs before any request
  threw = false;
  const bad = mkCtx(() => ({ count: 0, next: null, results: [] }));
  try { await manatal.fetch({ name: 'X', careers_url: 'https://169.254.169.254/idr' }, bad.ctx); } catch { threw = true; }
  check(threw && bad.calls.length === 0, 'a careers_url off careers-page.com throws before any request');

  // probe
  const probe = mkCtx(() => ({ count: 1000, next: 'x', results: Array.from({ length: 100 }, (_, i) => mkRow(i)) }));
  const probeJobs = await manatal.fetch(entry, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1 && !('truncated' in probeJobs), 'ctx.maxPages: 1 → one request, no cap marker');
  class ProbePageBudgetReached extends Error {}
  const sentinel = new ProbePageBudgetReached('budget');
  let caught;
  try { await manatal.fetch(entry, { fetchJson: async () => { throw sentinel; }, sleep: async () => {}, maxPages: 1 }); } catch (e) { caught = e; }
  check(caught === sentinel, 'a fetch rejection during a probe propagates unwrapped');
} catch (e) {
  fail(`manatal provider tests crashed: ${e.message}`);
}
