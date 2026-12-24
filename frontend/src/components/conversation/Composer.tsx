import type { ReactElement, RefObject } from "react";
import { ComposerPrimitive } from "@assistant-ui/react";
import { ArrowUp, Loader2, Square } from "lucide-react";
import type { useComposerCommands } from "./ComposerCommands";
import { canTrigger, insertAt } from "./composerShortcuts";

export function Composer({ children }: { children: ReactElement }) {
  return <ComposerPrimitive.Root asChild data-conversation-composer="">{children}</ComposerPrimitive.Root>;
}

type InputProps = {
  input: RefObject<HTMLTextAreaElement>;
  commands: ReturnType<typeof useComposerCommands>;
  draft: string;
  setDraft: (value: string) => void;
  ready: boolean;
  disabled?: boolean;
  label: string;
  placeholder: string;
  onSend: (value: string) => Promise<unknown>;
  onMention?: () => void;
  overLimit?: boolean;
  lengthHint?: string;
  minRows?: number;
  maxRows?: number;
};

/** Keyboard, command selection and IME handling stay identical in every surface.
 * An editor opts into @ only when it can actually bind project file references. */
export function ConversationInput({
  input, commands, draft, setDraft, ready, disabled, label, placeholder, onSend, onMention,
  overLimit, lengthHint, minRows = 2, maxRows = 6,
}: InputProps) {
  return <ComposerPrimitive.Input
    ref={input}
    minRows={minRows}
    maxRows={maxRows}
    cancelOnEscape={false}
    submitMode="none"
    data-escape-local={commands.open ? "" : undefined}
    autoFocus={false}
    aria-label={label}
    placeholder={placeholder}
    {...commands.attrs}
    value={draft}
    onChange={e => {
      const { value, selectionStart } = e.currentTarget;
      const mention = selectionStart - 1;
      const composing = (e.nativeEvent as InputEvent).isComposing;
      if (onMention && value.length === draft.length + 1 && ["@", "＠"].includes(value[mention]) &&
          canTrigger(value, mention) && !composing) {
        commands.close();
        setDraft(insertAt(value, mention, selectionStart, "").text);
        onMention();
        requestAnimationFrame(() => input.current?.setSelectionRange(mention, mention));
        return;
      }
      setDraft(value);
      if (!composing) commands.edit(value, selectionStart);
    }}
    onCompositionEnd={e => commands.edit(e.currentTarget.value, e.currentTarget.selectionStart)}
    onClick={() => { if (commands.open) commands.close(); }}
    onKeyDown={event => {
      if (commands.onKey(event)) return;
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229 && ready) {
        event.preventDefault();
        void onSend(draft).catch(() => undefined);
      }
    }}
    aria-invalid={overLimit || undefined}
    aria-describedby={lengthHint}
    disabled={disabled}
  />;
}

export function ConversationSend({ label, ready, pending, onSendEmpty }: {
  label: string;
  ready: boolean;
  pending: boolean;
  onSendEmpty?: () => void;
}) {
  const props = { className: "conversation-send", "aria-label": label, disabled: !ready };
  const icon = pending ? <Loader2 size={19} className="conversation-spinner" /> : <ArrowUp size={19} />;
  return onSendEmpty
    ? <button type="button" {...props} onClick={onSendEmpty}>{icon}</button>
    : <ComposerPrimitive.Send type="button" {...props}>{icon}</ComposerPrimitive.Send>;
}

export function ConversationStop({ label, title = label, pending, secondary, onStop }: {
  label: string; title?: string; pending: boolean; secondary?: boolean; onStop: () => void;
}) {
  return <button type="button" className={secondary ? "conversation-tool craft-stop" : "conversation-send craft-stop"}
    aria-label={label} title={title} disabled={pending}
    onClick={event => { if (event.detail <= 1) onStop(); }}>
    {pending ? <Loader2 size={17} className="conversation-spinner" /> : <Square size={14} fill="currentColor" />}
  </button>;
}
