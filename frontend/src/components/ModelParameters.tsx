import * as ToggleGroup from "@radix-ui/react-toggle-group";
import { Check } from "lucide-react";
import { useId } from "react";
import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import type { parseModelOptions } from "@/lib/model-parameters";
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

export function ModelParameterField({
  name, value, parsed, options, inherited, seconds, onChange,
}: {
  name: string;
  value: string;
  parsed: ReturnType<typeof parseModelOptions>;
  options?: (number | string)[];
  inherited?: boolean;
  seconds: number;
  onChange: (text: string) => void;
}) {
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
  const listOnly = vocal && !parsed.error && selected.every(item => choices.includes(item));
  const change = (next: string[]) => onChange(next.join(", "));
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
