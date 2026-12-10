// Tests for the UI localisation core (src/lib/i18n/core.mjs).
//
// Run:  node --test tests/lib/i18n-core.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LOCALE,
  LOCALES,
  createTranslator,
  interpolate,
  intlLocale,
  isLocale,
  localeLabel,
  makeT,
  matchAcceptLanguage,
  matchLocale,
  normalizeLocale,
  resolveLocale,
  translate,
} from "../../src/lib/i18n/core.mjs";

test("English is the source: t() returns the key untouched", () => {
  const t = makeT("en");
  assert.equal(t("Today"), "Today");
  assert.equal(t("Never translated anywhere"), "Never translated anywhere");
});

test("unknown locales fall back to English", () => {
  const t = makeT("fr");
  assert.equal(t("Today"), "Today");
  assert.equal(t("A string added upstream later"), "A string added upstream later");
});

test("placeholders interpolate; unknown ones stay visible instead of vanishing", () => {
  assert.equal(interpolate("{a} of {b}", { a: 1, b: 2 }), "1 of 2");
  assert.equal(interpolate("{a} and {missing}", { a: "x" }), "x and {missing}");
  assert.equal(interpolate("no vars"), "no vars");
});

test("t.n picks singular/plural in English and falls back to English for unknown locales", () => {
  const en = makeT("en");
  assert.equal(en.n(1, "{n} match", "{n} matches"), "1 match");
  assert.equal(en.n(3, "{n} match", "{n} matches"), "3 matches");
  const other = makeT("de");
  assert.equal(other.n(1, "{n} widget", "{n} widgets"), "1 widget");
  assert.equal(other.n(2, "{n} widget", "{n} widgets"), "2 widgets");
});

test("t.ctx falls back to key in English and untranslated contexts", () => {
  const en = makeT("en");
  assert.equal(en.ctx("star", "Action"), "Action");
  assert.equal(en.ctx("no-such-context", "Action"), "Action");
});

test("locale normalisation accepts BCP-47 tags and rejects unsupported locales", () => {
  assert.equal(normalizeLocale("en"), "en");
  assert.equal(normalizeLocale("EN_us"), "en");
  assert.equal(normalizeLocale("de"), "en");
  assert.equal(normalizeLocale(undefined, "en"), "en");
  assert.equal(normalizeLocale("<script>", "en"), "en");
  assert.equal(isLocale("en"), true);
  assert.equal(isLocale("fr"), false);
});

test("translate() and intlLocale() agree with makeT", () => {
  assert.equal(translate("en", "Save"), makeT("en")("Save"));
  assert.equal(intlLocale("en"), "en-US");
});

test("every shipped locale has a label, a valid Intl tag, and English is the default", () => {
  assert.ok(LOCALES.includes(DEFAULT_LOCALE));
  assert.equal(DEFAULT_LOCALE, "en");
  for (const locale of LOCALES) {
    assert.ok(localeLabel(locale).length > 0, `${locale} has a label`);
    assert.doesNotThrow(() => new Intl.DateTimeFormat(intlLocale(locale)), `${locale} has a valid Intl tag`);
  }
  assert.equal(intlLocale("not-shipped"), "en-US");
});

test("matchLocale: exact tag, case and separators, then same language", () => {
  const list = ["en", "zh-CN", "zh-TW", "ja"];
  assert.equal(matchLocale("zh-CN", list), "zh-CN");
  assert.equal(matchLocale("zh_cn", list), "zh-CN");
  assert.equal(matchLocale("ZH-tw", list), "zh-TW");
  assert.equal(matchLocale("en-GB", list), "en");
  assert.equal(matchLocale("ja-JP", list), "ja");
  assert.equal(matchLocale("fr", list), null);
  assert.equal(matchLocale("", list), null);
  assert.equal(matchLocale(42, list), null);
  assert.equal(matchLocale("zh-CN; DROP", list), null);
});

test("matchLocale: Chinese picks the script, not just the language", () => {
  const list = ["en", "zh-CN", "zh-TW"];
  assert.equal(matchLocale("zh", list), "zh-CN");
  assert.equal(matchLocale("zh-SG", list), "zh-CN");
  assert.equal(matchLocale("zh-Hans", list), "zh-CN");
  assert.equal(matchLocale("zh-Hant", list), "zh-TW");
  assert.equal(matchLocale("zh-HK", list), "zh-TW");
  assert.equal(matchLocale("zh-Hant-HK", list), "zh-TW");
  assert.equal(matchLocale("zh-HK", ["en", "zh-CN"]), "zh-CN");
});

test("matchAcceptLanguage honours q-weights and order, and returns null on no match", () => {
  const list = ["en", "zh-CN", "ja"];
  assert.equal(matchAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8", list), "zh-CN");
  assert.equal(matchAcceptLanguage("fr-FR,fr;q=0.9,ja;q=0.5,en;q=0.4", list), "ja");
  assert.equal(matchAcceptLanguage("en;q=0.2, ja;q=0.8", list), "ja");
  assert.equal(matchAcceptLanguage("ja;q=0, en", list), "en");
  assert.equal(matchAcceptLanguage("fr, de;q=0.5, *", list), null);
  assert.equal(matchAcceptLanguage("", list), null);
  assert.equal(matchAcceptLanguage(undefined, list), null);
});

test("resolveLocale: cookie, then env, then Accept-Language, then English", () => {
  assert.equal(resolveLocale({}), "en");
  assert.equal(resolveLocale(), "en");
  assert.equal(resolveLocale({ cookie: "en", env: "xx", acceptLanguage: "xx" }), "en");
  // Unsupported or hostile values fall through instead of being trusted.
  assert.equal(resolveLocale({ cookie: "<script>", env: "../../etc", acceptLanguage: "fr" }), "en");
  for (const locale of LOCALES) {
    assert.equal(resolveLocale({ cookie: locale }), locale);
    assert.equal(resolveLocale({ env: locale }), locale);
    assert.equal(resolveLocale({ acceptLanguage: `${locale};q=0.9` }), locale);
  }
  assert.equal(normalizeLocale("xx"), "en");
});

test("createTranslator: dictionary hits, fallbacks, context and placeholders", () => {
  const t = createTranslator("zh-CN", {
    Today: "今天",
    "Scanned {n} portals": "已扫描 {n} 个来源",
    "star|Action": "操作",
  });
  assert.equal(t("Today"), "今天");
  assert.equal(t("Scanned {n} portals", { n: 3 }), "已扫描 3 个来源");
  assert.equal(t("Not translated yet"), "Not translated yet");
  assert.equal(t.ctx("star", "Action"), "操作");
  assert.equal(t.ctx("other", "Today"), "今天");
  assert.equal(t.locale, "zh-CN");
});

test("t.n: a string entry serves every count; an object entry follows CLDR plural rules", () => {
  const zh = createTranslator("zh-CN", { "{n} roles": "{n} 个岗位" });
  assert.equal(zh.n(1, "{n} role", "{n} roles"), "1 个岗位");
  assert.equal(zh.n(5, "{n} role", "{n} roles"), "5 个岗位");
  assert.equal(zh.n(2, "{n} match", "{n} matches"), "2 matches");

  const ru = createTranslator("ru", {
    "{n} roles": { one: "{n} вакансия", few: "{n} вакансии", many: "{n} вакансий", other: "{n} вакансии" },
  });
  assert.equal(ru.n(1, "{n} role", "{n} roles"), "1 вакансия");
  assert.equal(ru.n(3, "{n} role", "{n} roles"), "3 вакансии");
  assert.equal(ru.n(5, "{n} role", "{n} roles"), "5 вакансий");
  assert.equal(ru.n(21, "{n} role", "{n} roles"), "21 вакансия");

  const partial = createTranslator("ru", { "{n} roles": { other: "{n} вакансии" } });
  assert.equal(partial.n(5, "{n} role", "{n} roles"), "5 вакансии");
});
