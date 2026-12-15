import * as ToggleGroup from "@radix-ui/react-toggle-group";
import * as Slider from "@radix-ui/react-slider";
import "./ui/duration-slider.css";
import { Check } from "lucide-react";
import { useId, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { durationWindow, type parseModelOptions } from "@/lib/model-parameters";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import audioValues from "./workbench/audioParameterValues.json";
import { parameterValueLabel } from "./workbench/mediaParameters";

export const paramNames: Record<string, string> = {
  get size() { return uiText("models:screenSize"); },
  get quality() { return uiText("models:imageQuality"); },
  get duration() { return uiText("models:durationSeconds"); },
  get aspect_ratio() { return uiText("wb.info.ratio"); },
  get resolution() { return uiText("models:clarity"); },
  get voice() { return uiText("models:voiceId"); },
  get instrumental() { return uiText("models:vocalOptions"); },
};

function parameterHint(key: string, inherited: (string | number)[] | undefined, maxSeconds: number) {
  if (!inherited?.length) {
    if (key === "duration") return uiText("models:label4812");
    if (key === "size") return uiText("models:forExample1280X720720X1280");
    return uiText("models:multipleOptionsSeparatedByCommas");
  }
  if (key === "duration") {
    const durations = inherited.map(Number).filter(n => n <= maxSeconds).sort((a, b) => a - b);
    if (!durations.length) return uiText("models:noOptionsAvailableWithinTheCurrentDurationLimit");
    const last = durations[durations.length - 1];
    if (durations.length > 1 && last - durations[0] === durations.length - 1)
      return uiText("models:followThroughForValueLastSeconds", { value: durations[0], last });
    return uiText("models:followThroughForValueSeconds", { value: durations.join(", ") });
  }
  return uiText("models:followingValue", { value: inherited.join(", ") });
}

type ParameterProps = {
  name: string;
  value: string;
  parsed: ReturnType<typeof parseModelOptions>;
  options?: (number | string)[];
  inherited?: boolean;
  seconds: number;
  onChange: (text: string, ceiling?: number) => void;
};

function DurationRange({ value, parsed, options = [], seconds, onChange, inherited }: ParameterProps) {
  const { t } = useI18n();
  const id = useId();
  const [manual, setManual] = useState(false);
  const { ticks, low, high, sparse } = durationWindow(options, parsed.values, seconds);
  const label = paramNames.duration;
  const time = (n: number) => t("models:capability.seconds", { seconds: n });
  const custom = manual || !!parsed.error;
  const minimum = ticks[low], maximum = ticks[high];
  const last = ticks[ticks.length - 1];
  const reset = () => {
    setManual(false);
    onChange("", inherited ? last : undefined);
  };
  const rangeLabel = sparse
    ? t("models:durationSelection", { values: parsed.values.join("、") })
    : low === high ? time(minimum) : t("models:durationSpan", { min: minimum, max: maximum });
  return (
    <div className="model-field model-option-field model-duration-field">
      <div className="model-field-heading">
        <span id={id + "-title"}>{label}</span>
        <output aria-live="polite">{rangeLabel}</output>
        <div>
          <Button type="button" size="sm" variant="ghost" aria-controls={id + "-manual"}
            aria-expanded={custom} onClick={() => setManual(!manual)}>
            {t(custom ? "models:durationUseRange" : "models:durationCustom")}
          </Button>
          {(value.trim() || (inherited && seconds < last)) && <Button type="button" size="sm" variant="ghost"
            onClick={reset} aria-label={t("models:editor.clearField", { field: label })}>
            {t("models:durationReset")}
          </Button>}
        </div>
      </div>
      {ticks.length > 1 && <>
        <Slider.Root className="model-duration-slider" data-single={low === high}
          min={0} max={ticks.length - 1} step={1} value={[low, high]} aria-labelledby={id + "-title"}
          onValueChange={([a, b]) => {
            const next = ticks.slice(a, b + 1);
            onChange(inherited && a === 0 ? "" : next.join(", "), inherited ? ticks[b] : undefined);
          }}>
          <Slider.Track className="model-duration-track">
            <Slider.Range className="model-duration-fill" />
          </Slider.Track>
          <Slider.Thumb aria-label={t("models:shortestDuration")} aria-valuetext={time(minimum)} />
          <Slider.Thumb aria-label={t("models:longestDuration")} aria-valuetext={time(maximum)} />
        </Slider.Root>
        <div className="model-duration-scale" aria-hidden>
          <span>{time(ticks[0])}</span>
          {ticks.length > 2 && last - ticks[0] !== ticks.length - 1 &&
            <span>{t("models:durationSteps", { values: ticks.slice(1, -1).join(" · ") })}</span>}
          <span>{time(last)}</span>
        </div>
      </>}
      {sparse && !custom && <small className="model-help">{t("models:durationSparse")}</small>}
      <div id={id + "-manual"} hidden={!custom}>
        {custom && <Input value={value} autoComplete="off" aria-label={label}
          placeholder={parameterHint("duration", options, seconds)}
          onChange={event => onChange(event.target.value, inherited ? last : undefined)}
          aria-invalid={!!parsed.error} aria-describedby={parsed.error ? id + "-error" : undefined} />}
      </div>
      {parsed.error && <p className="model-field-error" id={id + "-error"} role="alert">
        {t("models:editor.error." + parsed.error, { limit: parsed.limit, seconds })}
      </p>}
    </div>
  );
}

export function ModelParameterField(props: ParameterProps) {
  const { name, value, parsed, options, inherited, seconds, onChange } = props;
  const { t } = useI18n();
  const id = useId();
  const label = paramNames[name] ?? name;
  const vocal = name === "instrumental";
  const vocalChoices = [audioValues.auto, audioValues.instrumental];
  const selected = parsed.values.map(String);
  const choices = vocal ? vocalChoices : Array.from(new Set(
    (options ?? []).filter(v => name !== "duration" || Number(v) <= seconds).map(String),
  ));
  // Keep existing custom values visible and editable on older connections.
  const listOnly = (vocal || (inherited && choices.length > 0)) &&
    !parsed.error && selected.every(item => choices.includes(item));
  const change = (next: string[]) => onChange(next.join(", "));
  if (name === "duration" && options?.some(v => Number.isInteger(Number(v)) && Number(v) > 0)) {
    const available = inherited ? options : options.filter(v => Number(v) <= seconds);
    if (available.length) return <DurationRange {...props} options={available} />;
  }
  return (
    <div className="model-field model-option-field">
      <div className="model-field-heading">
        {listOnly ? <span>{label}</span> : <label htmlFor={id}>{label}</label>}
        {value.trim() && (
          <Button type="button" size="sm" variant="ghost" onClick={() => onChange("")}
            aria-label={t("models:editor.clearField", { field: label })}>
            {t("models:editor.clear")}
          </Button>
        )}
      </div>
      {!!choices.length && (
        <ToggleGroup.Root type="multiple" className="model-option-list" aria-label={t("models:editor.choices", { field: label })}
          value={selected} onValueChange={change}
          disabled={!!parsed.error && value.trim() !== ""}>
          {choices.map(choice => (
            <ToggleGroup.Item key={choice} value={choice} title={parameterValueLabel(name, choice)}>
              {selected.includes(choice) && <Check size={13} aria-hidden />}
              {name === "duration" ? t("models:capability.seconds", { seconds: choice }) :
                parameterValueLabel(name, choice)}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
      )}
      {!listOnly && <Input id={id} value={value} autoComplete="off" spellCheck={false}
        placeholder={parameterHint(name, inherited ? options : undefined, seconds)}
        onChange={event => onChange(event.target.value)}
        aria-invalid={!!parsed.error}
        aria-describedby={parsed.error ? id + "-error" : undefined}
      />}
      {parsed.error && (
        <p className="model-field-error" id={id + "-error"} role="alert">
          {t("models:editor.error." + parsed.error, { limit: parsed.limit, seconds })}
        </p>
      )}
    </div>
  );
}
