import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { Component, Suspense, lazy, useState, type ReactNode } from "react";
import { renderGenerativeUI, type GenerativeUIAction } from "@assistant-ui/generative-ui/react";
import "../assistant-ui/elements/generative-ui-official.css";
import "./generative-ui.css";
import { actionReply } from "./generative-actions";

export type UIBlock = { id: string; version: number; tree: Record<string, unknown> };

// Maps and diagrams are loaded only when a message actually contains generated UI.
const Content = lazy(async () => {
  const { workspaceGenerativeLibrary } = await import("./generative-library");
  return { default: ({ tree, dispatch }: { tree: unknown; dispatch: (action: GenerativeUIAction) => void }) =>
    <>{renderGenerativeUI(tree, workspaceGenerativeLibrary, { status: "done", dispatch })}</> };
});

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p role="alert">{uiText("workbench:thisInteractiveContentCannotBeDisplayedForNowPlease")}</p> : this.props.children; }
}

export function GenerativeMessage({ block, disabled, onReply }: {
  block: UIBlock; disabled: boolean; onReply: (text: string) => void;
}) {
  const { t: uiText } = useI18n();
  const [notice, setNotice] = useState("");
  if (block.version !== 1) return <p>{uiText("workbench:theCurrentVersionDoesNotSupportThisInteractiveContent")}</p>;
  return <section className="generative-ui" data-aui="root" aria-label={uiText("workbench:assistantInteractiveContent")}>
    <Boundary>
      <fieldset disabled={disabled} className="generative-ui-content">
        <Suspense fallback={<p role="status">{uiText("workbench:loadingInteractiveContent")}</p>}>
          <Content tree={block.tree} dispatch={action => {
            if (disabled) return;
            try {
              onReply(actionReply(action, block.tree));
              setNotice(uiText("workbench:inputBoxHasBeenFilledProceedAfterSending"));
            } catch (error) { setNotice(error instanceof Error ? error.message : uiText("workbench:operationNotCompleted")); }
          }} />
        </Suspense>
      </fieldset>
    </Boundary>
    {notice && <p className="generative-ui-notice" role="status">{notice}</p>}
  </section>;
}
