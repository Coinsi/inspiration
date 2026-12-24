import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { message } from "@/lib/localization";
import { SearchField } from "./ui/search-field";
import { SelectField } from "./ui/select-field";

export type Account = { id: string; username: string; display_name: string; email: string };
export type Audience = { mode: "all" | "internal" | "selected"; users: string[] };
export const everyone: Audience = { mode: "all", users: [] };

export function audienceLabel(value: Audience) {
  if (value.mode === "all") return message("models:accessAll");
  if (value.mode === "internal") return message("models:accessInternal");
  return value.users.length ? message("models:accessCount", { total: value.users.length }) : message("models:accessSelected");
}

export function ModelAudience({ value, users = [], onChange }: {
  value: Audience; users?: Account[]; onChange: (value: Audience) => void;
}) {
  const { t } = useI18n();
  const [known, setKnown] = useState(() => new Map(users.map(u => [u.id, u])));
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), 280);
    return () => window.clearTimeout(timer);
  }, [search]);
  const people = useQuery({
    queryKey: ["admin", "model-audience", term],
    queryFn: ({ signal }) => api.get<{ items: Account[] }>(
      "/admin/users?" + new URLSearchParams({ search: term, status: "active", limit: "12" }), { signal },
    ),
    enabled: value.mode === "selected" && term.length > 0,
    gcTime: 0,
  });
  function remove(id: string) {
    onChange({ mode: "selected", users: value.users.filter(k => k !== id) });
  }
  return <div className="model-audience">
    <div className="model-audience-choice">
      <span>{t("models:audienceTitle")}</span>
      <SelectField label={t("models:audienceTitle")} value={value.mode}
        onChange={mode => onChange({ mode: mode as Audience["mode"], users: [] })}
        options={[
          { value: "all", label: t("models:accessAll") },
          { value: "internal", label: t("models:accessInternal") },
          { value: "selected", label: t("models:accessSelected") },
        ]} />
    </div>
    {value.mode === "selected" && <>
      <div className="model-audience-people">{value.users.map(id => {
        const person = known.get(id);
        return <button type="button" key={id} onClick={() => remove(id)}
          title={person?.email}>{person?.email || person?.username || t("models:accountUnavailable")} <X size={14} /></button>;
      })}</div>
      <SearchField value={search} onValueChange={setSearch} placeholder={t("models:findAccount")}
        label={t("models:findAccount")} maxLength={254} />
      {people.error && <p role="alert">{people.error.message}</p>}
      {term && term === search.trim() && <div className="model-audience-results">
        {people.data?.items.map(person => {
          const has = value.users.includes(person.id);
          return <button type="button" key={person.id} aria-pressed={has}
            disabled={!has && value.users.length >= 500} onClick={() => {
              if (has) return remove(person.id);
              setKnown(prev => new Map(prev).set(person.id, person));
              onChange({ mode: "selected", users: [...value.users, person.id] });
            }}>
            <span>{person.display_name || person.username}<small>{person.email}</small></span>
            {has && <Check size={16} />}
          </button>;
        })}
        {people.data?.items.length === 0 && <p>{t("models:noAccounts")}</p>}
        {people.isLoading && <p role="status">{t("models:loadingDirectory")}</p>}
      </div>}
    </>}
  </div>;
}
