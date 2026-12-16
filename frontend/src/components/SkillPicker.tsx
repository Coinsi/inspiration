import { useI18n } from "@/lib/i18n";

import { SearchField } from "@/components/ui/search-field";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { SkillCard, SkillUse } from "@/lib/skills";
import { Button } from "@/components/ui/button";
import { PersonalPicker } from "./PersonalPicker";

export default function SkillPicker({
  projectId,
  value,
  onChange,
  disabled = false,
  max = 4,
}: {
  projectId: string;
  value: SkillUse[];
  onChange: (skills: SkillUse[]) => void;
  disabled?: boolean;
  max?: number;
}) {
  const { t: uiText } = useI18n();
  const [personal,setPersonal]=useState(false);
  const [open, setOpen] = useState(false),
    [q, setQ] = useState(""),
    [offset, setOffset] = useState(0);
  const list = useQuery({
    queryKey: ["skills", projectId, "picker", q, offset],
    queryFn: () =>
      api.get<{ items: SkillCard[]; total: number }>(
        `/projects/${projectId}/skills/catalog?q=${encodeURIComponent(q)}&offset=${offset}`,
      ),
    enabled: open && !personal,
  });
  return (
    <div className="space-y-2 text-xs" data-testid="skill-picker">
      <button
        type="button"
        className="text-muted-foreground hover:text-foreground"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >{uiText("tasks:creativitySkills")}{" "}
        {value.length ? uiText("tasks:selectedLengthMax", { length: value.length, max }) : uiText("tasks:addAsNeeded")}{" "}
        {open ? uiText("common:close") : "+"}
      </button>
      {!!value.length && (
        <div className="flex flex-wrap gap-2">
          {value.map((s) => (
            <button
              type="button"
              key={s.id}
              disabled={disabled}
              className="rounded-full border border-border px-2 py-1"
              onClick={() => onChange(value.filter((v) => v.id !== s.id))}
              aria-label={uiText("tasks:removeSkillValue", { value: s.name ?? s.id })}
            >
              {s.name ?? uiText("tasks:skills")} · v{s.revision} ×
            </button>
          ))}
        </div>
      )}
      {open && (
        <div className="rounded-lg border border-border bg-background p-3 space-y-2">
          <div className="flex gap-2">
            <Button type="button" size="sm" variant={personal?"ghost":"outline"} onClick={()=>setPersonal(false)}>{uiText("workbench:creative.project")}</Button>
            <Button type="button" size="sm" variant={personal?"outline":"ghost"} onClick={()=>setPersonal(true)}>{uiText("workbench:creative.library")}</Button>
          </div>
          {personal?<PersonalPicker projectId={projectId} skills checked={value.map(s=>s.id)} disabled={disabled}
            onPick={s=>{
              if(value.some(v=>v.id===s.id))onChange(value.filter(v=>v.id!==s.id));
              else if(value.length<max)onChange([...value,{id:s.id,revision:s.revision,name:s.title}]);
            }}/> : <>
          <SearchField
            className="w-full"
            label={uiText("tasks:searchCreationSkills")}
            placeholder={uiText("tasks:searchForSkillsRelatedToThisProject")}
            value={q}
            disabled={disabled}
            maxLength={200}
            onValueChange={(value) => {
              setQ(value);
              setOffset(0);
            }}
          />
          <p className="text-muted-foreground">{uiText("tasks:theSelectedVersionIsUsedForThisCreationWith", { max })}</p>
          {list.isLoading && <p>{uiText("tasks:loading")}</p>}
          {list.error && (
            <p role="alert">
              {list.error.message}
              <button type="button" onClick={() => void list.refetch()}>
                {" "}{uiText("common:retry")}</button>
            </p>
          )}
          {list.data?.items.map((s) => (
            <label key={s.id} className="flex gap-2 py-1">
              <input
                type="checkbox"
                disabled={
                  disabled ||
                  (value.length >= max && !value.some((v) => v.id === s.id))
                }
                checked={value.some((v) => v.id === s.id)}
                onChange={(e) =>
                  onChange(
                    e.target.checked
                      ? [
                          ...value,
                          { id: s.id!, revision: s.revision!, name: s.name },
                        ]
                      : value.filter((v) => v.id !== s.id),
                  )
                }
              />
              <span>
                {s.name}{" "}
                <span className="text-muted-foreground">
                  v{s.revision} · {s.description}
                </span>
              </span>
            </label>
          ))}
          {list.data?.total === 0 && (
            <p>{uiText("tasks:noMatchingSkillsFoundPleaseCreateOrImportFromThe")}</p>
          )}
          {!!list.data && list.data.total > 24 && (
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!offset}
                onClick={() => setOffset(offset - 24)}
              >{uiText("common:previous")}</Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={offset + 24 >= list.data.total}
                onClick={() => setOffset(offset + 24)}
              >{uiText("common:next")}</Button>
            </div>
          )}
          </>}
        </div>
      )}
    </div>
  );
}
