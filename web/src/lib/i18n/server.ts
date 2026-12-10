import { cookies, headers } from "next/headers";
import { LOCALE_COOKIE, LOCALE_ENV, makeT, resolveLocale, type Locale, type T } from "@/lib/i18n";

// Resolved per request on the server, so the first paint is already in the
// visitor's language (no flash of English before hydration).
export async function getLocale(): Promise<Locale> {
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  return resolveLocale({
    cookie: cookieStore.get(LOCALE_COOKIE)?.value,
    env: process.env[LOCALE_ENV],
    acceptLanguage: headerList.get("accept-language"),
  });
}

export async function getT(): Promise<T> {
  return makeT(await getLocale());
}
