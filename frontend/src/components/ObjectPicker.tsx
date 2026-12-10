import { useI18n } from "@/lib/i18n";

import { SearchField } from "@/components/ui/search-field";
import { useState, type ReactNode } from "react";
import { Plus, Check } from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";

export function ObjectPicker({
  items,
  selected,
  onSelect,
  disabled,
  loading,
  error,
  onRetry,
  renderPreview,
  title: suppliedTitle,
  closeOnSelect = false,
}: {
  items: { value: string; label: string; description: string; keywords?: string }[];
  selected: string[];
  onSelect: (id: string) => void;
  disabled?: boolean;
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  renderPreview?: (id: string) => ReactNode;
  title?: string;
  closeOnSelect?: boolean;
}) {
  const { t: uiText } = useI18n();
  const title = suppliedTitle ?? uiText("interface:chooseTheCreationObject");
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const matches = items.filter((i) =>
    [i.label, i.description, i.keywords].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Button
        variant="outline"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Plus size={14} />
        {title}
        {selected.length ? uiText("interface:selectedLength", { length: selected.length }) : ""}
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        width={760}
      >
        <SearchField
          autoFocus
          data-autofocus
          label={uiText("interface:searchForCreativeSubjects")}
          placeholder={uiText("interface:searchByNameSceneOrChapter")}
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setLimit(40);
          }}
          className="mb-4"
        />
        <div className="max-h-[50vh] overflow-auto space-y-2">
          {loading ? (
            <p>{uiText("interface:readingTheObject")}</p>
          ) : error ? (
            <p role="alert">{uiText("interface:objectReadingFailed")}<Button variant="ghost" onClick={onRetry}>{uiText("common:retry")}</Button>
            </p>
          ) : (
            matches.slice(0, limit).map((i) => (
              <button
                key={i.value}
                disabled={disabled || selected.includes(i.value)}
                aria-label={uiText("interface:selectObjectDescriptionLabel", { description: i.description, label: i.label })}
                onClick={() => {
                  onSelect(i.value);
                  if (closeOnSelect) setOpen(false);
                }}
                className="w-full text-left flex items-center justify-between gap-3 p-4 border rounded-lg hover:bg-elevated disabled:opacity-60"
              >
                {renderPreview && (
                  <span className="w-16 h-12 shrink-0 rounded-lg overflow-hidden bg-elevated">
                    {renderPreview(i.value)}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <strong className="block text-sm font-medium truncate">
                    {i.label}
                  </strong>
                  <small className="block text-xs text-muted-foreground mt-1">
                    {i.description}
                  </small>
                </span>
                {selected.includes(i.value) ? (
                  <Check size={16} />
                ) : (
                  <Plus size={16} />
                )}
              </button>
            ))
          )}
          {!loading && !error && !matches.length && (
            <p className="text-center py-10 text-muted-foreground">{uiText("interface:noMatchingCreativeItemsFound")}</p>
          )}
          {matches.length > limit && (
            <Button variant="ghost" onClick={() => setLimit(limit + 40)}>{uiText("interface:loadMoreLimitLength", { limit, length: matches.length })}</Button>
          )}
        </div>
        <div className="flex justify-between items-center mt-4">
          <span className="text-xs text-muted-foreground">{uiText("interface:lengthItemsSelected", { length: selected.length })}</span>
          <Button onClick={() => setOpen(false)}>{uiText("interface:completeTheSelection")}</Button>
        </div>
      </Modal>
    </>
  );
}
