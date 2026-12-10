
import { StudioSelect } from "@/components/ui/studio-select";
import { ArrowUp, Clapperboard, FolderOpen, Sparkles } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { type Project } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { usePersistentState } from "@/lib/usePersistentState";
import { ConversationWorkspace } from "@/components/workbench/ConversationWorkspace";

export function CreativeLaunch({
  projectId,
  projects,
  onCreate,
}: {
  projectId?: string;
  projects?: Project[];
  onCreate?: () => void;
}) {
  useI18n();
  if (projectId)
    return <ConversationWorkspace key={projectId} projectId={projectId} />;
  return <LegacyCreativeLaunch projects={projects} onCreate={onCreate} />;
}

function LegacyCreativeLaunch({
  projectId,
  projects,
  onCreate,
}: {
  projectId?: string;
  projects?: Project[];
  onCreate?: () => void;
}) {
  const { t: uiText } = useI18n();
  const [goal, setGoal] = usePersistentState(
    `creative.goal.${projectId || "home"}`,
    "",
  );
  const [chosen, setChosen] = usePersistentState("creative.project", "");
  const navigate = useNavigate();
  const target =
    projectId ||
    (projects?.some((p) => p.id === chosen) ? chosen : projects?.[0]?.id);
  const prompts = [uiText("interface:reviewThisProjectAndPlanTheNextSteps"), uiText("interface:planShotsForAReunionOnARainyNight"), uiText("interface:findAnOpeningSceneInMyLibrary")];
  const launch = () => {
    if (!target || !goal.trim()) return;
    navigate(`/projects/${target}/workbench?view=chat`, {
      state: { creativeGoal: goal.trim() },
    });
  };
  return (
    <div className="creative-launch">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          launch();
        }}
        className="creative-composer"
      >
        <label className="sr-only" htmlFor="creative-goal">
          {uiText("interface:creativeIdea")}
        </label>
        <textarea
          id="creative-goal"
          value={goal}
          maxLength={6000}
          onChange={(e) => setGoal(e.target.value)}
          placeholder={
            uiText("interface:describeASceneAFrameOrAStoryYouHave")
          }
        />
        <div className="creative-composer-tools">
          <span className="creative-mode">
            <Sparkles size={15} />
            {uiText("interface:creativeAssistant")}
          </span>
          {!projectId && !!projects?.length && (
            <label className="creative-project">
              <FolderOpen size={14} />
              <StudioSelect
                aria-label={uiText("interface:creativeProject")}
                value={target}
                onValueChange={(selectedValue) => setChosen(selectedValue)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </StudioSelect>
            </label>
          )}
          {!projectId && projects?.length === 0 && (
            <button
              type="button"
              onClick={onCreate}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {uiText("interface:createYourFirstProject")}
            </button>
          )}
          <button
            type="submit"
            className="creative-send"
            disabled={!target || !goal.trim()}
            aria-label={uiText("interface:openConversation")}
          >
            <ArrowUp size={21} />
          </button>
        </div>
      </form>
      <div className="creative-suggestions">
        {prompts.map((prompt, i) => (
          <button
            key={prompt}
            type="button"
            onClick={() => {
              setGoal(prompt);
              document.getElementById("creative-goal")?.focus();
            }}
          >
            {i === 0 ? <Sparkles size={13} /> : <Clapperboard size={13} />}
            {prompt}
          </button>
        ))}
      </div>
      <p className="creative-note">
        {uiText("interface:continueInYourProjectWorkspaceYourIdeaWillBeKept")}
      </p>
    </div>
  );
}
