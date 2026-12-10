// tests/providers/remotesome.test.mjs — Remotesome all-remote board: explicit
// detect, list normalization (location/timezone text, salary, description),
// role filter, pagination, empty-vs-broken split, probe cooperation.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — remotesome (Remotesome public job list)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/remotesome.mjs')).href;
  const remotesome = (await import(modUrl)).default;
  const { parseRemotesomeJobs, resolveRoles, buildListUrl, timezoneWindow, LIST_URL } = await import(modUrl);
  const { isOfferSeen, markOfferSeen } = await import(pathToFileURL(join(ROOT, 'scan.mjs')).href);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));

  check(remotesome.id === 'remotesome', 'remotesome.id is "remotesome"');

  // ── detect ─────────────────────────────────────────────────────────
  check(remotesome.detect({ provider: 'remotesome' })?.url === LIST_URL, 'detect() claims an explicit provider: remotesome entry');
  check(remotesome.detect({ careers_url: 'https://app.remotesome.com/jobs' }) === null, 'detect() does not claim by URL');
  check(remotesome.detect({}) === null && remotesome.detect(null) === null, 'detect() returns null for junk');

  // ── roles / URL ────────────────────────────────────────────────────
  check(JSON.stringify(resolveRoles({ remotesome: { roles: ['backend', 'FULLSTACK'] } })) === '["BACKEND","FULLSTACK"]', 'roles are upper-cased');
  check(resolveRoles({}).length === 0 && JSON.stringify(resolveRoles({ remotesome: { roles: 'BACKEND' } })) === '["BACKEND"]', 'roles absent → []; a bare string is one role');
  let threw = false;
  try { resolveRoles({ remotesome: { roles: ['BACK END&x=1'] } }); } catch { threw = true; }
  check(threw, 'an invalid role throws as a config error');
  check(buildListUrl(2, ['BACKEND', 'FULLSTACK']) === `${LIST_URL}?perPage=100&page=2&roles=BACKEND,FULLSTACK`, 'list URL carries page size, page and roles');
  check(timezoneWindow('UTC+0', 'UTC+8') === 'UTC+0 to UTC+8' && timezoneWindow('UTC+5.30', 'UTC+5.30') === 'UTC+5.30' && timezoneWindow(null, 'bad') === '', 'timezone window formatting');

  // ── parse ──────────────────────────────────────────────────────────
  const rows = [
    {
      id: '11111111-aaaa-4bbb-8ccc-000000000001', state: 'ACTIVE', createdAt: '2026-12-01T17:38:07.178Z',
      company: { id: 'c0000000-0000-4000-8000-000000000001', data: { name: 'Acme' } },
      data: {
        positionTitle: ' Senior Backend Engineer ', role: 'BACKEND', contractType: 'full-time',
        countries: [], worldwide: false, timezoneFrom: 'UTC+0', timezoneTo: 'UTC+8',
        salaryFrom: 60000, salaryTo: 90000, salaryCurrency: 'USD',
        textSections: [{ order: 1, htmlText: '<p>Second</p>' }, { order: 0, htmlText: 'About Acme\n\nJava &amp; Spring' }],
      },
    },
    {
      id: '11111111-aaaa-4bbb-8ccc-000000000002', state: 'ACTIVE', createdAt: 'nope',
      company: { data: { name: 'ExampleCo' } },
      data: { positionTitle: 'Lead Fullstack Engineer', contractType: 'contractor', countries: ['Argentina', 'Chile', 'Argentina'], worldwide: true, salaryFrom: 0, salaryTo: 0, textSections: [] },
    },
    { id: '11111111-aaaa-4bbb-8ccc-000000000003', state: 'CLOSED', data: { positionTitle: 'Closed role' } },
    { id: '11111111-aaaa-4bbb-8ccc-000000000004', data: { positionTitle: '   ' } },
    { id: 'bad id/../x', data: { positionTitle: 'Bad id' } },
    { data: { positionTitle: 'No id' } },
    null,
  ];
  const jobs = parseRemotesomeJobs(rows);
  check(jobs.length === 2, 'only ACTIVE rows with a title and a usable id are kept', `got ${jobs.length}`);
  const [a, b] = jobs;
  check(a.title === 'Senior Backend Engineer' && a.url === 'https://app.remotesome.com/jobs/11111111-aaaa-4bbb-8ccc-000000000001', 'title trimmed; url is the public job page');
  check(a.company === 'Acme', 'company from company.data.name');
  check(a.location === 'UTC+0 to UTC+8' && !('locations' in a), 'timezone-only posting: location is the UTC window', JSON.stringify(a.location));
  check(a.postedAt === Date.parse('2026-12-01T17:38:07.178Z'), 'postedAt from createdAt');
  check(a.employmentType === 'full_time', 'full-time → full_time');
  check(a.salary?.min === 60000 && a.salary?.max === 90000 && a.salary?.currency === 'USD', 'salary range kept with currency');
  check(a.description.startsWith('About Acme') && a.description.includes('Java & Spring') && a.description.includes('Second') && !a.description.includes('<'), 'text sections ordered, decoded and joined', JSON.stringify(a.description));
  check(JSON.stringify(a.listingIdentity) === JSON.stringify({ ats_provider: 'remotesome', board_slug: 'c0000000-0000-4000-8000-000000000001', posting_id: '11111111-aaaa-4bbb-8ccc-000000000001' }), 'listingIdentity is (remotesome, company id, posting id)');
  check(b.location === 'Argentina / Chile · Worldwide' && JSON.stringify(b.locations) === '["Argentina","Chile"]', 'countries deduped and joined; worldwide adds "Worldwide"', JSON.stringify(b.location));
  check(b.employmentType === 'contract' && !('postedAt' in b) && !('salary' in b) && !('description' in b), 'contractor → contract; bad date, zero salary, no text leave keys off');
  check(!('listingIdentity' in b), 'a row without a company id carries no listingIdentity');

  // listingIdentity dedup across two URLs
  const seen = new Set();
  try {
    markOfferSeen({ ...a }, seen);
    check(isOfferSeen({ ...a, url: 'https://app.remotesome.com/talent/jobs/11111111-aaaa-4bbb-8ccc-000000000001' }, seen), 'the same posting at a second URL is already seen');
  } catch (e) {
    fail(`markOfferSeen/isOfferSeen shape: ${e.message}`);
  }

  // ── fetch ──────────────────────────────────────────────────────────
  const mkRow = (i) => ({ id: `id-${i}`, state: 'ACTIVE', company: { id: 'co-1', data: { name: 'Acme' } }, data: { positionTitle: `Role ${i}`, countries: ['Philippines'] } });
  const mkCtx = (handler, extra = {}) => {
    const calls = [];
    return { calls, ctx: { fetchJson: async (url, opts) => { calls.push({ url, opts }); return handler(url, opts); }, sleep: async () => {}, ...extra } };
  };

  const one = mkCtx(() => ({ totalItems: 2, data: [mkRow(1), mkRow(2)] }));
  const oneJobs = await remotesome.fetch({ name: 'Remotesome', provider: 'remotesome', remotesome: { roles: ['BACKEND'] } }, one.ctx);
  check(oneJobs.length === 2 && one.calls.length === 1, 'a short first page is the whole board (one request)');
  check(one.calls.every((c) => c.opts?.redirect === 'error'), 'every request passes redirect: "error"');
  check(one.calls[0].url === `${LIST_URL}?perPage=100&page=1&roles=BACKEND`, 'roles filter reaches the request');
  check(!('truncated' in oneJobs), 'a complete board is not marked truncated');

  const pages = mkCtx((url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    const base = (page - 1) * 100;
    return { totalItems: 1000, data: Array.from({ length: 100 }, (_, i) => mkRow(base + i)) };
  });
  const capped = await remotesome.fetch({ name: 'R', provider: 'remotesome' }, pages.ctx);
  check(pages.calls.length === 5 && capped.length === 500 && capped.truncated?.reason === 'page-cap', 'DEFAULT_MAX_PAGES (5) stops the walk and marks page-cap', `${pages.calls.length} calls, ${JSON.stringify(capped.truncated)}`);
  const pages2 = mkCtx((url) => ({ totalItems: 1000, data: Array.from({ length: 100 }, (_, i) => mkRow(`${new URL(url).searchParams.get('page')}-${i}`)) }));
  await remotesome.fetch({ name: 'R', provider: 'remotesome', max_pages: 2 }, pages2.ctx);
  check(pages2.calls.length === 2, 'entry max_pages caps the walk');

  const exact = mkCtx((url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    return { totalItems: 100, data: page === 1 ? Array.from({ length: 100 }, (_, i) => mkRow(i)) : [] };
  });
  const exactJobs = await remotesome.fetch({ name: 'R', provider: 'remotesome' }, exact.ctx);
  check(exact.calls.length === 1 && exactJobs.length === 100, 'totalItems reached on a full page ends the walk');

  const partial = mkCtx((url) => {
    if (new URL(url).searchParams.get('page') === '1') return { totalItems: 300, data: Array.from({ length: 100 }, (_, i) => mkRow(i)) };
    const err = new Error('HTTP 404'); err.status = 404; throw err;
  });
  const origErr = console.error; const logged = []; console.error = (m) => logged.push(String(m));
  let partialJobs;
  try { partialJobs = await remotesome.fetch({ name: 'R', provider: 'remotesome' }, partial.ctx); } finally { console.error = origErr; }
  check(partialJobs.length === 100 && partialJobs.truncated?.reason === 'fetch-error', 'a later-page failure keeps earlier jobs and marks fetch-error');
  check(!logged.some((m) => m.includes('raise max_pages')), 'fetch-error stop does not print the raise-max_pages warning');

  const empty = await remotesome.fetch({ name: 'R', provider: 'remotesome' }, mkCtx(() => ({ totalItems: 0, data: [] })).ctx);
  check(Array.isArray(empty) && empty.length === 0, 'present-and-empty data[] → []');

  for (const [label, body] of [['{}', {}], ['data: null', { data: null }], ['data: {}', { data: {} }], ['a string', ''], ['null', null]]) {
    threw = false;
    try { await remotesome.fetch({ name: 'R', provider: 'remotesome' }, mkCtx(() => body).ctx); } catch (e) { threw = /remotesome: unexpected response/.test(e.message); }
    check(threw, `envelope ${label} throws a descriptive error`);
  }

  threw = false;
  const bad = mkCtx(() => ({ totalItems: 0, data: [] }));
  try { await remotesome.fetch({ name: 'R', provider: 'remotesome', remotesome: { roles: ['x y'] } }, bad.ctx); } catch { threw = true; }
  check(threw && bad.calls.length === 0, 'an invalid roles config throws before any request');

  // probe: one request, rejection unwrapped
  const probe = mkCtx(() => ({ totalItems: 1000, data: Array.from({ length: 100 }, (_, i) => mkRow(i)) }));
  const probeJobs = await remotesome.fetch({ name: 'R', provider: 'remotesome' }, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1 && !('truncated' in probeJobs), 'ctx.maxPages: 1 → exactly one list request, no cap marker');
  class ProbePageBudgetReached extends Error {}
  const sentinel = new ProbePageBudgetReached('budget');
  let caught;
  try {
    await remotesome.fetch({ name: 'R', provider: 'remotesome' }, { fetchJson: async () => { throw sentinel; }, sleep: async () => {}, maxPages: 1 });
  } catch (e) { caught = e; }
  check(caught === sentinel, 'a fetch rejection during a probe propagates unwrapped');
} catch (e) {
  fail(`remotesome provider tests crashed: ${e.message}`);
}
