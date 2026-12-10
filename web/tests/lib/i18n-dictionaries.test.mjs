// Integrity checks for every shipped UI dictionary (src/lib/i18n/locales/).
//
// A translation may reorder a sentence but must keep every `{placeholder}` and
// every `<tag>…</tag>` of its English key: a dropped placeholder hides a number,
// a dropped tag hides a link. Missing translations are not failures (they fall
// back to English); they are reported so a translator knows what is left.
//
// Run:  node --test tests/lib/i18n-dictionaries.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LOCALE, LOCALES, getDictionary } from "../../src/lib/i18n/core.mjs";

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const tags = (text) => [...text.matchAll(/<\/?(\w+)>/g)].map((m) => m[0]).sort();
// "context|English" keys (t.ctx) carry the English text after the first bar.
const englishOf = (key) => {
  const bar = key.indexOf("|");
  return bar > 0 && /^[\w-]+$/.test(key.slice(0, bar)) ? key.slice(bar + 1) : key;
};

for (const locale of LOCALES.filter((l) => l !== DEFAULT_LOCALE)) {
  test(`${locale}: a dictionary is registered`, () => {
    const dict = getDictionary(locale);
    assert.ok(dict && typeof dict === "object", `no dictionary registered for ${locale}`);
  });

  test(`${locale}: every translation keeps the key's placeholders and tags`, () => {
    const dict = getDictionary(locale) ?? {};
    const problems = [];
    for (const [key, value] of Object.entries(dict)) {
      if (value === "") continue; // added by the extractor, not translated yet: falls back to English
      const english = englishOf(key);
      const forms = typeof value === "string" ? [value] : Object.values(value ?? {});
      if (forms.length === 0 || forms.some((f) => typeof f !== "string" || !f.trim())) {
        problems.push(`${JSON.stringify(key)}: empty or non-string translation`);
        continue;
      }
      for (const form of forms) {
        // A plural form may drop {n} ("one" in some languages reads "a role"),
        // but must not invent a placeholder the code never passes.
        const want = placeholders(english);
        const got = placeholders(form);
        const ok = typeof value === "string" ? got.join() === want.join() : got.every((p) => want.includes(p));
        if (!ok) problems.push(`${JSON.stringify(key)}: placeholders ${want.join(",")} → ${got.join(",")}`);
        if (tags(form).join() !== tags(english).join()) {
          problems.push(`${JSON.stringify(key)}: tags ${tags(english).join(" ")} → ${tags(form).join(" ")}`);
        }
      }
    }
    assert.deepEqual(problems, []);
  });
}

test("untranslated (\"\") entries fall back to English, never render empty", async () => {
  const { makeT } = await import("../../src/lib/i18n/core.mjs");
  for (const locale of LOCALES.filter((l) => l !== DEFAULT_LOCALE)) {
    const dict = getDictionary(locale) ?? {};
    const blank = Object.keys(dict).find((k) => dict[k] === "" && !k.includes("|"));
    if (blank) assert.equal(makeT(locale)(blank), blank);
  }
});
