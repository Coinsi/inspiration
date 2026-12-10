import { useI18n } from "@/lib/i18n";
import { navigateTabs } from "@/lib/tab-navigation";
import { cn } from "@/lib/utils";

export function Tabs({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: { key: string; label: string }[];
  value: string;
  onChange: (k: string) => void;
  label?: string;
}) {
  useI18n();
  return (
    <div onKeyDown={navigateTabs} role="tablist" aria-label={label} className="flex max-w-full gap-1 overflow-x-auto border-b border-border">
      {tabs.map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          aria-selected={value === t.key}
          tabIndex={value === t.key ? 0 : -1}
          onClick={() => onChange(t.key)}
          className={cn(
            "shrink-0 whitespace-nowrap px-3 py-2 text-sm border-b-2 -mb-px transition-colors focus-visible:-outline-offset-2",
            value === t.key
              ? "border-primary text-foreground font-medium"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
