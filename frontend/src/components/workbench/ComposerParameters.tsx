import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, offset, shift, size } from "@floating-ui/dom";
import { ChevronDown, Clock3, SlidersHorizontal } from "lucide-react";
import { parameterValueLabel } from "./mediaParameters";

const labels: Record<string, string> = {
  get size() { return uiText("workbench:screenSize"); },
  get aspect_ratio() { return uiText("wb.info.ratio"); },
  get resolution() { return uiText("workbench:clarity"); },
  get duration() { return uiText("sb.duration"); },
  get quality() { return uiText("workbench:quality"); },
  get voice() { return uiText("models:voice"); },
  get instrumental() { return uiText("models:vocalOptions"); },
};
export function ComposerParameters({
  controls,
  schema,
  ratioFromImage,
  disabled,
  onChange,
}: {
  controls: Record<string, string | number>;
  schema: Record<string, { enum?: (string | number)[] }>;
  ratioFromImage: boolean;
  disabled: boolean;
  onChange: (key: string, value: string | number) => void;
}) {
  const { t: uiText } = useI18n();
  const [open, setOpen] = useState<"picture" | "duration" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const anchor = root.current?.querySelector<HTMLButtonElement>(`[data-parameter="${open}"]`);
    const panel = menu.current;
    if (!open || !anchor || !panel) return;
    let active = true;
    const stop = autoUpdate(anchor, panel, () => {
      void computePosition(anchor, panel, {
        strategy: "fixed", placement: "top-start",
        middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 }),
          size({ padding: 12, apply: ({ availableHeight }) => {
            panel.style.maxHeight = `${Math.min(320, Math.max(0, availableHeight))}px`;
          } }),
        ],
      }).then(({ x, y }) => {
        if (!active) return;
        Object.assign(panel.style, { left: `${x}px`, top: `${y}px`, visibility: "visible" });
        if (document.activeElement === anchor) {
          (panel.querySelector<HTMLElement>('[aria-pressed="true"]') ?? panel).focus({ preventScroll: true });
        }
      });
    });
    const close = (e: Event) => {
      if (!root.current?.contains(e.target as Node) && !panel.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => {
      active = false;
      stop();
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
    };
  }, [open]);
  const picture = Object.keys(controls).filter((key) => key !== "duration");
  const parameterGroup = picture.some(k => k === "voice" || k === "instrumental") ? uiText("workbench:audioParameters") : uiText("workbench:imageParameters");
  const pictureLabels = picture.map((key) => parameterValueLabel(key, controls[key]));
  if (ratioFromImage) pictureLabels.push(uiText("workbench:adoptTheImageAspectRatio"));
  const selected = open === "duration" ? ["duration"] : picture;
  return (
    <div
      className="composer-parameters"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          e.preventDefault();
          root.current
            ?.querySelector<HTMLButtonElement>(`[data-parameter="${open}"]`)
            ?.focus();
          setOpen(null);
        }
      }}
    >
      {(picture.length > 0 || ratioFromImage) && (
        <button
          type="button"
          data-parameter="picture"
          className="composer-control"
          aria-label={`${parameterGroup} · ${pictureLabels.join(" · ")}`}
          aria-haspopup="dialog"
          aria-controls={open === "picture" ? id : undefined}
          aria-expanded={open === "picture"}
          disabled={disabled}
          onClick={() => setOpen(open === "picture" ? null : "picture")}
        >
          <SlidersHorizontal size={16} />
          <span>{pictureLabels.join(" · ")}</span>
          <ChevronDown size={13} />
        </button>
      )}
      {controls.duration !== undefined && (
        <button
          type="button"
          data-parameter="duration"
          className="composer-control"
          aria-label={uiText("workbench:videoDurationDurationSeconds", { duration: controls.duration })}
          aria-haspopup="dialog"
          aria-controls={open === "duration" ? id : undefined}
          aria-expanded={open === "duration"}
          disabled={disabled}
          onClick={() => setOpen(open === "duration" ? null : "duration")}
        >
          <Clock3 size={16} />
          <span>{uiText("workbench:durationSeconds", { duration: controls.duration })}</span>
          <ChevronDown size={13} />
        </button>
      )}
      {open && createPortal(
        <div
          className="studio-popup composer-parameter-menu"
          data-state="open"
          id={id}
          ref={menu}
          tabIndex={-1}
          role="dialog"
          aria-label={open === "picture" ? parameterGroup : uiText("workbench:videoDuration")}
          onKeyDown={event => {
            if (event.key !== "Tab") return;
            const buttons = Array.from(event.currentTarget.querySelectorAll("button:not(:disabled)"));
            const edge = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
            if (edge && document.activeElement !== edge) return;
            if (event.shiftKey) event.preventDefault();
            root.current?.querySelector<HTMLButtonElement>(`[data-parameter="${open}"]`)?.focus();
            setOpen(null);
          }}
        >
          {open === "picture" && ratioFromImage && (
            <small>{uiText("workbench:aspectRatioFollowsTheImage")}</small>
          )}
          {selected
            .filter((key) => schema[key]?.enum?.length)
            .map((key) => (
              <fieldset key={key}>
                <legend>{labels[key] || key}</legend>
                <div>
                  {schema[key].enum!.map((value) => (
                    <button
                      type="button"
                      key={String(value)}
                      disabled={disabled}
                      aria-pressed={controls[key] === value}
                      onClick={() => onChange(key, value)}
                    >
                      {parameterValueLabel(key, value)}
                      {key === "duration" ? uiText("workbench:s") : ""}
                    </button>
                  ))}
                </div>
              </fieldset>
            ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
