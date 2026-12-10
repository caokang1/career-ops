"use client";

import { Languages } from "lucide-react";
import { cn } from "@/lib/cn";
import { useLocale, useT } from "@/components/i18n-provider";
import { LOCALES, localeLabel } from "@/lib/i18n";

// Sits next to the theme toggle. Each option is written in its own language,
// so a reader can find theirs whatever language the UI is in right now.
export function LocaleSwitch({ className }: { className?: string }) {
  const { locale, setLocale, pending } = useLocale();
  const t = useT();

  return (
    <label
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted hover:bg-surface-hover focus-within:ring-2 focus-within:ring-brand/60",
        className,
      )}
      title={t("Interface language")}
    >
      <Languages className="size-4 shrink-0" aria-hidden />
      <select
        aria-label={t("Interface language")}
        value={locale}
        disabled={pending}
        onChange={(e) => setLocale(e.target.value)}
        className="min-w-0 flex-1 cursor-pointer appearance-none bg-transparent text-xs text-muted outline-none disabled:cursor-wait"
      >
        {LOCALES.map((l) => (
          <option key={l} value={l} lang={l}>
            {localeLabel(l)}
          </option>
        ))}
      </select>
    </label>
  );
}
