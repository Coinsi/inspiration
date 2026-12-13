import { message as t } from "@/lib/localization";
import { storyboardSelects } from "@/lib/storyboard-specs";
import type { DraftShot, StoryDraft } from "./story-draft";

function DraftDetails({ shot }: { shot: DraftShot }) {
  const features = storyboardSelects().flatMap(spec => {
    const value = shot[spec.key as keyof DraftShot];
    return typeof value === "string" && value
      ? [spec.options.find(option => option.v === value)?.label || value] : [];
  });
  const lines = [
    ...(["dialogue", "still_prompt", "motion_prompt"] as const).map(key =>
      [t("workbench:shotEdit." + key), shot[key]]),
    [t("workbench:draftSubjects"), shot.subjects.map(item => [item.name, item.look].filter(Boolean).join(" · ")).join("\n")],
    [t("workbench:draftSourceQuotes"), shot.source_quotes.join("\n")],
    [t("workbench:draftContinuity"), shot.continuity_quotes.join("\n")],
  ];
  return <>
    {!!features.length && <small>{features.join(" · ")}</small>}
    <p>{shot.description}</p>
    {lines.map(([label, text]) => text && <p key={label}><small>{label}</small>{text}</p>)}
  </>;
}

export function StoryDraftPreview({ draft }: { draft: StoryDraft }) {
  if (draft.tool === "story.create_novel" || draft.tool === "story.append_chapter") {
    const create = draft.tool === "story.create_novel";
    const heading = create ? draft.arguments.opening_title : draft.arguments.title;
    const body = create ? draft.arguments.opening_text : draft.arguments.content;
    return <>
      <strong>{create ? draft.arguments.title : draft.proposal.parent.name}</strong>
      <section className="story-draft" tabIndex={0} aria-label={t("workbench:draftChapter")}>
        <h5><bdi>{heading || t("workbench:libraryPosition", { n: create ? 1 : draft.proposal.ordinal })}</bdi>
          <small>{t("workbench:libraryCharacters", { n: Array.from(body).length })}</small></h5>
        <p>{body}</p>
      </section>
    </>;
  }
  if (draft.tool === "story.create_script") {
    const { source, work } = draft.proposal;
    return <>
      <strong>{draft.arguments.title}</strong>
      {source && <small>{t("workbench:draftSource", {
        name: source.name?.trim() || t("workbench:draftChapterHeading", { n: source.ordinal }),
      })}</small>}
      {work && <small>{t("workbench:draftWork", { name: work.name })}</small>}
      <ol className="story-draft" tabIndex={0} aria-label={t("workbench:draftScenes")}>
        {draft.arguments.scenes.map(({ heading, blocks }, index) => <li key={index}>
          <h5>{t("workbench:draftSceneIndex", { n: index + 1 })}<bdi>{heading}</bdi></h5>
          {blocks.map((block, i) => <div className="story-draft-line" key={i}>
            <small>{t("se.bt." + block.block_type)}</small>
            <p>{block.text}</p>
          </div>)}
        </li>)}
      </ol>
    </>;
  }
  const { script, parent, last_ordinal } = draft.proposal;
  return <>
    <strong>{script.name} · {parent.name?.trim() || t("workbench:draftSceneIndex", { n: parent.ordinal })}</strong>
    <small>{t("workbench:draftShots", { n: draft.arguments.shots.length })}</small>
    <ol className="story-draft" tabIndex={0} aria-label={t("workbench:draftPreview")}>
      {draft.arguments.shots.map((shot, index) => <li key={index}>
        <h5>{t("workbench:draftShotIndex", { n: last_ordinal + index + 1 })}<bdi>{shot.title}</bdi>
          {shot.duration_sec != null && <span>{t("workbench:shotEditDuration", { n: shot.duration_sec })}</span>}</h5>
        <DraftDetails shot={shot} />
      </li>)}
    </ol>
  </>;
}
