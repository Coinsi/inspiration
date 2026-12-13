import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Clapperboard } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { StudioSelect } from "@/components/ui/studio-select";
import { message as t } from "@/lib/localization";
import { storyboardSelects } from "@/lib/storyboard-specs";
import type { Review } from "./ConversationRun";
import { ReviewChanges, type Difference } from "./ReviewChanges";
import { readShotDecision, type ShotChanges } from "./shot-decision";

function label(row: ShotChanges) {
  const shot = row.target;
  const name = shot.name || t("workbench:shotEditName", { n: shot.ordinal });
  return [shot.code, name].filter(Boolean).join(" · ");
}

function linkText(data: ShotChanges["references"][number]["after"]) {
  if (!data) return t("workbench:shotEditNoLink");
  if (data.mode === "floating") return t("workbench:shotEditFollow");
  const version = data.version_no ? "v" + data.version_no : data.version_id;
  return t("workbench:shotEditPin", { version });
}

function differences(row: ShotChanges): Difference[] {
  const items: Difference[] = row.fields.map(({ field, before, after }) => {
    const spec = storyboardSelects().find(item => item.key === field);
    const format = (v: string | number | null) => {
      if (v == null || v === "") return v;
      if (field === "duration_sec") return t("workbench:shotEditDuration", { n: v });
      return spec?.options.find(option => option.v === v)?.label || v;
    };
    return {
      path: spec?.label ?? t("workbench:shotEdit." + field),
      before: format(before), after: format(after),
    };
  });
  for (const ref of row.references) {
    const role = t("asset." + ref.role, { defaultValue: ref.role });
    const match = ref.subject ? " · " + t("workbench:shotEditSubject", { name: ref.subject }) : "";
    items.push({
      path: role + " · " + ref.name, before: linkText(ref.before), after: linkText(ref.after) + match,
    });
  }
  return items;
}

export function ShotDecision({ projectId, review, disabled, onDecide }: {
  projectId: string;
  review: Review;
  disabled: boolean;
  onDecide: (decision: "approve_tool" | "reject_tool") => void;
}) {
  const data = useMemo(() => readShotDecision(review), [review]);
  const [position, setPosition] = useState(0);
  const [all, setAll] = useState(false);
  const title = t("workbench:run.story.update_shots");
  const row = data?.changes[position];
  const n = data?.changes.length ?? 0;
  const total = data?.changes.reduce((sum, item) => sum + item.fields.length + item.references.length, 0);
  return <section className="conversation-decision project-decision shot-decision" aria-label={title}>
    <h4><Clapperboard size={17} />{title}{data && <small>{t("workbench:shotEditCount", { n })}</small>}</h4>
    {row && data ? <>
      {n === 1 ? <h5 dir="auto">{label(row)}</h5> : n <= 4 ? (
        <ol className="shot-decision-scope" aria-label={t("workbench:shotEditScope")}>
          {data.changes.map((item, i) => <li key={item.target.id}>
            <button type="button" aria-current={i === position ? "step" : undefined}
              onClick={() => setPosition(i)} title={label(item)}>
              <span dir="auto">{label(item)}</span>
              <small>{t("workbench:shotEditChanges", { n: item.fields.length + item.references.length })}</small>
            </button>
          </li>)}
        </ol>
      ) : (
        <div className="shot-decision-nav">
          <Button type="button" size="icon" variant="outline" disabled={position === 0}
            aria-label={t("workbench:shotEditPrev")} onClick={() => setPosition(position - 1)}>
            <ChevronLeft size={16} />
          </Button>
          <StudioSelect value={row.target.id} aria-label={t("workbench:shotEditPick")}
            onValueChange={key => setPosition(data.changes.findIndex(item => item.target.id === key))}>
            {data.changes.map((item, i) => <option key={item.target.id} value={item.target.id}>
              {(i + 1) + "/" + n + " · " + label(item)}
            </option>)}
          </StudioSelect>
          <Button type="button" size="icon" variant="outline" disabled={position + 1 >= n}
            aria-label={t("workbench:shotEditNext")} onClick={() => setPosition(position + 1)}>
            <ChevronRight size={16} />
          </Button>
        </div>
      )}
      <div className="shot-decision-title" aria-live="polite">
        <button type="button" className="production-text-button" aria-haspopup="dialog"
          onClick={() => setAll(true)}>{t("workbench:shotEditView", { n: total })}</button>
        <Link to={"/projects/" + projectId + "/shots?shot=" + row.target.id + "&tab=overview"}>
          {t("workbench:shotEditOpen")}<ArrowUpRight size={13} />
        </Link>
      </div>
      <ReviewChanges key={row.target.id} changes={differences(row)} />
      <small>{t("workbench:shotEditTotal", { n })}</small>
      {all && <Modal open onClose={() => setAll(false)} title={t("workbench:shotEditFull")}
        width={800} bodyClassName="min-h-0 flex-1 overflow-y-auto px-4 pb-4 shot-decision-detail">
        <p>{t("workbench:shotEditTotal", { n })}</p>
        {data.changes.map(item => <section key={item.target.id}>
          <h3 dir="auto">{label(item)}</h3>
          <ReviewChanges changes={differences(item)} showAll />
        </section>)}
      </Modal>}
    </> : <p role="alert">{t("workbench:runCodeMissing")}</p>}
    <footer>
      {row && <Button type="button" size="sm" disabled={disabled}
        onClick={() => onDecide("approve_tool")}>{t("workbench:shotEditSave", { n })}</Button>}
      <Button type="button" variant="outline" size="sm" disabled={disabled}
        onClick={() => onDecide("reject_tool")}>{t("workbench:decisionSkip")}</Button>
    </footer>
  </section>;
}
