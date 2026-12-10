import { useI18n } from "@/lib/i18n";
import { message as uiText, formatLocale } from "@/lib/localization";
import { EffectCover } from "./EffectCover";
import { StudioSelect } from "@/components/ui/studio-select";
import { SearchField } from "@/components/ui/search-field";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useState, type ReactNode } from "react";
import { SkillOverlay } from "@/components/SkillOverlay";
import {
  FileText,
  FolderOpen,
  Download,
  Files,
  ChevronRight,
  BookOpen,
} from "lucide-react";
import { fetchApi, getToken } from "@/lib/api";
import type { Skill, SkillFile } from "@/lib/skills";
import { categories } from "@/lib/skills";
import { Button } from "@/components/ui/button";

const field =
  "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm";
function downloadFile(file: SkillFile) {
  const bytes =
    file.encoding === "base64"
      ? Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0))
      : file.content;
  const url = URL.createObjectURL(
    new Blob([bytes], { type: "application/octet-stream" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = file.path.split("/").pop()!;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SkillReader({
  skill,
  onClose,
  actions,
  feedback,
}: {
  skill: Skill | null;
  onClose: () => void;
  actions?: ReactNode;
  feedback?: ReactNode;
}) {
  const { t: uiText } = useI18n();
  const [path, setPath] = useState("SKILL.md"),
    [source, setSource] = useState(false),
    [filter, setFilter] = useState(""),
    [filesOpen, setFilesOpen] = useState(false);
  const files = skill
    ? [
        {
          path: "SKILL.md",
          content: skill.instructions,
          encoding: "utf-8" as const,
        },
        ...(skill.files ?? []),
      ]
    : [];
  const file = files.find((f) => f.path === path) ?? files[0];
  const visible = files.filter((f) =>
    f.path.toLowerCase().includes(filter.toLowerCase()),
  );
  const directories = Array.from(
    new Set(
      visible.map((f) =>
        f.path.includes("/")
          ? f.path.substring(0, f.path.lastIndexOf("/"))
          : "",
      ),
    ),
  );
  function chooseFile(path: string) {
    setPath(path);
    setSource(false);
    setFilesOpen(false);
  }
  return (
    <SkillOverlay
      open={!!skill}
      title={skill?.name ?? uiText("tasks:skillDetails")}
      subtitle={
        skill ? (
          <>
            {categories[skill.category ?? "general"]}
            <ChevronRight size={11} />
            {skill.id ? uiText("tasks:versionRevision", { revision: skill.revision }) : uiText("tasks:methodTemplates")}
          </>
        ) : undefined
      }
      onClose={onClose}
      actions={actions}
    >
      {skill && (
        <>
          {skill.cover_image && <EffectCover src={skill.cover_image} name={skill.name} layout="detail" />}
          <div className="knowledge-reader-intro">
            <p>{skill.description}</p>
            <span>{skill.source}</span>
          </div>
          <div className="knowledge-reader-notices">{feedback}</div>
          <div
            className={`knowledge-reader-workspace ${filesOpen ? "show-files" : ""}`}
          >
            <aside className="knowledge-file-sidebar" aria-label={uiText("tasks:skillFile")}>
              <div className="knowledge-files-heading">
                <Files size={15} />
                <strong>{uiText("tasks:skillFile")}</strong>
                <span>{files.length}</span>
              </div>
              <SearchField
                className="my-3.5"
                label={uiText("tasks:filteringSkillFiles")}
                placeholder={uiText("tasks:filteringFiles")}
                value={filter}
                onValueChange={(value) => setFilter(value)}
              />
              <nav className="knowledge-file-tree">
                {directories.map((dir) => (
                  <div key={dir}>
                    {dir && (
                      <div className="knowledge-file-folder">
                        <FolderOpen size={14} />
                        {dir}
                      </div>
                    )}
                    {visible
                      .filter(
                        (f) =>
                          (f.path.includes("/")
                            ? f.path.substring(0, f.path.lastIndexOf("/"))
                            : "") === dir,
                      )
                      .map((f) => (
                        <button
                          key={f.path}
                          className={`${file.path === f.path ? "is-active" : ""} ${dir ? "is-child" : ""}`}
                          onClick={() => chooseFile(f.path)}
                          aria-label={f.path}
                          aria-current={
                            file.path === f.path ? "page" : undefined
                          }
                        >
                          <FileText size={15} />
                          <span>{f.path.split("/").pop()}</span>
                          {f.path === "SKILL.md" && <small>{uiText("tasks:entryPoint")}</small>}
                        </button>
                      ))}
                  </div>
                ))}
                {!visible.length && (
                  <p className="knowledge-empty-note">{uiText("tasks:noMatchingFilesFound")}</p>
                )}
              </nav>
              <div className="knowledge-files-note">
                <BookOpen size={14} />
                <span>{uiText("tasks:letSStartReadingFromSkillMdForSpecific")}</span>
              </div>
            </aside>
            <section className="knowledge-reader-pane">
              <div className="knowledge-file-toolbar">
                <div className="knowledge-file-breadcrumb">
                  <button
                    className="knowledge-mobile-files"
                    aria-label={uiText("tasks:switchFileDirectory")}
                    aria-expanded={filesOpen}
                    onClick={() => setFilesOpen(!filesOpen)}
                  >
                    <Files size={17} />
                  </button>
                  <FileText size={15} />
                  <span>{file.path}</span>
                </div>
                <div className="knowledge-file-controls">
                  <div role="group" aria-label={uiText("tasks:howToReadFiles")}>
                    <button
                      aria-pressed={!source}
                      onClick={() => setSource(false)}
                    >{uiText("tasks:read")}</button>
                    <button
                      aria-pressed={source}
                      onClick={() => setSource(true)}
                    >{uiText("tasks:sourceCode")}</button>
                  </div>
                  <button
                    aria-label={uiText("tasks:downloadTheFile")}
                    title={uiText("tasks:downloadTheFile")}
                    className="knowledge-icon-button"
                    onClick={() => downloadFile(file)}
                  >
                    <Download size={16} />
                  </button>
                </div>
              </div>
              <div className="knowledge-file-body">
                {file.encoding === "base64" ? (
                  <div className="knowledge-binary">
                    <FileText size={35} />
                    <h3>{file.path.split("/").pop()}</h3>
                    <p>{uiText("tasks:thisAttachmentCanBeDownloadedForReviewTheOriginal")}</p>
                    <Button
                      variant="outline"
                      onClick={() => downloadFile(file)}
                    >
                      <Download size={15} />{uiText("tasks:downloadAttachment")}</Button>
                  </div>
                ) : source ? (
                  <pre className="knowledge-source">{file.content}</pre>
                ) : (
                  <article className="knowledge-markdown">
                    {" "}
                    <Markdown
                      skipHtml
                      remarkPlugins={[remarkGfm]}
                      components={{
                        h1: ({ children }) => (
                          <h1 className="text-2xl font-semibold my-4">
                            {children}
                          </h1>
                        ),
                        h2: ({ children }) => (
                          <h2 className="text-xl font-semibold mt-5 mb-3">
                            {children}
                          </h2>
                        ),
                        h3: ({ children }) => (
                          <h3 className="text-lg font-semibold mt-4 mb-2">
                            {children}
                          </h3>
                        ),
                        p: ({ children }) => <p className="my-3">{children}</p>,
                        ul: ({ children }) => (
                          <ul className="list-disc pl-5 my-3">{children}</ul>
                        ),
                        ol: ({ children }) => (
                          <ol className="list-decimal pl-5 my-3">{children}</ol>
                        ),
                        blockquote: ({ children }) => (
                          <blockquote className="border-l-2 border-primary/40 pl-4 text-muted-foreground">
                            {children}
                          </blockquote>
                        ),
                        pre: ({ children }) => (
                          <pre className="overflow-auto rounded-lg bg-background p-3 text-xs leading-6 my-3">
                            {children}
                          </pre>
                        ),
                        table: ({ children }) => (
                          <div className="overflow-auto">
                            <table className="w-full border-collapse text-xs">
                              {children}
                            </table>
                          </div>
                        ),
                        th: ({ children }) => (
                          <th className="border border-border p-2 text-left">
                            {children}
                          </th>
                        ),
                        td: ({ children }) => (
                          <td className="border border-border p-2">
                            {children}
                          </td>
                        ),
                        img: ({ alt }) => (
                          <span className="text-muted-foreground">{uiText("tasks:imageValuePleaseViewInTheFileList", { value: alt ?? uiText("tasks:attachment") })}</span>
                        ),
                        a: ({ href, children }) => {
                          let linked: string | undefined;
                          try {
                            const url = new URL(
                              href ?? "",
                              `https://skill.local/${file.path}`,
                            );
                            if (url.origin === "https://skill.local")
                              linked = decodeURIComponent(
                                url.pathname.slice(1),
                              );
                          } catch {
                            /* display plain text */
                          }
                          if (linked && files.some((f) => f.path === linked))
                            return (
                              <button
                                className="text-primary underline"
                                onClick={() => chooseFile(linked!)}
                              >
                                {children}
                              </button>
                            );
                          return href && /^https?:\/\//i.test(href) ? (
                            <a
                              className="text-primary underline"
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {children}
                            </a>
                          ) : (
                            <span>{children}</span>
                          );
                        },
                      }}
                    >
                      {file.path.toLowerCase().endsWith(".md")
                        ? file.content.replace(
                            /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,
                            "",
                          )
                        : "```\n" + file.content + "\n```"}
                    </Markdown>
                  </article>
                )}
              </div>
              <footer className="knowledge-reader-footnote">
                <span>
                  {file.encoding === "utf-8"
                    ? uiText("tasks:valueCharactersUtf8", { value: file.content.length.toLocaleString(formatLocale()) })
                    : uiText("tasks:binaryAttachments")}
                </span>
                <span>
                  {skill.source_metadata?.commit
                    ? uiText("tasks:sourceSubmittedByValue", { value: skill.source_metadata.commit.slice(0, 12) })
                    : skill.required_tools.length
                      ? uiText("tasks:lengthToolsDependOnThis", { length: skill.required_tools.length })
                      : uiText("tasks:referenceForCreationMethod")}
                </span>
              </footer>
            </section>
          </div>
        </>
      )}
    </SkillOverlay>
  );
}

export function SkillFilesEditor({
  skill,
  onChange,
  disabled,
  run,
}: {
  skill: Skill;
  onChange: (change: Partial<Skill>) => void;
  disabled: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
}) {
  const { t: uiText } = useI18n();
  const [active, setActive] = useState(""),
    [error, setError] = useState("");
  const files = skill.files ?? [],
    file = files.find((f) => f.path === active);
  return (
    <div className="space-y-3">
      <label className="block text-xs">{uiText("tasks:skillCategories")}<StudioSelect
          className={`${field} mt-2`}
          value={skill.category ?? "general"}
          onValueChange={(selectedValue) =>
            onChange({ category: selectedValue })
          }
        >
          {Object.entries(categories).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </StudioSelect>
      </label>
      <div className="flex justify-between gap-2 text-sm">
        <span>{uiText("tasks:supportingFilesLength40", { length: files.length })}</span>
        <label className="cursor-pointer text-primary">{uiText("tasks:addFile")}<input
            className="sr-only"
            aria-label={uiText("tasks:addSkillSupportFiles")}
            type="file"
            multiple
            disabled={disabled}
            onChange={async (e) => {
              const selected = Array.from(e.target.files ?? []);
              e.target.value = "";
              await run(async () => {
                setError("");
                try {
                  if (files.length + selected.length > 40)
                    throw new Error(uiText("tasks:upTo40SupportingFiles"));
                  const added: SkillFile[] = [];
                  for (const f of selected) {
                    if (f.size > 1000000)
                      throw new Error(uiText("tasks:aSingleFileCannotExceed1Mb"));
                    if (
                      f.name.toLowerCase() === "skill.md" ||
                      [...files, ...added].some(
                        (v) => v.path.toLowerCase() === f.name.toLowerCase(),
                      )
                    )
                      throw new Error(uiText("tasks:fileNameIsDuplicatedPleaseRenameTheFilesFirst"));
                    const bytes = new Uint8Array(await f.arrayBuffer());
                    let content: string,
                      encoding: SkillFile["encoding"] = "utf-8";
                    try {
                      content = new TextDecoder("utf-8", {
                        fatal: true,
                      }).decode(bytes);
                      if (content.includes("\0")) throw new Error();
                    } catch {
                      encoding = "base64";
                      content = btoa(
                        Array.from(bytes, (b) => String.fromCharCode(b)).join(
                          "",
                        ),
                      );
                    }
                    added.push({ path: f.name, content, encoding });
                  }
                  onChange({ files: [...files, ...added] });
                } catch (err) {
                  setError((err as Error).message);
                }
              });
            }}
          />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{uiText("tasks:includeTheReferenceFilePathInTheMainText")}</p>
      <div className="flex flex-wrap gap-2">
        {files.map((f) => (
          <button
            type="button"
            key={f.path}
            className={`rounded border px-2 py-1 text-xs ${active === f.path ? "border-primary" : "border-border"}`}
            onClick={() => setActive(f.path)}
          >
            {f.path}
          </button>
        ))}
      </div>
      {file && (
        <div className="space-y-2">
          <label className="block text-xs">{uiText("tasks:filePath")}<input
              aria-label={uiText("tasks:supportingFilePath")}
              className={field}
              value={file.path}
              onChange={(e) => {
                const path = e.target.value;
                onChange({
                  files: files.map((f) => (f === file ? { ...f, path } : f)),
                });
                setActive(path);
              }}
            />
          </label>
          {file.encoding === "utf-8" ? (
            <textarea
              aria-label={uiText("tasks:supportingFileContent")}
              className={`${field} min-h-40 font-mono`}
              value={file.content}
              onChange={(e) =>
                onChange({
                  files: files.map((f) =>
                    f === file ? { ...f, content: e.target.value } : f,
                  ),
                })
              }
            />
          ) : (
            <p className="text-xs">{uiText("tasks:binaryAttachmentRetainOriginalFileContent")}</p>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onChange({ files: files.filter((f) => f !== file) });
              setActive("");
            }}
          >{uiText("tasks:removeThisFile")}</Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export async function exportSkill(base: string, id: string) {
  const r = await fetchApi(`/api/v1${base}/skills/${id}/bundle`, {
    headers: { Authorization: `Bearer ${getToken() ?? ""}` },
  });
  if (!r.ok) throw new Error(uiText("tasks:theSkillPackageCouldNotBeDownloadedTryAgain"));
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = "skill-package.zip";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
