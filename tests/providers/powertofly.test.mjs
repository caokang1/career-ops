// tests/providers/powertofly.test.mjs — PowerToFly job board provider:
// detection, filter forwarding, row normalization (employer URL, location
// text), empty-vs-broken split, pagination, retry exhaustion, probe.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — powertofly (PowerToFly job board)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/powertofly.mjs')).href;
  const ptf = (await import(modUrl)).default;
  const { powertoflyFilters, buildSearchUrl, parsePowertoflyJobs, resolvePowertoflyUrl, resolveMaxPages } = await import(modUrl);
  const { isOfferSeen, markOfferSeen } = await import(pathToFileURL(join(ROOT, 'scan.mjs')).href);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));
  const throwsWith = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };

  check(ptf.id === 'powertofly', 'powertofly.id is "powertofly"');

  // ── detect ─────────────────────────────────────────────────────────
  const searchUrl = 'https://powertofly.com/jobs/?location_type=Remote&location_regions=Worldwide&keywords=Java';
  check(ptf.detect({ careers_url: searchUrl })?.url === searchUrl, 'detect() claims a powertofly.com/jobs/ search URL');
  check(ptf.detect({ careers_url: 'https://www.powertofly.com/jobs' })?.url === 'https://www.powertofly.com/jobs', 'www host and no trailing slash are claimed');
  check(ptf.detect({ provider: 'powertofly' })?.url === 'https://powertofly.com/jobs/', 'explicit provider: powertofly is claimed with no careers_url');
  check(ptf.detect({ careers_url: 'http://powertofly.com/jobs/' }) === null, 'http:// is not claimed');
  check(ptf.detect({ careers_url: 'https://powertofly.com.evil.example/jobs/' }) === null, 'look-alike host is not claimed');
  check(ptf.detect({ careers_url: 'https://powertofly.com/jobs/detail/123' }) === null, 'a detail page is not a search');
  check(ptf.detect({ careers_url: 'not a url' }) === null && ptf.detect({ careers_url: 42 }) === null && ptf.detect({}) === null && ptf.detect(null) === null,
    'detect() returns null on junk without throwing');

  // ── filters ────────────────────────────────────────────────────────
  const f1 = powertoflyFilters({ careers_url: `${searchUrl}&utm_source=x&page=9` });
  check(JSON.stringify(f1) === JSON.stringify({ keywords: 'Java', location_type: 'Remote', location_regions: 'Worldwide' }),
    'careers_url query forwards only known search params', JSON.stringify(f1));
  const f2 = powertoflyFilters({ careers_url: searchUrl, powertofly: { location_regions: 'APAC', experience_level: 'Senior' } });
  check(f2.location_regions === 'APAC' && f2.experience_level === 'Senior' && f2.keywords === 'Java', 'the powertofly: block overrides the URL query');
  check(await throwsWith(() => powertoflyFilters({ powertofly: { keywords: 'a\nb' } }), /one line/), 'a control character in a filter is a config error');
  const u = new URL(buildSearchUrl({ location_type: 'Remote', keywords: 'Software Engineering' }, 3));
  check(u.origin === 'https://powertofly.com' && u.pathname === '/api/v1/jobs/search/' && u.searchParams.get('page') === '3'
    && u.searchParams.get('per_page') === '100' && u.searchParams.get('keywords') === 'Software Engineering'
    && u.searchParams.get('fields').split(',').includes('description'), 'buildSearchUrl() targets the search API with page, size, fields and filters');
  check(resolveMaxPages({}) === 10 && resolveMaxPages({ max_pages: 3 }) === 3 && resolveMaxPages({ max_pages: 99999 }) === 400 && resolveMaxPages({ max_pages: -1 }) === 10,
    'resolveMaxPages() defaults, honours and caps max_pages');

  // Guard runs before any request.
  let entered = 0;
  const guardCtx = { fetchJson: async () => { entered++; return { data: [] }; } };
  check(await throwsWith(() => ptf.fetch({ name: 'X', careers_url: 'https://evil.example/jobs/' }, guardCtx), /powertofly\.com\/jobs/) && entered === 0,
    'a foreign careers_url throws before any fetch');

  // ── normalization ──────────────────────────────────────────────────
  const place = (city, state, country) => ({
    city: city ? { title: city } : null, state: state ? { title: state } : null, country: country ? { title: country } : null,
  });
  const row = (id, extra = {}) => ({ id, title: `Role ${id}`, location: 'Remote', display_company_name: 'Acme', published_on: '2026-12-02T01:01:50.968808Z', employment_type: 'Full Time', ...place(null, null, null), secondary_locations: [], ...extra });
  const payload = {
    data: [
      row(101, { title: ' Senior  Java Engineer ', custom_apply_url: 'https://acme.example/jobs/9?source=PowerToFly&utm_source=PowerToFly&ref=a', description: '<p>Build &amp; run <b>Java</b> services.</p>' }),
      row(102, { location: 'Hybrid', ...place('Beijing', 'Beijing', 'China'), secondary_locations: [place('Shanghai', 'Shanghai', 'China')], employment_type: 'Contract', display_company_name: '', company: { name: 'ExampleCo' } }),
      row(103, { location: 'Onsite', ...place(null, 'Texas', 'United States'), custom_apply_url: 'http://insecure.example/x', published_on: 'garbage' }),
      row(104, { location: 'Remote', ...place(null, null, 'Singapore') }),
      { id: 'x', title: 'bad id' },
      { id: 105, title: '   ' },
      null,
    ],
    meta: { page: 1, per_page: 100, total: 4, pages: 1, next_page: null },
  };
  const jobs = parsePowertoflyJobs(payload);
  check(jobs.length === 4, 'rows without a positive integer id or a title are dropped', `got ${jobs.length}`);
  const [a, b, c, d] = jobs;
  check(a.title === 'Senior Java Engineer' && a.company === 'Acme', 'title whitespace is collapsed; company from display_company_name');
  check(a.url === 'https://acme.example/jobs/9?ref=a', 'url is the employer link with utm_* and source=PowerToFly removed', a.url);
  check(a.location === 'Remote' && !('locations' in a) && a.workplaceType === 'remote', 'a remote posting with no place reads just "Remote" (no invented Worldwide)', a.location);
  check(a.description === 'Build & run Java services.', 'description is the list payload JD as text, entities decoded', a.description);
  check(a.postedAt === Date.parse('2026-12-02T01:01:50.968808Z') && a.employmentType === 'full_time', 'postedAt and employmentType are read');
  check(JSON.stringify(a.listingIdentity) === JSON.stringify({ ats_provider: 'powertofly', board_slug: 'powertofly', posting_id: '101' }), 'listingIdentity carries the posting id as a string');
  check(b.location === 'Hybrid · Beijing, China / Shanghai, China' && JSON.stringify(b.locations) === '["Beijing, China","Shanghai, China"]',
    'primary and secondary places are kept; a city=state repeat is folded', b.location);
  check(b.company === 'ExampleCo' && b.workplaceType === 'hybrid' && b.employmentType === 'contract', 'company falls back to company.name; Contract maps');
  check(b.url === 'https://powertofly.com/jobs/detail/102', 'no employer link → the PowerToFly detail page');
  check(c.url === 'https://powertofly.com/jobs/detail/103' && c.location === 'Texas, United States' && c.workplaceType === 'onsite' && !('postedAt' in c),
    'non-https employer link falls back; onsite has no mode prefix; a bad date is omitted', `${c.url} | ${c.location}`);
  check(d.location === 'Remote · Singapore', 'a remote posting keeps its country', d.location);
  check(resolvePowertoflyUrl({ custom_apply_url: '::bad' }, 7) === 'https://powertofly.com/jobs/detail/7', 'a malformed employer link falls back');

  // Same posting reached at the board page is already seen via listingIdentity.
  const seen = new Set();
  markOfferSeen(a, seen);
  check(isOfferSeen({ ...a, url: 'https://powertofly.com/jobs/detail/101' }, seen), 'the same posting at its PowerToFly URL is already seen');

  // ── fetch: transport, empty vs broken ──────────────────────────────
  const mkCtx = (handler) => {
    const calls = [];
    return {
      calls,
      ctx: {
        sleep: async () => {},
        fetchJson: async (url, opts) => {
          calls.push({ url, opts });
          return handler(url, calls.length);
        },
      },
    };
  };
  const one = mkCtx(() => payload);
  const fetched = await ptf.fetch({ name: 'PTF', provider: 'powertofly', powertofly: { location_type: 'Remote' } }, one.ctx);
  check(fetched.length === 4 && one.calls.length === 1, 'a short page ends the walk after one request');
  check(one.calls.every((x) => x.opts?.redirect === 'error'), 'every request passes redirect: "error"');
  check(new URL(one.calls[0].url).searchParams.get('location_type') === 'Remote', 'entry filters reach the request');
  check(!fetched.truncated && !fetched.queryScope, 'a complete, keyword-free read carries no partial marker');

  const empty = mkCtx(() => ({ data: [], meta: { total: 0, next_page: null } }));
  const none = await ptf.fetch({ name: 'PTF', provider: 'powertofly' }, empty.ctx);
  check(Array.isArray(none) && none.length === 0, 'a present-and-empty data[] is an empty board');
  for (const [label, body] of [['{}', {}], ['{data:null}', { data: null }], ['{results:[]}', { results: [] }], ['""', ''], ['42', 42]]) {
    check(await throwsWith(() => ptf.fetch({ name: 'PTF', provider: 'powertofly' }, mkCtx(() => body).ctx), /unexpected response/),
      `an envelope of ${label} throws a descriptive error`);
  }

  // ── pagination ─────────────────────────────────────────────────────
  const fullPage = (page) => ({
    data: Array.from({ length: 100 }, (_, i) => row(page * 1000 + i)),
    meta: { page, per_page: 100, total: 99999, next_page: page + 1 },
  });
  const capped = mkCtx((url) => fullPage(Number(new URL(url).searchParams.get('page'))));
  const capJobs = await ptf.fetch({ name: 'PTF', provider: 'powertofly', max_pages: 3 }, capped.ctx);
  check(capped.calls.length === 3 && capJobs.length === 300, 'max_pages stops the walk even when the source reports more');
  check(capJobs.truncated?.reason === 'page-cap', 'a cap stop marks the board partial (page-cap)');

  const deflt = mkCtx((url) => fullPage(Number(new URL(url).searchParams.get('page'))));
  await ptf.fetch({ name: 'PTF', provider: 'powertofly' }, deflt.ctx);
  check(deflt.calls.length === 10, 'DEFAULT_MAX_PAGES bounds an unconfigured walk');

  // A full page with one malformed row still continues (raw count, not kept count).
  const bad = mkCtx((url) => {
    const p = Number(new URL(url).searchParams.get('page'));
    if (p === 1) { const pg = fullPage(1); pg.data[0] = { id: 'bad' }; return pg; }
    return { data: [row(5)], meta: { next_page: null } };
  });
  const badJobs = await ptf.fetch({ name: 'PTF', provider: 'powertofly' }, bad.ctx);
  check(bad.calls.length === 2 && badJobs.length === 100 && !badJobs.truncated, 'a malformed row does not end the walk early; short page 2 ends it complete');

  // Page 2 fails past retry: keep page 1, mark fetch-error, no max_pages warning.
  const errs = [];
  const origErr = console.error;
  console.error = (...args) => { errs.push(args.join(' ')); };
  let failJobs;
  try {
    const failing = mkCtx((url) => {
      const p = Number(new URL(url).searchParams.get('page'));
      if (p === 1) return fullPage(1);
      const e = new Error('HTTP 503'); /** @type {any} */ (e).status = 503; throw e;
    });
    failing.ctx.sleep = async () => {};
    failJobs = await ptf.fetch({ name: 'PTF', provider: 'powertofly', max_pages: 5 }, failing.ctx);
  } finally {
    console.error = origErr;
  }
  check(failJobs.length === 100 && failJobs.truncated?.reason === 'fetch-error', 'a page-2 failure keeps page 1 and marks fetch-error');
  check(!errs.some((m) => /raise max_pages/.test(m)), 'the "raise max_pages" warning does not fire on a fetch-error stop');

  // A page-1 failure is fatal (nothing read).
  check(await throwsWith(() => ptf.fetch({ name: 'PTF', provider: 'powertofly' }, mkCtx(() => { const e = new Error('HTTP 404'); /** @type {any} */ (e).status = 404; throw e; }).ctx), /404/),
    'a page-1 failure throws');

  // keywords → keyword-scoped marker.
  const kw = await ptf.fetch({ name: 'PTF', careers_url: searchUrl }, mkCtx(() => payload).ctx);
  check(kw.queryScope?.config === 'keywords' && JSON.stringify(kw.queryScope.queries) === '["Java"]', 'a keywords search is marked queryScope keywords');

  // ── probe ──────────────────────────────────────────────────────────
  const probe = mkCtx((url) => fullPage(Number(new URL(url).searchParams.get('page'))));
  const probeJobs = await ptf.fetch({ name: 'PTF', provider: 'powertofly' }, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1 && !probeJobs.truncated, 'ctx.maxPages: 1 → exactly one list request and no cap marker');
  class Budget extends Error {}
  const budgetErr = new Budget('budget');
  let caught;
  try {
    await ptf.fetch({ name: 'PTF', provider: 'powertofly' }, {
      maxPages: 2, sleep: async () => {},
      fetchJson: async (url) => { if (new URL(url).searchParams.get('page') === '2') throw budgetErr; return fullPage(1); },
    });
  } catch (e) { caught = e; }
  check(caught === budgetErr, 'a fetch rejection while probing propagates unwrapped');
} catch (e) {
  fail(`powertofly provider tests crashed: ${e.stack || e.message}`);
}
