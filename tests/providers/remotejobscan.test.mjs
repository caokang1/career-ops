// tests/providers/remotejobscan.test.mjs — RemoteJobScan board provider:
// sitemap parsing, recency window, opt-in JSON-LD detail enrichment.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — remotejobscan (RemoteJobScan sitemap + JSON-LD)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/remotejobscan.mjs')).href;
  const rjs = (await import(modUrl)).default;
  const { parseRemoteJobScanSitemap, parseRemoteJobScanDetail } = await import(modUrl);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));
  const SITEMAP = 'https://remotejobscan.com/sitemap.xml';

  check(rjs.id === 'remotejobscan', 'remotejobscan.id is "remotejobscan"');

  // ── detect ─────────────────────────────────────────────────────────
  check(rjs.detect({ provider: 'remotejobscan' })?.url === SITEMAP, 'explicit provider with no careers_url → sitemap');
  check(rjs.detect({ careers_url: 'https://remotejobscan.com/?lang=en' })?.url === SITEMAP, 'board careers_url is claimed');
  check(rjs.detect({ careers_url: 'http://remotejobscan.com/' }) === null, 'http:// is not claimed');
  check(rjs.detect({ careers_url: 'https://remotejobscan.com.evil.example/' }) === null, 'look-alike host is not claimed');
  check(rjs.detect({ careers_url: 'not a url' }) === null && rjs.detect({ careers_url: 7 }) === null && rjs.detect({}) === null && rjs.detect(null) === null, 'junk input → null');

  // ── sitemap ────────────────────────────────────────────────────────
  const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const url = (loc, lastmod) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<changefreq>daily</changefreq></url>`;
  const sitemap = (urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`;
  const fixture = sitemap([
    url('https://remotejobscan.com/', day(0)),
    url('https://remotejobscan.com/company/1/acme/', day(0)),
    url('https://remotejobscan.com/job/101/senior-backend-engineer-java/', day(1)),
    url('https://remotejobscan.com/job/102/ios-engineer/', day(3)),
    url('https://remotejobscan.com/job/103/old-role/', day(900)),
    url('https://remotejobscan.com/job/104/undated-role/'),
    url('https://evil.example/job/105/off-host/', day(1)),
    url('https://remotejobscan.com/job/101/senior-backend-engineer-java/', day(1)),
  ]);
  const rows = parseRemoteJobScanSitemap(fixture);
  check(rows.length === 4, 'only on-host /job/<id>/<slug>/ URLs are kept, deduped by id', String(rows.length));
  check(rows[0].url === 'https://remotejobscan.com/job/101/senior-backend-engineer-java/' && rows[0].id === '101', 'row url is rebuilt on the fixed origin');
  check(parseRemoteJobScanSitemap(sitemap([url('https://remotejobscan.com/', day(0))])).length === 0, 'a urlset with no job URLs is an empty board');
  let threw = null;
  try { parseRemoteJobScanSitemap('<html><title>Just a moment...</title></html>'); } catch (e) { threw = e; }
  check(threw && /expected an XML <urlset>/.test(threw.message), 'a non-sitemap body throws');
  threw = null;
  try { parseRemoteJobScanSitemap(''); } catch (e) { threw = e; }
  check(threw !== null, 'an empty body throws');

  // ── detail JSON-LD ─────────────────────────────────────────────────
  const ld = (obj) => `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"x"}]}</script>`
    + `<script type="application/ld+json">${JSON.stringify(obj)}</script></head><body></body></html>`;
  const detailHtml = ld({
    '@context': 'https://schema.org', '@type': 'JobPosting',
    title: 'Backend Developer Engineer (Java) &amp; Lead',
    description: '<p>Build <b>Java</b> services</p>',
    hiringOrganization: { '@type': 'Organization', name: 'ExampleCo', url: 'https://example.com/' },
    employmentType: ['FULL_TIME'], jobLocationType: 'TELECOMMUTE',
    applicantLocationRequirements: { '@type': 'Country', name: 'Worldwide' },
    datePosted: '2026-12-07',
  });
  const d = parseRemoteJobScanDetail(detailHtml);
  check(d.title === 'Backend Developer Engineer (Java) & Lead' && d.company === 'ExampleCo', 'title (decoded) and hiringOrganization come from JSON-LD', JSON.stringify(d));
  check(d.description === 'Build Java services', 'description HTML becomes text', d.description);
  check(d.workplaceType === 'remote' && d.employmentType === 'full_time' && d.postedAt === Date.parse('2026-12-07'), 'TELECOMMUTE → remote, FULL_TIME → full_time, datePosted → postedAt');
  check(!('location' in d), 'the site-default "Worldwide" is never copied into location');
  check(JSON.stringify(parseRemoteJobScanDetail('<html>no ld</html>')) === '{}' && JSON.stringify(parseRemoteJobScanDetail('<script type="application/ld+json">{bad</script>')) === '{}', 'missing or malformed JSON-LD → {}');

  // ── fetch ──────────────────────────────────────────────────────────
  const mkCtx = (handler, extra = {}) => {
    const calls = [];
    return {
      calls,
      ctx: {
        fetchText: async (u, opts) => { calls.push({ url: u, opts }); return handler(u, opts); },
        fetchJson: async () => { throw new Error('fetchJson must not be used'); },
        sleep: async () => {},
        ...extra,
      },
    };
  };
  const entry = { name: 'RJS', provider: 'remotejobscan' };

  const plain = mkCtx(() => fixture);
  const jobs = await rjs.fetch(entry, plain.ctx);
  check(plain.calls.length === 1 && plain.calls[0].url === SITEMAP, 'default scan makes exactly one request (the sitemap)');
  check(plain.calls[0].opts?.redirect === 'error', 'sitemap request passes redirect: "error"');
  check(jobs.length === 3 && !jobs.some((j) => j.url.includes('/103/')), 'rows older than max_age_days are dropped; undated rows kept', jobs.map((j) => j.url).join(' '));
  check(jobs.providerStats?.dropped?.max_age_days === 1 && !Object.keys(jobs).includes('providerStats'), 'the age drop is counted in non-enumerable providerStats');
  check(jobs[0].title === 'Senior Backend Engineer Java' && jobs[0].company === '' && jobs[0].location === '', 'default rows carry the slug title, empty company and empty location');
  check(!jobs.some((j) => 'description' in j), 'no description without fetchDetails');

  const all = await rjs.fetch({ ...entry, max_age_days: 0 }, mkCtx(() => fixture).ctx);
  check(all.length === 4, 'max_age_days: 0 keeps every dated row');

  const detailCtx = mkCtx((u) => {
    if (u === SITEMAP) return fixture;
    if (u.includes('/102/')) { const e = new Error('HTTP 500'); e.status = 500; throw e; }
    return detailHtml;
  }, { titleWanted: (t) => /engineer/i.test(t) });
  const detailed = await rjs.fetch({ ...entry, remotejobscan: { fetchDetails: true, detailLimit: 5 } }, detailCtx.ctx);
  const detailCalls = detailCtx.calls.filter((c) => c.url !== SITEMAP);
  check(detailCalls.every((c) => c.url.endsWith('/?lang=en') && c.opts?.redirect === 'error'), 'detail requests read the English page with redirect: "error"');
  check(!detailCalls.some((c) => c.url.includes('/104/')), 'details run only for rows ctx.titleWanted keeps');
  const enriched = detailed.find((j) => j.url.includes('/101/'));
  check(enriched?.company === 'ExampleCo' && enriched.workplaceType === 'remote' && enriched.location === '', 'an enriched row gets company/workplaceType but no location');
  const failed = detailed.find((j) => j.url.includes('/102/'));
  check(failed && failed.title === 'Ios Engineer' && failed.company === '' && detailed.length === 3, 'a failed detail keeps the sitemap row and the sweep finishes', failed?.title);

  const many = sitemap(Array.from({ length: 40 }, (_, i) => url(`https://remotejobscan.com/job/${1000 + i}/engineer-${i}/`, day(1))));
  const capCtx = mkCtx((u) => (u === SITEMAP ? many : detailHtml));
  await rjs.fetch({ ...entry, remotejobscan: { fetchDetails: true, detailLimit: 10 } }, capCtx.ctx);
  check(capCtx.calls.filter((c) => c.url !== SITEMAP).length === 10, 'detailLimit caps the detail requests (40 rows, limit 10)');

  const probe = mkCtx((u) => (u === SITEMAP ? fixture : (() => { throw new Error('detail during probe'); })()));
  await rjs.fetch({ ...entry, remotejobscan: { fetchDetails: true } }, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1, 'health probe: one request, no details');

  const budgetErr = new Error('budget');
  let caught;
  try { await rjs.fetch(entry, { ...mkCtx(() => { throw budgetErr; }).ctx, maxPages: 1 }); } catch (e) { caught = e; }
  check(caught === budgetErr, 'a fetch rejection during a probe propagates unwrapped');

  threw = null;
  try { await rjs.fetch(entry, mkCtx(() => '{"error": "invalid request"}').ctx); } catch (e) { threw = e; }
  check(threw && /urlset/.test(threw.message), 'a non-sitemap response throws instead of reading as empty');

  const guard = mkCtx(() => { throw new Error('fetch must not run'); });
  threw = null;
  try { await rjs.fetch({ name: 'X', provider: 'remotejobscan', careers_url: 'https://evil.example/' }, guard.ctx); } catch (e) { threw = e; }
  check(threw && /careers_url/.test(threw.message) && guard.calls.length === 0, 'a foreign careers_url throws before any request');
} catch (e) {
  fail(`remotejobscan provider tests crashed: ${e.stack || e.message}`);
}
