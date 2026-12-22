import { Globe2, Quote, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { SearchFocus } from "./search-media";

export function SearchTurn({focus, titles = [], remove}: {
  focus?: SearchFocus | null; titles?: string[]; remove?: (index: number) => void;
}) {
  const { t } = useI18n();
  if (!focus && !titles.length) return null;
  function chip(title: string, index: number) {
    const Icon = index === -1 ? Globe2 : Quote;
    const label = <><Icon size={14}/><span>{title}</span></>;
    return remove ? <button key={index} type="button" title={title}
      aria-label={t("workbench:search.remove", { title })} onClick={()=>remove(index)}>
      {label}<X size={13}/>
    </button> : <span key={index} title={title}>{label}</span>;
  }
  return <span className="search-turn">{focus && chip(t("workbench:search." + focus), -1)}{titles.map(chip)}</span>;
}
