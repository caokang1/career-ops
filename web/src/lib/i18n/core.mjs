// UI localisation core: pure and node-free, so server components, client
// components and `node --test` all load the same rules.
//
// The English source string IS the key (gettext style). A missing translation
// falls back to the English text instead of rendering a raw key, so a string
// added upstream shows up in English until someone translates it, never broken.
// Only UI chrome goes through here: user data (CV, reports, company names) and
// the canonical tracker statuses written to data/applications.md stay as-is.
//
// Adding a language: create ./locales/<tag>.json (`node scripts/i18n-extract.mjs
// --write` fills it with every key), add one row to LOCALE_INFO and one entry
// to DICTIONARIES below. Nothing else changes.

import zhCN from "./locales/zh-CN.json" with { type: "json" };
import zhTW from "./locales/zh-TW.json" with { type: "json" };

/**
 * Every shipped UI locale. `label` is the language's own name (what the switch
 * shows, so a reader finds their language whatever the current UI language),
 * `intl` the BCP-47 tag handed to Intl for dates, numbers and plural rules.
 * @type {Record<string, { label: string, intl: string }>}
 */
export const LOCALE_INFO = {
  en: { label: "English", intl: "en-US" },
  "zh-CN": { label: "简体中文", intl: "zh-CN" },
  "zh-TW": { label: "繁體中文", intl: "zh-TW" },
};

export const LOCALES = /** @type {readonly string[]} */ (Object.freeze(Object.keys(LOCALE_INFO)));
export const DEFAULT_LOCALE = "en";
export const LOCALE_COOKIE = "career-ops-locale";
/** Opt-in default for a checkout, read from web/.env.local. */
export const LOCALE_ENV = "CAREER_OPS_LOCALE";

/**
 * A dictionary maps an English source string to its translation. A plural
 * entry is keyed by the English plural form and may be an object holding the
 * locale's CLDR categories ({ one, few, many, other }), picked with
 * Intl.PluralRules; a plain string serves every count.
 * @typedef {Record<string, string | Record<string, string>>} Dictionary
 * @type {Record<string, Dictionary>}
 */
const DICTIONARIES = {
  "zh-CN": zhCN,
  "zh-TW": zhTW,
};

/** Read-only view of the shipped dictionaries, for tests and tooling. */
export function getDictionary(locale) {
  return DICTIONARIES[locale];
}

/** @param {unknown} value @returns {boolean} */
export function isLocale(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LOCALE_INFO, value);
}

// Chinese is split by script, not by region: Hong Kong, Macau and Taiwan read
// Traditional, the rest Simplified. Applied only when both are shipped.
const HANT_HINTS = /^(hant|tw|hk|mo)$/;

/**
 * Cookie, env or Accept-Language value → a supported locale, else `fallback`.
 * Tags are matched case-insensitively ("zh_cn", "ZH-CN" → "zh-CN"); an exact
 * tag wins, then the same language with another region ("en-GB" → "en").
 */
export function normalizeLocale(value, fallback = DEFAULT_LOCALE) {
  return matchLocale(value, LOCALES) ?? fallback;
}

/** normalizeLocale against an explicit list; null when nothing matches. */
export function matchLocale(value, locales) {
  if (typeof value !== "string") return null;
  const parts = value.trim().replace(/_/g, "-").split("-").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !/^[A-Za-z0-9]{1,8}$/.test(p))) return null;
  const wanted = parts.map((p) => p.toLowerCase());
  const base = wanted[0];

  const exact = locales.find((l) => l.toLowerCase() === wanted.join("-"));
  if (exact) return exact;

  const sameLanguage = locales.filter((l) => l.split("-")[0].toLowerCase() === base);
  if (sameLanguage.length === 0) return null;
  if (base === "zh" && sameLanguage.length > 1) {
    const wantsHant = wanted.slice(1).some((p) => HANT_HINTS.test(p));
    const pick = sameLanguage.find((l) => /-(hant|tw|hk)$/i.test(l) === wantsHant);
    if (pick) return pick;
  }
  return sameLanguage[0];
}

/**
 * Best supported locale for an Accept-Language header, or null when none of
 * the listed languages is shipped (so the caller can fall through to its
 * default instead of mistaking "no match" for English).
 */
export function matchAcceptLanguage(header, locales = LOCALES) {
  if (typeof header !== "string" || !header.trim()) return null;
  const ranked = header
    .split(",")
    .map((entry, index) => {
      const [tag, ...params] = entry.trim().split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      const weight = q ? Number(q.slice(2)) : 1;
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((e) => e.tag && e.tag !== "*" && e.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const { tag } of ranked) {
    const locale = matchLocale(tag, locales);
    if (locale) return locale;
  }
  return null;
}

/**
 * The UI locale for one request: the visitor's explicit choice (cookie) first,
 * then the checkout's CAREER_OPS_LOCALE, then the browser's languages, then
 * English. Every input is untrusted text; only a shipped locale comes out.
 */
export function resolveLocale({ cookie, env, acceptLanguage } = {}) {
  return (
    matchLocale(cookie, LOCALES) ??
    matchLocale(env, LOCALES) ??
    matchAcceptLanguage(acceptLanguage) ??
    DEFAULT_LOCALE
  );
}

/** Replace `{name}` placeholders; unknown placeholders are left visible. */
export function interpolate(text, vars) {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

// "" marks a key the extractor added but nobody translated yet: treat it as
// missing so the English source shows instead of an empty label.
function lookup(dict, key) {
  if (!dict || !Object.prototype.hasOwnProperty.call(dict, key)) return undefined;
  const entry = dict[key];
  return entry === "" ? undefined : entry;
}

/** Translate one English source string for `locale`. */
export function translate(locale, key, vars) {
  const entry = lookup(DICTIONARIES[locale], key);
  return interpolate(typeof entry === "string" ? entry : key, vars);
}

/** BCP-47 tag for Intl date/number formatting and plural rules. */
export function intlLocale(locale) {
  return (isLocale(locale) ? LOCALE_INFO[locale] : LOCALE_INFO[DEFAULT_LOCALE]).intl;
}

/** The language's own name, for the locale switch. */
export function localeLabel(locale) {
  return isLocale(locale) ? LOCALE_INFO[locale].label : locale;
}

const pluralRulesCache = new Map();
function pluralCategory(locale, count) {
  // A shipped locale uses its Intl tag; any other tag (a translator testing a
  // dictionary before it ships) is handed to Intl as written.
  const tag = isLocale(locale) ? intlLocale(locale) : String(locale);
  let rules = pluralRulesCache.get(tag);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(tag);
    } catch {
      rules = new Intl.PluralRules(intlLocale(DEFAULT_LOCALE));
    }
    pluralRulesCache.set(tag, rules);
  }
  return rules.select(count);
}

/**
 * Build the `t` function handed to components.
 *   t("Today")
 *   t("Scanned {n} portals", { n })
 *   t.n(count, "{n} role", "{n} roles")   // plural form chosen per locale
 */
export function makeT(locale) {
  return createTranslator(locale, DICTIONARIES[locale]);
}

/** makeT over an explicit dictionary (tests, tooling). */
export function createTranslator(locale, dict) {
  const plain = (key, vars) => {
    const entry = lookup(dict, key);
    return interpolate(typeof entry === "string" ? entry : key, vars);
  };
  const t = (key, vars) => plain(key, vars);
  t.n = (count, one, other, vars) => {
    const all = { n: count, ...(vars || {}) };
    const english = count === 1 ? one : other;
    if (!dict) return interpolate(english, all);
    const entry = lookup(dict, other) ?? lookup(dict, one);
    if (entry === undefined) return interpolate(english, all);
    if (typeof entry === "string") return interpolate(entry, all);
    const text = entry[pluralCategory(locale, count)] ?? entry.other ?? english;
    return interpolate(text, all);
  };
  // Same English word, different meaning (gettext msgctxt): the dictionary key
  // is "context|English"; English and untranslated contexts fall back to key.
  t.ctx = (context, key, vars) => {
    const scoped = lookup(dict, `${context}|${key}`);
    if (typeof scoped === "string") return interpolate(scoped, vars);
    return plain(key, vars);
  };
  t.locale = locale;
  return t;
}
