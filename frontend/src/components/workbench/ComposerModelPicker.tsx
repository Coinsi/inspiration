import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { SearchField } from "@/components/ui/search-field";
import { verificationLabel } from "@/lib/model-config-scope";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, Settings2 } from "lucide-react";
import type { ProviderConfig } from "@/lib/api";
import { modelDisplayName, modelFamily as family, modelFamilyLabel, modelRate as price, modelSourceLabel } from "@/lib/model-presentation";
import { ModelBrandIcon } from "./ModelBrandIcon";
function badges(model: ProviderConfig) {
  const schema = (model.config.param_schema ||
    model.capabilities?.param_schema ||
    {}) as Record<string, { enum?: unknown[] }>;
  const tags: string[] = [];
  if (schema.resolution?.enum?.length)
    tags.push(schema.resolution.enum.join(" / "));
  if (schema.size?.enum?.length)
    tags.push(schema.size.enum.slice(0, 3).join(" / "));
  if (schema.duration?.enum?.length)
    tags.push(uiText("workbench:inTheLongestValueSeconds", { value: Math.max(...schema.duration.enum.map(Number)) }));
  if (Number(model.capabilities?.max_reference_images) > 0)
    tags.push(uiText("workbench:supportReferenceDiagram"));
  return tags.slice(0, 3);
}
export function ComposerModelPicker({
  models,
  value,
  followsDefault,
  defaultModel,
  open,
  onOpenChange,
  onChange,
  manage,
  disabled,
  loading,
  error,
  retry,
}: {
  models: ProviderConfig[];
  value: string;
  followsDefault: boolean;
  defaultModel?: ProviderConfig;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (value: string) => void;
  manage?: () => void;
  disabled: boolean;
  loading: boolean;
  error?: string;
  retry: () => void;
}) {
  const { t: uiText } = useI18n();
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState("");
  const id = useId();
  const [position, setPosition] = useState<CSSProperties>({ position: "fixed" });
  const root = useRef<HTMLDivElement>(null),
    panel = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const selected = models.find((m) => m.provider_name === value);
  const brand = selected ? family(selected) : "";
  const selectedLabel = selected && modelDisplayName(selected);
  const triggerLabel =
    selectedLabel &&
    brand &&
    !["development", "project"].includes(brand) &&
    !selectedLabel.toLowerCase().includes(brand.toLowerCase())
      ? `${modelFamilyLabel(selected!)} · ${selectedLabel}`
      : selectedLabel;
  const query = search.trim().toLowerCase();
  const visibleLabel = loading ? uiText("workbench:readingModel") : selectedLabel || (value ? uiText("workbench:modelIsUnavailablePleaseSelectAgain") : uiText("workbench:chooseModel"));
  const visible = models.filter((m) =>
    `${m.provider_name} ${m.display_name || ""} ${m.channel_name || ""} ${m.config.model || ""} ${family(m)}`
      .toLowerCase()
      .includes(query),
  );
  const groups = [...new Set(visible.map(family))];
  const hasMultipleFamilies = new Set(models.map(family)).size > 1;
  const preferredGroup = group || brand;
  const active = groups.includes(preferredGroup) ? preferredGroup : groups[0];
  const showFamilies = hasMultipleFamilies && !query;
  const options = showFamilies ? visible.filter((model) => family(model) === active) : visible;
  const close = () => {
    onOpenChange(false);
    trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const viewport = window.visualViewport;
    const positionPanel = (event?: Event) => {
      if (event?.target instanceof Node && panel.current?.contains(event.target)) return;
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? window.innerWidth);
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const width = Math.min(hasMultipleFamilies ? 580 : 480, right - left - 24);
      const maxHeight = 440;
      const anchorTop = Math.min(rect.top, bottom);
      const anchorBottom = Math.max(rect.bottom, top);
      const above = anchorTop - top - 22;
      const below = bottom - anchorBottom - 22;
      const up = above >= maxHeight || above > below;
      let available = up ? above : below;
      let vertical: CSSProperties = up
        ? { bottom: window.innerHeight - anchorTop + 10 }
        : { top: anchorBottom + 10 };
      // When the keyboard leaves too little room beside the trigger, use the visible viewport.
      if (available < 240) {
        available = bottom - top - 24;
        vertical = { top: top + 12 };
      }
      setPosition({
        position: "fixed",
        width,
        maxHeight: Math.min(maxHeight, available),
        left: Math.max(left + 12, Math.min(rect.left, right - width - 12)),
        ...vertical,
      });
    };
    positionPanel();
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    viewport?.addEventListener("resize", positionPanel);
    viewport?.addEventListener("scroll", positionPanel);
    return () => {
      window.removeEventListener("resize", positionPanel);
      window.removeEventListener("scroll", positionPanel, true);
      viewport?.removeEventListener("resize", positionPanel);
      viewport?.removeEventListener("scroll", positionPanel);
    };
  }, [open, hasMultipleFamilies]);
  useEffect(() => {
    if (!open) {
      setSearch("");
      setGroup("");
      return;
    }
    const focusTarget = window.matchMedia("(pointer: coarse)").matches
      ? panel.current
      : panel.current?.querySelector("input");
    focusTarget?.focus({ preventScroll: true });
    const outside = (e: Event) => {
      if (
        !root.current?.contains(e.target as Node) &&
        !panel.current?.contains(e.target as Node)
      )
        onOpenChange(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, onOpenChange]);
  return (
    <div className="composer-model-picker" ref={root}>
      <button
        ref={trigger}
        className="composer-control composer-model-trigger"
        type="button"
        aria-label={uiText("workbench:selectTheCreationModelValue", { value: loading ? visibleLabel : triggerLabel || visibleLabel })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={triggerLabel || uiText("workbench:chooseModel")}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
      >
        <span>{visibleLabel}</span>
        <ChevronDown size={14} className={open ? "is-open" : ""} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={id}
            tabIndex={-1}
            className="studio-popup composer-model-menu"
            data-state="open"
            style={position}
            role="dialog"
            aria-label={uiText("workbench:chooseTheCreationModel")}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                close();
                return;
              }
              if (e.key === "Tab") {
                const fields = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
                  "input:not(:disabled), button:not(:disabled)",
                )).filter(field => field.getClientRects().length > 0);
                const edge = e.shiftKey ? fields[0] : fields[fields.length - 1];
                if (e.target === edge || (e.shiftKey && e.target === e.currentTarget)) {
                  // Resume Tab order beside the trigger when leaving the body portal.
                  if (e.shiftKey) e.preventDefault();
                  close();
                }
                return;
              }
              const isGroup = (e.target as HTMLElement).hasAttribute(
                "data-model-group",
              );
              if (e.key === "ArrowRight" && isGroup) {
                e.preventDefault();
                panel.current
                  ?.querySelector<HTMLButtonElement>(
                    '[role="option"]:not(:disabled)',
                  )
                  ?.focus();
                return;
              }
              if (
                e.key === "ArrowLeft" && showFamilies &&
                (e.target as HTMLElement).getAttribute("role") === "option"
              ) {
                e.preventDefault();
                panel.current
                  ?.querySelector<HTMLButtonElement>(
                    '[data-model-group][aria-pressed="true"]',
                  )
                  ?.focus();
                return;
              }
              if (
                !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) ||
                ((e.target as HTMLElement).tagName === "INPUT" &&
                  ["Home", "End"].includes(e.key))
              )
                return;
              const list = Array.from(
                panel.current!.querySelectorAll<HTMLButtonElement>(
                  isGroup
                    ? "[data-model-group]"
                    : '[role="option"]:not(:disabled)',
                ),
              );
              if (!list.length) return;
              e.preventDefault();
              const index = list.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              const next =
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? list.length - 1
                    : index < 0
                      ? e.key === "ArrowUp"
                        ? list.length - 1
                        : 0
                      : (index + (e.key === "ArrowUp" ? -1 : 1) + list.length) %
                        list.length;
              list[next]?.focus();
            }}
          >
            <SearchField
              className="composer-model-search"
              label={uiText("workbench:searchModels")}
              placeholder={uiText("workbench:searchModelsSeriesOrServices")}
              value={search}
              onValueChange={(value) => setSearch(value)}
            />
            {error ? (
              <p className="composer-model-empty" role="alert">
                {error}
                <button type="button" onClick={retry}>{uiText("workbench:refresh")}</button>
              </p>
            ) : loading ? (
              <p className="composer-model-empty" role="status">{uiText("workbench:readingTheModel")}</p>
            ) : !visible.length ? (
              <p className="composer-model-empty">
                {search
                  ? uiText("workbench:noMatchingModelFoundTryAnotherName")
                  : uiText("workbench:thisTypeOfModelServiceIsNotConnectedYet")}
              </p>
            ) : (
              <div className="composer-model-columns">
                {showFamilies && (
                  <nav className="composer-model-families" aria-label={uiText("workbench:modelSeries")}>
                    {groups.map((name) => {
                      const items = visible.filter((m) => family(m) === name);
                      return (
                        <button
                          key={name}
                          type="button"
                          data-model-group
                          aria-pressed={name === active}
                          onClick={() => setGroup(name)}
                          onFocus={() => setGroup(name)}
                        >
                          <span className="composer-family-icon">
                            <ModelBrandIcon brand={name} size={22} />
                          </span>
                          <span>
                            <strong>{modelFamilyLabel(items[0])}</strong>
                            <small>{uiText("workbench:lengthModels", { length: items.length })}{name === "development"
                                ? uiText("workbench:localVerification")
                                : items.some((m) => m.config.scope === "personal")
                                  ? uiText("workbench:myServiceProjectService")
                                  : uiText("workbench:projectServices")}
                            </small>
                          </span>
                          <ChevronRight size={16} />
                        </button>
                      );
                    })}
                  </nav>
                )}
                <div
                  className="composer-model-list"
                  role="listbox"
                  aria-label={query ? uiText("workbench:modelSearchResults") : uiText("workbench:activeModel", { active })}
                >
                  {options.map((model) => (
                      <button
                        key={model.provider_name}
                        type="button"
                        role="option"
                        aria-selected={model.provider_name === value}
                        disabled={!model.enabled}
                        onClick={() => {
                          onChange(model.provider_name);
                          close();
                        }}
                      >
                        <span className="composer-model-icon">
                          <ModelBrandIcon brand={family(model)} size={22} />
                        </span>
                        <span className="composer-model-copy">
                          <strong>
                            {modelDisplayName(model)}
                          </strong>
                          <small>
                            {!model.enabled
                              ? uiText("workbench:theConnectionIsUnavailable")
                              : model.provider_name === "mock"
                                ? uiText("workbench:verifyTheProcessOnlyNoCloudModelInvocation")
                                : String(
                                    model.config.description ||
                                      (model.kind === "llm"
                                        ? uiText("workbench:writingAndStoryDevelopment")
                                        : model.config.modality === "video"
                                          ? uiText("workbench:videoGenerationAndShotCreation")
                                          : uiText("workbench:imageGenerationAndVisualCreation")),
                                  )}
                          </small>
                          <span className="composer-model-origin">
                            {modelSourceLabel(model) || uiText("workbench:projectServices")}
                            {model.config.is_default ? (model.config.scope === "platform" ? uiText("workbench:platformDefault") : uiText("workbench:projectDefault")) : ""}
                            {model.config.scope === "personal"
                              ? ` · ${verificationLabel(model.config.verification as { status: string })}`
                              : ""}
                          </span>
                          {!!badges(model).length && (
                            <span className="composer-model-badges">
                              {badges(model).map((tag) => (
                                <span key={tag}>{tag}</span>
                              ))}
                            </span>
                          )}
                        </span>
                        {price(model) && (
                          <span
                            className="composer-model-price"
                            title={uiText("workbench:internalPointsForProjectConfigurationActualCostsBasedOn")}
                          >
                            {price(model)}
                          </span>
                        )}
                        <span className="composer-model-check">
                          {model.provider_name === value && <Check size={18} />}
                        </span>
                      </button>
                    ))}
                </div>
              </div>
            )}
            <footer>
              {defaultModel && !loading && !error && (
                <button className="composer-follow-default" type="button" aria-pressed={followsDefault}
                  title={uiText("workbench:useDefaultModelValue", { value: modelDisplayName(defaultModel) })}
                  onClick={() => { onChange(""); close(); }}>
                  <ModelBrandIcon brand={family(defaultModel)} size={16} />{uiText("workbench:useDefaultModel")}{followsDefault && <Check size={14} aria-hidden="true" />}
                </button>
              )}
              {manage ? (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    manage();
                  }}
                >
                  <Settings2 size={15} />{uiText("workbench:connectOrManageModelServices")}<ChevronRight size={14} />
                </button>
              ) : (
                <small>{uiText("workbench:ifYouNeedMoreModelsPleaseContactTheProjectAdministrator")}</small>
              )}
            </footer>
          </div>,
          document.body,
        )}
    </div>
  );
}
