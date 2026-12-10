#!/usr/bin/env node
/**
 * daily-top5.mjs — zero-token daily shortlist for the pending inbox.
 *
 * Step 1 of the daily Top 5 workflow (`modes/_custom.md` → "Daily Top 5"):
 *
 *   rank    Read data/pipeline.md pending rows, drop rows whose location fits
 *           no tier in config/daily-top5.yml, score the rest on location tier +
 *           title keywords + years + freshness, and write the best `candidates`
 *           rows to data/daily/{date}-candidates.{json,md}. Rows already
 *           recorded in data/daily/state.tsv are skipped.
 *   record  Append triage/decision verdicts from a JSON file to state.tsv:
 *           [{ "url", "verdict", "score", "note" }]. URLs never pass through argv.
 *
 * No network, no model call. The personal preferences live in the user-layer
 * config/daily-top5.yml; this script holds none.
 *
 * Usage:
 *   node daily-top5.mjs rank [--date YYYY-MM-DD] [--json]
 *   node daily-top5.mjs record --in verdicts.json [--date YYYY-MM-DD]
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const ROOT = getCareerOpsRoot();
const PIPELINE = join(ROOT, 'data', 'pipeline.md');
const CONFIG = join(ROOT, 'config', 'daily-top5.yml');
const DAILY_DIR = join(ROOT, 'data', 'daily');
const STATE = join(DAILY_DIR, 'state.tsv');
const STATE_HEADER = 'date\turl\tverdict\tscore\tnote\n';
const VERDICTS = new Set(['PASS', 'MARGINAL', 'FAIL', 'SKIP', 'SHOWN', 'APPROVED', 'REJECTED', 'APPLIED']);

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function compileOne(raw) {
  let kw = String(raw).trim();
  let whole = false;
  if (kw.toLowerCase().startsWith('word:')) { kw = kw.slice(5).trim(); whole = true; }
  if (/^[A-Za-z]{1,3}$/.test(kw)) whole = true;
  const body = escapeRe(kw);
  return whole ? new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu') : new RegExp(body, 'iu');
}

/**
 * Compile one keyword: `word:X` or an ASCII word of <=3 letters matches on word
 * boundaries; "A + B" (spaces around +) requires every term, in any order.
 * Returns { test(text), all } where `all` marks a multi-term keyword.
 */
export function compileKeyword(raw) {
  const terms = String(raw).split(/\s\+\s/).map((t) => t.trim()).filter(Boolean);
  if (terms.length <= 1) {
    const re = compileOne(raw);
    return { test: (text) => re.test(String(text)), all: false };
  }
  const res = terms.map(compileOne);
  return { test: (text) => res.every((re) => re.test(String(text))), all: true };
}

export function compileConfig(cfg) {
  const tiers = (cfg?.location_tiers ?? []).map((t) => ({
    name: String(t.name), score: Number(t.score) || 0, res: (t.match ?? []).map(compileKeyword),
  }));
  const titles = (cfg?.title_scores ?? []).map((t) => ({
    score: Number(t.score) || 0, res: (t.match ?? []).map(compileKeyword), words: (t.match ?? []).map(String),
  }));
  return {
    tiers, titles,
    candidates: Number.isInteger(cfg?.candidates) && cfg.candidates > 0 ? cfg.candidates : 15,
    top: Number.isInteger(cfg?.top) && cfg.top > 0 ? cfg.top : 5,
    maxYears: Number.isFinite(cfg?.max_years) ? cfg.max_years : 10,
    maxPerCompany: Number.isInteger(cfg?.max_per_company) && cfg.max_per_company > 0 ? cfg.max_per_company : 2,
    // A row with no location at all (some boards never state one) is excluded
    // unless the config names a tier for it.
    unknownLocation: cfg?.unknown_location && Number.isFinite(Number(cfg.unknown_location.score))
      ? { name: String(cfg.unknown_location.name ?? 'unknown'), score: Number(cfg.unknown_location.score) }
      : null,
  };
}

/** `- [ ] url | company | title | location | posted: YYYY-MM-DD | yrs: 5+` → object, else null. */
export function parsePendingLine(line) {
  const m = /^- \[ \] (.+)$/.exec(line);
  if (!m) return null;
  const parts = m[1].split(' | ').map((s) => s.trim());
  const url = parts[0];
  if (!/^https?:\/\//.test(url)) return null;
  // The scanner drops the location cell when a posting has none, so the
  // fourth cell may already be a labelled field ("posted: …").
  const labelled = (cell) => /^[a-z_ ]{2,20}:\s/i.test(cell ?? '');
  const hasLocation = parts.length > 3 && !labelled(parts[3]);
  const row = { url, company: parts[1] ?? '', title: parts[2] ?? '', location: hasLocation ? parts[3] : '', posted: null, yrs: null };
  for (const p of parts.slice(hasLocation ? 4 : 3)) {
    const pm = /^posted:\s*(\d{4}-\d{2}-\d{2})/.exec(p);
    if (pm) row.posted = pm[1];
    const ym = /^yrs:\s*(\d+)/.exec(p);
    if (ym) row.yrs = Number(ym[1]);
  }
  return row;
}

/** Best tier over the location's parts ("北京/深圳", "A; B", "A · B"). */
export function locationTier(location, tiers) {
  const parts = String(location).split(/\s*(?:\/|;|、|,|·|\bor\b)\s*/).filter(Boolean);
  const whole = String(location);
  let best = null;
  for (const tier of tiers) {
    const hit = tier.res.some((re) => re.test(whole) && (re.all || parts.length <= 1 || parts.some((p) => re.test(p))));
    if (hit && (!best || tier.score > best.score)) best = tier;
  }
  return best;
}

export function scoreRow(row, cc, today) {
  // No location cell: some boards put the city in the title ("资深Java开发工程师（武汉）").
  const tier = String(row.location ?? '').trim()
    ? locationTier(row.location, cc.tiers)
    : (locationTier(row.title, cc.tiers) ?? cc.unknownLocation);
  if (!tier) return null;
  let score = tier.score;
  const why = [tier.name];
  for (const group of cc.titles) {
    const i = group.res.findIndex((re) => re.test(row.title));
    if (i !== -1) { score += group.score; why.push(`${group.score > 0 ? '+' : ''}${group.score} ${group.words[i]}`); }
  }
  if (row.yrs != null && row.yrs > cc.maxYears) { score -= 10; why.push(`-10 要求${row.yrs}年+`); }
  if (row.posted) {
    const days = (Date.parse(today) - Date.parse(row.posted)) / 86400000;
    if (days <= 7) { score += 5; why.push('+5 新'); } else if (days > 30) { score -= 5; why.push('-5 旧'); }
  }
  return { ...row, score, tier: tier.name, why: why.join('；') };
}

export function readState(path = STATE) {
  if (!existsSync(path)) return new Map();
  const map = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n').slice(1)) {
    const [date, url, verdict, score, note] = line.split('\t');
    if (url) map.set(url, { date, verdict, score, note });
  }
  return map;
}

export function rank(pipelineText, cc, state, today) {
  const rows = pipelineText.split('\n').map(parsePendingLine).filter(Boolean);
  const scored = [];
  let excludedLocation = 0;
  let alreadySeen = 0;
  for (const row of rows) {
    if (state.has(row.url)) { alreadySeen++; continue; }
    const s = scoreRow(row, cc, today);
    if (!s) { excludedLocation++; continue; }
    scored.push(s);
  }
  scored.sort((a, b) => b.score - a.score || String(b.posted).localeCompare(String(a.posted)));
  const perCompany = new Map();
  const candidates = [];
  for (const s of scored) {
    const key = s.company.toLowerCase();
    const n = perCompany.get(key) ?? 0;
    if (n >= cc.maxPerCompany) continue;
    perCompany.set(key, n + 1);
    candidates.push(s);
    if (candidates.length >= cc.candidates) break;
  }
  return { pending: rows.length, alreadySeen, excludedLocation, eligible: scored.length, candidates };
}

function mdCell(s) { return String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' '); }

function todayInChina() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i !== -1 ? argv[i + 1] : undefined;
}

function main(argv) {
  const cmd = argv[0];
  const date = argValue(argv, '--date') ?? todayInChina();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD');
  mkdirSync(DAILY_DIR, { recursive: true });

  if (cmd === 'rank') {
    if (!existsSync(CONFIG)) throw new Error(`missing ${CONFIG} (copy config/daily-top5.example.yml)`);
    const cc = compileConfig(yaml.load(readFileSync(CONFIG, 'utf8')));
    const result = rank(readFileSync(PIPELINE, 'utf8'), cc, readState(), date);
    const out = { date, top: cc.top, ...result };
    writeFileSync(join(DAILY_DIR, `${date}-candidates.json`), JSON.stringify(out, null, 2) + '\n');
    const md = [
      `# ${date} 候选（预排，未读 JD）`, '',
      `待处理 ${result.pending} 条；已处理过 ${result.alreadySeen}；地点不符 ${result.excludedLocation}；可选 ${result.eligible}；取前 ${result.candidates.length}。`, '',
      '| # | 分 | 公司 | 职位 | 地点 | 档位与理由 | 发布 |', '|---|----|------|------|------|------------|------|',
      ...result.candidates.map((c, i) => `| ${i + 1} | ${c.score} | ${mdCell(c.company)} | [${mdCell(c.title)}](${c.url}) | ${mdCell(c.location)} | ${mdCell(c.why)} | ${c.posted ?? ''} |`),
      '',
    ].join('\n');
    writeFileSync(join(DAILY_DIR, `${date}-candidates.md`), md);
    if (argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
    else console.log(md);
    return;
  }

  if (cmd === 'record') {
    const inPath = argValue(argv, '--in');
    if (!inPath) throw new Error('record needs --in <verdicts.json>');
    const items = JSON.parse(readFileSync(inPath, 'utf8'));
    if (!Array.isArray(items)) throw new Error('verdicts file must be a JSON array');
    if (!existsSync(STATE)) writeFileSync(STATE, STATE_HEADER);
    let n = 0;
    for (const it of items) {
      const verdict = String(it?.verdict ?? '').toUpperCase();
      if (typeof it?.url !== 'string' || !/^https?:\/\//.test(it.url) || !VERDICTS.has(verdict)) {
        console.error(`skip invalid item: ${JSON.stringify(it).slice(0, 120)}`);
        continue;
      }
      const clean = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
      appendFileSync(STATE, [date, clean(it.url), verdict, clean(it.score), clean(it.note)].join('\t') + '\n');
      n++;
    }
    console.log(`recorded ${n} verdict(s) in ${STATE}`);
    return;
  }

  console.error('usage: node daily-top5.mjs rank [--date YYYY-MM-DD] [--json] | record --in verdicts.json');
  process.exit(2);
}

if (isMainModule(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(`daily-top5: ${err.message}`); process.exit(1); }
}
