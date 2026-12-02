import { forwardRef, useState, type InputHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

type InputProps = InputHTMLAttributes<HTMLInputElement> & {
  /** Keep the surrounding editor's existing field styles. */
  unstyled?: boolean;
};

function numberKeyboard({ min, step = 1 }: InputProps) {
  // Some mobile numeric keyboards have no minus key.
  if (min == null || Number(min) < 0) return "text";
  return Number.isInteger(Number(step)) && Number.isInteger(Number(min)) ? "numeric" : "decimal";
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, unstyled, ...props }, ref,
) {
  const classes = unstyled ? className : cn(
    "studio-input flex h-9 w-full rounded-md border border-border bg-surface px-3 py-1 text-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 disabled:cursor-not-allowed",
    className,
  );
  const [draft, setDraft] = useState<{ text: string; value: number } | null>(null);
  if (props.type !== "number") return <input {...props} className={classes} ref={ref} />;

  // String-valued fields already own their draft. Numeric state cannot represent
  // an empty field, a partial decimal, or the first digit of a value below min.
  return <input
    {...props}
    className={classes}
    ref={ref}
    inputMode={props.inputMode ?? numberKeyboard(props)}
    value={draft && draft.value === props.value ? draft.text : props.value}
    onFocus={event => {
      event.currentTarget.select();
      props.onFocus?.(event);
    }}
    onChange={event => {
      if (typeof props.value === "number") {
        const input = event.currentTarget;
        if (!input.value || !input.validity.valid) {
          setDraft({ text: input.value, value: props.value });
          return;
        }
        setDraft(null);
      }
      props.onChange?.(event);
    }}
    onBlur={event => {
      // Leave invalid form input visible so native submission validation can
      // explain the problem. Inline editors revert to their last accepted value.
      if (!event.currentTarget.form || event.currentTarget.validity.valid) setDraft(null);
      props.onBlur?.(event);
    }}
  />;
});
Input.displayName = "Input";
