#!/usr/bin/env node
// Collect every translatable UI string from web/src and sync the locale
// dictionaries in src/lib/i18n/locales/ with it.
//
//   node scripts/i18n-extract.mjs            report: per locale, how many keys are missing / stale
//   node scripts/i18n-extract.mjs --write    add missing keys (value "") and drop stale ones
//   node scripts/i18n-extract.mjs --keys     print the source catalog as JSON (key → files)
//   node scripts/i18n-extract.mjs --check    exit 1 if any locale is missing a key (for CI)
//
// Call shapes it understands, each with literal double-quoted strings only
// (the i18n core requires literal keys, so a computed key is a bug anyway):
//   t("…")  t("…", vars)  t.ctx("context", "…")  t.n(count, "one", "other")
//   msg("…")  msgN(count, "one", "other")          (explore-provider wrappers)
// A t.n / msgN pair is stored under its English plural ("other") form, which
// is the key the core looks up first.
//
// An empty value means "not translated yet": the core treats "" as missing
// and falls back to English, so --write never makes the UI worse.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(WEB, "src");
const LOCALES_DIR = join(SRC, "lib", "i18n", "locales");

const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
const WS = String.raw`\s*`;
const PATTERNS = [
  // t.ctx("context", "English")
  { re: new RegExp(String.raw`\bt\.ctx\(${WS}${STR}${WS},${WS}${STR}`, "g"), key: (m) => `${unq(m[1])}|${unq(m[2])}` },
  // t.n(count, "one", "other") / msgN(count, "one", "other")
  {
    re: new RegExp(String.raw`\b(?:t\.n|msgN)\(${WS}[^,()]+(?:\([^()]*\))?[^,()]*,${WS}${STR}${WS},${WS}${STR}`, "g"),
    key: (m) => unq(m[2]),
    one: (m) => unq(m[1]),
  },
  // t("English") / msg("English")
  { re: new RegExp(String.raw`(?<![\w.])(?:t|msg)\(${WS}${STR}`, "g"), key: (m) => unq(m[1]) },
];

function unq(literal) {
  return JSON.parse(`"${literal.replace(/\\'/g, "'")}"`);
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "locales" || name === "node_modules") continue;
      yield* walk(path);
    } else if (/\.(tsx?|mjs)$/.test(name) && !/\.d\.ts$/.test(name)) {
      yield path;
    }
  }
}

/** key → { files: Set, one?: string } */
export function collectKeys() {
  const keys = new Map();
  for (const file of walk(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const { re, key, one } of PATTERNS) {
      for (const m of text.matchAll(re)) {
        const k = key(m);
        const entry = keys.get(k) ?? { files: new Set() };
        entry.files.add(relative(WEB, file));
        if (one) entry.one = one(m);
        keys.set(k, entry);
      }
    }
  }
  return keys;
}

function localeFiles() {
  if (!existsSync(LOCALES_DIR)) return [];
  return readdirSync(LOCALES_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ locale: f.slice(0, -5), path: join(LOCALES_DIR, f) }));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const keys = collectKeys();

  if (args.has("--keys")) {
    const out = {};
    for (const [k, v] of [...keys].sort(([a], [b]) => a.localeCompare(b))) {
      out[k] = { files: [...v.files].sort(), ...(v.one ? { one: v.one } : {}) };
    }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return;
  }

  let missingAny = false;
  console.log(`source keys: ${keys.size}`);
  for (const { locale, path } of localeFiles()) {
    const dict = JSON.parse(readFileSync(path, "utf8"));
    const missing = [...keys.keys()].filter((k) => !(k in dict) || dict[k] === "");
    const stale = Object.keys(dict).filter((k) => !keys.has(k));
    if (missing.length) missingAny = true;
    console.log(`${locale}: ${keys.size - missing.length}/${keys.size} translated, ${missing.length} missing, ${stale.length} stale`);

    if (args.has("--write")) {
      const next = {};
      for (const k of [...keys.keys()].sort((a, b) => a.localeCompare(b))) next[k] = dict[k] ?? "";
      writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
    }
  }
  if (args.has("--check") && missingAny) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
