// tests/daily-top5.test.mjs — zero-token daily shortlist: parsing, location
// tiers, title scoring, per-company cap, state exclusion.
import { pass, fail, ROOT } from './helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\ndaily-top5 — inbox pre-ranker');
try {
  const mod = await import(pathToFileURL(join(ROOT, 'daily-top5.mjs')).href);
  const { compileConfig, parsePendingLine, locationTier, scoreRow, rank, compileKeyword } = mod;
  const check = (cond, okMsg, badMsg) => (cond ? pass(okMsg) : fail(badMsg ?? `NOT: ${okMsg}`));

  const cc = compileConfig({
    candidates: 3, top: 2, max_per_company: 1, max_years: 10,
    location_tiers: [
      { name: 'home', score: 40, match: ['Wuhan', '武汉'] },
      { name: 'remote', score: 35, match: ['Worldwide', 'APAC'] },
      { name: 'asia', score: 30, match: ['Singapore', 'word:SG'] },
      { name: 'cn', score: 25, match: ['上海', '深圳'] },
    ],
    title_scores: [
      { score: 20, match: ['Java'] },
      { score: -15, match: ['Frontend', 'word:QA'] },
    ],
  });

  const row = parsePendingLine('- [ ] https://x.example/j/1 | Acme | Senior Java Engineer | Singapore | posted: 2026-12-01 | yrs: 12+');
  check(row && row.company === 'Acme' && row.title === 'Senior Java Engineer' && row.posted === '2026-12-01' && row.yrs === 12, 'parsePendingLine reads url, company, title, posted, yrs');
  check(parsePendingLine('- [x] https://x.example/j/1 | A | B | C') === null, 'processed rows are ignored');
  const noLoc = parsePendingLine('- [ ] https://x.example/j/2 | Acme | Backend Engineer | posted: 2026-12-06 | yrs: 8+');
  check(noLoc.location === '' && noLoc.posted === '2026-12-06' && noLoc.yrs === 8, 'a row without a location cell keeps posted/yrs and an empty location');
  check(parsePendingLine('- [ ] not-a-url | A') === null, 'rows without a URL are ignored');

  check(locationTier('北京市/上海市', cc.tiers)?.name === 'cn', 'a multi-city list takes its acceptable city');
  check(locationTier('中国-北京', cc.tiers) === null, 'a city in no tier is excluded');
  check(locationTier('Hong Kong; Singapore', cc.tiers)?.name === 'asia', 'semicolon lists are split');
  check(locationTier('Wuhan · Singapore', cc.tiers)?.name === 'home', 'the best tier wins');
  check(!compileKeyword('SG').test('SGX Tower') && compileKeyword('SG').test('SG - Singapore'), 'short keywords match whole words only');

  const both = compileKeyword('Remote + China');
  check(both.all && both.test('Remote - China') && both.test('China (Remote)') && !both.test('Remote - US') && !both.test('中国 China'), '"A + B" keywords require every term in any order');
  const cr = compileConfig({ location_tiers: [{ name: 'china-remote', score: 37, match: ['Remote + China'] }, { name: 'remote', score: 35, match: ['Remote'] }] });
  check(locationTier('Remote, China', cr.tiers)?.name === 'china-remote', 'a multi-term tier matches across list separators');

  check(scoreRow({ ...row, location: '' }, cc, '2026-12-05') === null, 'no location is excluded by default');
  const cu = compileConfig({ unknown_location: { name: 'unknown', score: 15 }, location_tiers: [] });
  check(scoreRow({ url: 'https://x/1', company: '', title: 'Dev', location: '', posted: null, yrs: null }, cu, '2026-12-05')?.score === 15, 'unknown_location gives a configured tier to rows with no location');

  check(scoreRow({ url: 'https://x/2', company: '', title: '资深Java开发工程师（武汉）', location: '', posted: null, yrs: null }, cc, '2026-12-05')?.tier === 'home', 'with no location, a city in the title picks the tier');

  const s = scoreRow(row, cc, '2026-12-05');
  check(s.score === 30 + 20 - 10 + 5, 'score = tier + title + years penalty + freshness', String(s.score));
  check(scoreRow({ ...row, title: 'Frontend QA Lead' }, cc, '2026-12-05').score === 30 - 15 - 10 + 5, 'one hit per title group');

  const pipeline = [
    '- [ ] https://a/1 | A | Java Dev | Wuhan | posted: 2026-12-04',
    '- [ ] https://a/2 | A | Java Lead | Wuhan | posted: 2026-12-04',
    '- [ ] https://b/1 | B | Java Dev | Singapore',
    '- [ ] https://c/1 | C | Java Dev | 北京',
    '- [ ] https://d/1 | D | Engineer | Worldwide',
    '- [ ] https://e/1 | E | Java Dev | 上海',
  ].join('\n');
  const state = new Map([['https://d/1', { verdict: 'FAIL' }]]);
  const r = rank(pipeline, cc, state, '2026-12-05');
  check(r.pending === 6 && r.alreadySeen === 1 && r.excludedLocation === 1, 'counts pending, already-seen and excluded rows', JSON.stringify(r));
  check(r.candidates.map((c) => c.url).join(',') === 'https://a/1,https://b/1,https://e/1', 'per-company cap and candidate limit apply in score order', r.candidates.map((c) => c.url).join(','));
} catch (e) {
  fail(`daily-top5 tests crashed: ${e.message}`);
}
