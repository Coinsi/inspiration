import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { StudioSelect } from "@/components/ui/studio-select";
import { useRef, useState } from "react";
import {
  FileArchive,
  FileText,
  Github,
  UploadCloud,
  Check,
  LoaderCircle,
  Plus,
  X,
} from "lucide-react";
import { api, apiUpload } from "@/lib/api";
import { categories, type Skill } from "@/lib/skills";
import { Button } from "@/components/ui/button";
import { SkillOverlay } from "@/components/SkillOverlay";

const modes = [
  { id: "markdown", label: "Markdown", icon: FileText },
  { id: "zip", get label() { return uiText("tasks:zipSkillPack"); }, icon: FileArchive },
  { id: "github", label: "GitHub", icon: Github },
] as const;
type Mode = (typeof modes)[number]["id"];

export function SkillInstallCard({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  const { t: uiText } = useI18n();
  return (
    <button
      className="knowledge-import-card"
      disabled={disabled}
      onClick={onClick}
    >
      <span>
        <Plus size={28} strokeWidth={1.4} />
      </span>
      <strong>{uiText("tasks:installationSkills")}</strong>
      <p>{uiText("tasks:markdownZipSkillPackOrGithub")}</p>
    </button>
  );
}

// Mounted per opening, so files and successful request keys never leak into a new installation.
export function SkillInstall({
  base,
  onClose,
  onInstalled,
  onManualCreate,
}: {
  base: string;
  onClose: () => void;
  onInstalled: (skill: Skill) => void;
  onManualCreate: () => void;
}) {
  const { t: uiText } = useI18n();
  const [mode, setMode] = useState<Mode>("markdown");
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState(""),
    [ref, setRef] = useState(""),
    [directory, setDirectory] = useState("");
  const [preview, setPreview] = useState<Skill | null>(null);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [installing, setInstalling] = useState(false);
  const [dragging, setDragging] = useState(false);
  const busyRef = useRef(false),
    requestKey = useRef(crypto.randomUUID());
  const pending = useRef<{ request_key: string; document: Skill } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  function resetPreview() {
    setPreview(null);
    setError("");
    requestKey.current = crypto.randomUUID();
    pending.current = null;
  }
  function changeMode(next: Mode) {
    if (busyRef.current || pending.current) return;
    setMode(next);
    setFile(null);
    resetPreview();
  }
  function chooseFile(next: File) {
    if (busyRef.current || pending.current) return;
    resetPreview();
    setFile(null);
    if (
      !(mode === "zip" ? /\.zip$/i : /\.(md|markdown|txt)$/i).test(next.name)
    ) {
      setError(
        mode === "zip" ? uiText("tasks:selectZipSkillPack") : uiText("tasks:selectAMarkdownOrTxtFile"),
      );
      return;
    }
    if (next.size > 32_000_000) {
      setError(uiText("tasks:theSkillFileCannotExceed32Mb"));
      return;
    }
    setFile(next);
  }
  async function readPackage() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      let doc: Skill;
      if (mode === "github")
        doc = await api.post<Skill>(`${base}/skills/github-preview`, {
          url: url.trim(),
          ref: ref.trim(),
          directory: directory.trim(),
        });
      else {
        if (!file) throw new Error(uiText("tasks:pleaseSelectASkillFileFirst"));
        const body = new FormData();
        body.append("file", file);
        doc = await apiUpload<Skill>(`${base}/skills/import-preview`, body);
      }
      setPreview(doc);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  async function install() {
    if (busyRef.current || !preview) return;
    busyRef.current = true;
    setBusy(true);
    setInstalling(true);
    setError("");
    pending.current ??= {
      request_key: requestKey.current,
      document: {
        ...preview,
        name: preview.name.trim(),
        description: preview.description.trim(),
      },
    };
    try {
      const result = await api.post<Skill>(
        `${base}/skills/install`,
        pending.current,
      );
      onInstalled(result);
    } catch (e) {
      setError(
        uiText("tasks:messageYouCanTryTheInstallationAgainTheSameOperation", { message: (e as Error).message }),
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
      setInstalling(false);
    }
  }
  const locked = busy || !!pending.current;
  return (
    <div className="knowledge-install">
      <SkillOverlay
        className="knowledge-install"
        open
        title={uiText("tasks:installationSkills")}
        subtitle={uiText("tasks:letGoodMethodsBecomeYourCreativeTools")}
        onClose={onClose}
        dismissDisabled={busy}
      >
        <div className="knowledge-install-body">
          <p className="knowledge-install-lead">{uiText("tasks:uploadYourSkillFileOrConnectToGithubTo")}</p>
          <div
            className="knowledge-install-modes"
            role="tablist"
            aria-label={uiText("tasks:skillInstallationMethod")}
          >
            {modes.map(({ id, label, icon: Icon }, i) => (
              <button
                key={id}
                role="tab"
                aria-selected={mode === id}
                tabIndex={mode === id ? 0 : -1}
                disabled={locked}
                onClick={() => changeMode(id)}
                onKeyDown={(e) => {
                  if (
                    !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)
                  )
                    return;
                  e.preventDefault();
                  const index =
                    e.key === "Home"
                      ? 0
                      : e.key === "End"
                        ? 2
                        : (i + (e.key === "ArrowRight" ? 1 : -1) + 3) % 3;
                  changeMode(modes[index].id);
                  (
                    e.currentTarget.parentElement?.children[
                      index
                    ] as HTMLElement
                  )?.focus();
                }}
              >
                <Icon size={16} />
                {label}
              </button>
            ))}
          </div>
          <fieldset disabled={locked} className="knowledge-install-source">
            {mode === "github" ? (
              <>
                <label>{uiText("tasks:githubAddress")}<input
                    type="url"
                    aria-label={uiText("tasks:githubAddress")}
                    value={url}
                    placeholder={uiText("tasks:httpsGithubComAuthorRepository")}
                    maxLength={1000}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      resetPreview();
                    }}
                  />
                </label>
                <div className="knowledge-install-fields">
                  <label>{uiText("tasks:branchOrTag")}<input
                      value={ref}
                      maxLength={200}
                      placeholder={uiText("tasks:defaultBranch")}
                      onChange={(e) => {
                        setRef(e.target.value);
                        resetPreview();
                      }}
                    />
                  </label>
                  <label>{uiText("tasks:skillSubdirectory")}<input
                      value={directory}
                      maxLength={240}
                      placeholder="skills/ai-director"
                      onChange={(e) => {
                        setDirectory(e.target.value);
                        resetPreview();
                      }}
                    />
                  </label>
                </div>
                <p className="knowledge-install-hint">{uiText("tasks:supportsPublicRepositoriesWhenThereIsOnlyOneSkill")}</p>
              </>
            ) : (
              <>
                <input
                  ref={fileInput}
                  className="sr-only"
                  tabIndex={-1}
                  type="file"
                  aria-label={uiText("tasks:selectSkillInstallationFile")}
                  accept={mode === "zip" ? ".zip" : ".md,.markdown,.txt"}
                  onChange={(e) => {
                    const next = e.target.files?.[0];
                    e.target.value = "";
                    if (next) chooseFile(next);
                  }}
                />
                <button
                  type="button"
                  className={`knowledge-install-drop ${dragging ? "is-dragging" : ""}`}
                  onClick={() => fileInput.current?.click()}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!locked) setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    if (e.dataTransfer.files.length !== 1) {
                      setError(uiText("tasks:pleaseSelectASkillFileAtATime"));
                      return;
                    }
                    chooseFile(e.dataTransfer.files[0]);
                  }}
                >
                  {file ? (
                    <Check size={28} />
                  ) : (
                    <UploadCloud size={30} strokeWidth={1.5} />
                  )}
                  <strong>
                    {file
                      ? file.name
                      : uiText("tasks:dragAndDropOrSelectValue", { value: mode === "zip" ? uiText("tasks:zipSkillPack") : uiText("tasks:markdownFile") })}
                  </strong>
                  <span>
                    {file
                      ? uiText("tasks:valueKbClickToReselect", { value: (file.size / 1024).toFixed(1) })
                      : mode === "zip"
                        ? uiText("tasks:includeSkillMdAndSupportingFilesSuchAsReferences")
                        : uiText("tasks:supportsSkillMdAndStandardMarkdownFiles")}
                  </span>
                </button>
                {file && (
                  <button
                    className="knowledge-install-remove"
                    onClick={() => {
                      setFile(null);
                      resetPreview();
                    }}
                  >
                    <X size={12} />{uiText("tasks:removeFile")}</button>
                )}
              </>
            )}
          </fieldset>
          {preview && (
            <section
              className="knowledge-install-preview"
              aria-label={uiText("tasks:toInstallTheSkill")}
            >
              <div className="knowledge-install-ready">
                <Check size={15} />{uiText("tasks:recognizedSkillsValueFiles", { value: 1 + (preview.files?.length ?? 0) })}</div>
              <fieldset disabled={locked} className="knowledge-install-fields">
                <label>{uiText("tasks:skillName")}<input
                    aria-label={uiText("tasks:installSkillName")}
                    value={preview.name}
                    maxLength={120}
                    onChange={(e) =>
                      setPreview({ ...preview, name: e.target.value })
                    }
                  />
                </label>
                <label>{uiText("tasks:skillCategories")}<StudioSelect
                    aria-label={uiText("tasks:skillCategories")}
                    value={preview.category ?? "general"}
                    onValueChange={(selectedValue) =>
                      setPreview({ ...preview, category: selectedValue })
                    }
                  >
                    {Object.entries(categories).map(([key, name]) => (
                      <option key={key} value={key}>
                        {name}
                      </option>
                    ))}
                  </StudioSelect>
                </label>
                <label className="is-wide">{uiText("tasks:skillIntroduction")}<textarea
                    aria-label={uiText("tasks:installationSkillIntroduction")}
                    value={preview.description}
                    rows={2}
                    maxLength={1000}
                    onChange={(e) =>
                      setPreview({ ...preview, description: e.target.value })
                    }
                  />
                </label>
              </fieldset>
              <details>
                <summary>{uiText("tasks:viewSkillContentAndFiles")}</summary>
                <pre>{preview.instructions}</pre>
                <ul>
                  <li>SKILL.md</li>
                  {preview.files?.map((f) => (
                    <li key={f.path}>{f.path}</li>
                  ))}
                </ul>
              </details>
              {preview.source_metadata?.commit && (
                <p className="knowledge-install-hint">{uiText("tasks:sourceVersion")}{preview.source_metadata.commit.slice(0, 12)}{uiText("tasks:afterInstallationYouCanManuallyCheckForUpdates")}</p>
              )}
            </section>
          )}
          {error && (
            <p role="alert" className="knowledge-notice is-error">
              {error}
            </p>
          )}
          <p className="knowledge-install-hint">{uiText("tasks:installIntoTheCurrentProjectProjectMembersCanChoose")}</p>
        </div>
        <footer className="knowledge-install-footer">
          <button
            className="knowledge-install-manual"
            disabled={busy}
            onClick={onManualCreate}
          >{uiText("tasks:creatingSkillsFromBlank")}</button>
          <div>
            <Button variant="ghost" disabled={busy} onClick={onClose}>{uiText("common.cancel")}</Button>
            {preview ? (
              <Button
                disabled={
                  busy || !preview.name.trim() || !preview.description.trim()
                }
                onClick={() => void install()}
              >
                {installing ? (
                  <LoaderCircle size={15} className="animate-spin" />
                ) : (
                  <Plus size={15} />
                )}
                {installing
                  ? uiText("tasks:installing")
                  : pending.current
                    ? uiText("tasks:tryTheInstallationAgain")
                    : uiText("tasks:confirmInstallation")}
              </Button>
            ) : (
              <Button
                disabled={busy || (mode === "github" ? !url.trim() : !file)}
                onClick={() => void readPackage()}
              >
                {busy && <LoaderCircle size={15} className="animate-spin" />}
                {busy ? uiText("tasks:identifying") : uiText("tasks:readingSkills")}
              </Button>
            )}
          </div>
        </footer>
      </SkillOverlay>
    </div>
  );
}
