// tests/providers/web3career.test.mjs — web3.career job board provider:
// listing-path detection, row parsing, pagination stops, probe behaviour.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — web3career (web3.career listing pages)');
try {
  const modUrl = pathToFileURL(join(ROOT, 'providers/web3career.mjs')).href;
  const web3 = (await import(modUrl)).default;
  const { listingPath, parseWeb3CareerPage, parseWeb3Date, buildListUrl } = await import(modUrl);
  const { isOfferSeen, markOfferSeen } = await import(pathToFileURL(join(ROOT, 'scan.mjs')).href);

  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));

  check(web3.id === 'web3career', 'web3career.id is "web3career"');

  // ── detect / listingPath ───────────────────────────────────────────
  check(web3.detect({ careers_url: 'https://web3.career/backend+remote-jobs' })?.url === 'https://web3.career/backend+remote-jobs', 'detect() claims a tag+remote listing view');
  check(listingPath('https://web3.career/web3-jobs-asia/') === '/web3-jobs-asia', 'trailing slash is dropped');
  check(listingPath('https://web3.career/remote-jobs?page=3') === '/remote-jobs', 'query string is ignored');
  check(listingPath('https://web3.career/') === '/', 'board root is a listing view');
  check(listingPath('http://web3.career/remote-jobs') === null, 'http:// is rejected');
  check(listingPath('https://web3.career.evil.example/remote-jobs') === null, 'look-alike host is rejected');
  check(listingPath('https://evil.example/remote-jobs') === null, 'another host is rejected');
  check(listingPath('https://web3.career:8443/remote-jobs') === null, 'an explicit port is rejected');
  check(listingPath('https://web3.career/senior-engineer-acme/123456') === null, 'a job detail page is not a listing view');
  check(listingPath('https://web3.career/a/b/c') === null, 'a nested path is rejected');
  check(listingPath('not a url') === null && listingPath(42) === null && listingPath(null) === null, 'junk input → null');
  check(web3.detect({ provider: 'web3career' })?.url === 'https://web3.career/remote-jobs', 'explicit provider with no careers_url reads /remote-jobs');
  check(web3.detect({}) === null && web3.detect({ careers_url: 'https://example.com/' }) === null && web3.detect(null) === null, 'detect() returns null for other entries');
  check(buildListUrl('/remote-jobs', 1) === 'https://web3.career/remote-jobs' && buildListUrl('/remote-jobs', 2) === 'https://web3.career/remote-jobs?page=2', 'page 1 has no page param; later pages do');

  // ── parsing ────────────────────────────────────────────────────────
  check(parseWeb3Date('2026-12-05 08:12:50+07:00') === Date.parse('2026-12-05T08:12:50+07:00'), 'board datetime with a space separator parses');
  check(parseWeb3Date('garbage') === undefined && parseWeb3Date('') === undefined, 'bad datetime → undefined');

  const isoAgo = (days) => {
    const d = new Date(Date.now() - days * 86_400_000);
    return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)}+00:00`;
  };
  const row = ({ id, title, company = 'Acme', loc = '<span style="x">Remote</span>', ago = 1, href }) => `
    <tr data-jobid=${id} onclick="tableTurboRowClick(event, '/${href ?? `role-acme/${id}`}')" class="job-row-grid table_row">
      <td data-jobid=${id} class=cell-main scope=row><div class="d-flex"><div class="d-flex flex-column">
        <div class=job-title-mobile><a data-jobid=${id} href="/${href ?? `role-acme/${id}`}"><h2 data-jobid=${id} class="fs-6"> ${title} </h2></a></div>
        <div class="d-flex job-company-location"><a href="/${href ?? `role-acme/${id}`}"><h3 data-jobid=${id} class=""> ${company} </h3></a>
          <span data-jobid=${id} class=job-location-mobile> <span class=job-loc-pin>📍</span> ${loc} </span>
        </div></div></div></td>
      <td class="cell-posted"><time datetime="${isoAgo(ago)}"> 1d </time></td>
      <td class=cell-tags><div><span class="my-badge"><a href="/java-jobs"> java </a></span></div></td>
    </tr>`;
  const sponsor = `<tr id=sponsor_2 onclick="tableTurboRowClickBanner(event, '/bootcamp')" class="sponsor-row-grid"><td>Ad</td></tr>`;
  const page = (rows) => `<html><body><table><tbody>${sponsor}${rows.join('\n')}</tbody></table></body></html>`;

  const multiLoc = '<a data-jobid=3 href="/web3-jobs-chicago">Chicago</a><span>,</span> <a href="/web3-jobs-illinois">IL</a><span>,</span> <a href="/web3-jobs-united-states">United States</a>';
  const parsed = parseWeb3CareerPage(page([
    row({ id: 1, title: 'Senior Java Backend Engineer &amp; Lead', company: 'BigCo &amp; Sons' }),
    row({ id: 2, title: 'KOL Lead APAC', loc: '<a href="/web3-jobs-hong-kong">Hong Kong</a><span>,</span> <a href="/web3-jobs-hong-kong">Hong Kong</a>' }),
    row({ id: 3, title: 'Counsel', loc: multiLoc }),
    row({ id: 4, title: '   ' }),
    row({ id: 5, title: 'Mismatched link', href: 'other-role/999' }),
  ]));
  check(parsed.rawCount === 5 && parsed.jobs.length === 3, 'rows without a title or with a foreign detail link are dropped; sponsor rows are ignored', `raw ${parsed.rawCount}, jobs ${parsed.jobs.length}`);
  const [a, b, c] = parsed.jobs;
  check(a.title === 'Senior Java Backend Engineer & Lead' && a.company === 'BigCo & Sons', 'entities in title and company are decoded', `${a.title} | ${a.company}`);
  check(a.url === 'https://web3.career/role-acme/1', 'url is the absolute detail page');
  check(a.location === 'Remote' && !('locations' in a), '"Remote" is kept as location text but not as a place');
  check(b.location === 'Hong Kong, Hong Kong' && JSON.stringify(b.locations) === '["Hong Kong, Hong Kong"]', 'linked place parts are joined', b.location);
  check(c.location === 'Chicago, IL, United States', 'three-part location joins with commas', c.location);
  check(typeof a.postedAt === 'number' && Number.isFinite(a.postedAt), 'postedAt comes from <time datetime>');
  check(JSON.stringify(a.listingIdentity) === JSON.stringify({ ats_provider: 'web3career', board_slug: 'web3.career', posting_id: '1' }), 'listingIdentity carries the row data-jobid');

  // Same posting reached under another slug is already seen via listingIdentity.
  const seen = new Set();
  markOfferSeen(a, seen);
  check(isOfferSeen({ ...a, url: 'https://web3.career/renamed-role-slug/1' }, seen), 'same data-jobid under a different slug URL is already seen');

  // ── fetch ──────────────────────────────────────────────────────────
  const fullPage = (start, ago = 1) => page(Array.from({ length: 15 }, (_, i) => row({ id: start + i, title: `Role ${start + i}`, ago })));
  const mkCtx = (handler) => {
    const calls = [];
    return {
      calls,
      ctx: {
        fetchText: async (url, opts) => { calls.push({ url, opts }); return handler(url, opts); },
        fetchJson: async () => { throw new Error('fetchJson must not be used'); },
        sleep: async () => {},
      },
    };
  };
  const entry = { name: 'Acme board', careers_url: 'https://web3.career/backend+remote-jobs' };
  const pageNo = (url) => Number(new URL(url).searchParams.get('page') || '1');

  const walk = mkCtx((url) => (pageNo(url) < 3 ? fullPage(pageNo(url) * 100) : page([row({ id: 900, title: 'Last' })])));
  const walked = await web3.fetch(entry, walk.ctx);
  check(walked.length === 31 && walk.calls.length === 3 && !walked.truncated, 'walks pages until a short page', `${walked.length} jobs, ${walk.calls.length} calls`);
  check(walk.calls.every((c) => c.opts?.redirect === 'error'), 'every request passes redirect: "error"');
  check(walk.calls[0].url === 'https://web3.career/backend+remote-jobs' && walk.calls[1].url === 'https://web3.career/backend+remote-jobs?page=2', 'requests go to the listing view on the fixed origin');

  const capped = mkCtx((url) => fullPage(pageNo(url) * 100));
  const cappedJobs = await web3.fetch({ ...entry, max_pages: 2 }, capped.ctx);
  check(capped.calls.length === 2 && cappedJobs.truncated?.reason === 'page-cap', 'max_pages caps the walk and marks it truncated', JSON.stringify(cappedJobs.truncated));

  const deflt = mkCtx((url) => fullPage(pageNo(url) * 100));
  await web3.fetch(entry, deflt.ctx);
  check(deflt.calls.length === 10, 'DEFAULT_MAX_PAGES (10) stops an endless board', String(deflt.calls.length));

  const echo = mkCtx(() => fullPage(100));
  const echoed = await web3.fetch(entry, echo.ctx);
  check(echo.calls.length === 2 && echoed.length === 15 && !echoed.truncated, 'a page that repeats already-seen ids ends the walk as complete');

  const aged = mkCtx((url) => (pageNo(url) === 1 ? fullPage(100, 2) : fullPage(pageNo(url) * 100, 400)));
  const agedJobs = await web3.fetch(entry, aged.ctx);
  check(aged.calls.length === 2 && agedJobs.length === 30 && !agedJobs.truncated, 'a page older than max_age_days ends the walk as complete', `${aged.calls.length} calls`);
  const noAge = mkCtx((url) => fullPage(pageNo(url) * 100, 400));
  await web3.fetch({ ...entry, max_age_days: 0, max_pages: 3 }, noAge.ctx);
  check(noAge.calls.length === 3, 'max_age_days: 0 turns the recency stop off');

  const probe = mkCtx((url) => fullPage(pageNo(url) * 100));
  const probed = await web3.fetch(entry, { ...probe.ctx, maxPages: 1 });
  check(probe.calls.length === 1 && !probed.truncated, 'probe (maxPages: 1) makes exactly one request and no truncation mark');

  const budgetErr = new Error('budget');
  let caught;
  try { await web3.fetch(entry, { ...mkCtx(() => { throw budgetErr; }).ctx, maxPages: 1 }); } catch (e) { caught = e; }
  check(caught === budgetErr, 'a fetch rejection during a probe propagates unwrapped');

  const partial = mkCtx((url) => {
    if (pageNo(url) === 1) return fullPage(100);
    const e = new Error('HTTP 404'); e.status = 404; throw e;
  });
  const partialJobs = await web3.fetch(entry, partial.ctx);
  check(partialJobs.length === 15 && partialJobs.truncated?.reason === 'fetch-error', 'a later-page failure keeps earlier pages and marks fetch-error (not page-cap)');

  let threw = null;
  try {
    await web3.fetch(entry, mkCtx(() => { const e = new Error('HTTP 403'); e.status = 403; e.cfMitigated = 'challenge'; throw e; }).ctx);
  } catch (e) { threw = e; }
  check(threw && /Cloudflare/.test(threw.message), 'a Cloudflare 403 on page 1 is a named error', threw?.message);

  threw = null;
  try { await web3.fetch(entry, mkCtx(() => '<html><head><title>Just a moment...</title></head></html>').ctx); } catch (e) { threw = e; }
  check(threw && /challenge page/.test(threw.message), 'a 200 challenge interstitial is a named error, not an empty board');

  const empty = await web3.fetch(entry, mkCtx(() => '<html><body><table><tbody></tbody></table></body></html>').ctx);
  check(Array.isArray(empty) && empty.length === 0, 'a page with no posting markup is an empty board');

  threw = null;
  try {
    await web3.fetch(entry, mkCtx(() => `<html><body><div onclick="tableTurboRowClick(event, '/role-acme/77')">x</div></body></html>`).ctx);
  } catch (e) { threw = e; }
  check(threw && /markup changed/.test(threw.message), 'posting links with no parseable rows throw (markup change)');

  threw = null;
  try { await web3.fetch(entry, mkCtx(() => page([row({ id: 8, title: ' ' })])).ctx); } catch (e) { threw = e; }
  check(threw && /markup changed/.test(threw.message), 'rows present but none parsed throw on page 1');

  const guard = mkCtx(() => { throw new Error('fetch must not run'); });
  threw = null;
  try { await web3.fetch({ name: 'X', careers_url: 'https://evil.example/remote-jobs' }, guard.ctx); } catch (e) { threw = e; }
  check(threw && /careers_url/.test(threw.message) && guard.calls.length === 0, 'a foreign careers_url throws before any request');
} catch (e) {
  fail(`web3career provider tests crashed: ${e.stack || e.message}`);
}
