import type { ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { Bookmark, Store } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import "./resource-library.css";

export function ResourceHeading({ children }: { children: ReactNode }) {
  const { projectId } = useParams();
  const { pathname } = useLocation();
  const { t } = useI18n();
  const root = "/projects/" + projectId;
  const skills = pathname.endsWith("/skills");
  return (
    <header className="pr-head">
      <div className="pr-top">
        <nav className="pr-tabs" aria-label={t("interface:resourceTabs")}>
          {(["prompts", "skills"] as const).map((name) => {
            const active = skills === (name === "skills");
            const label = t(name === "skills" ? "interface:skillShelf" : "interface:promptShelf");
            return (
              <Link key={name} to={root + "/" + name} aria-current={active ? "page" : undefined}>
                {active ? <h1 id={skills ? "knowledge-title" : undefined}>{label}</h1> : label}
              </Link>
            );
          })}
        </nav>
        <nav className="pr-shelves" aria-label={t("interface:resourceLinks")}>
          <Link to={"/creative?project=" + projectId}>
            <Store size={16} />
            {t("workbench:creative.market")}
          </Link>
          <Link to={"/creative?shelf=library&project=" + projectId}>
            <Bookmark size={16} />
            {t("workbench:creative.library")}
          </Link>
        </nav>
      </div>
      <div className="pr-intro">
        <p>{t(skills ? "interface:skillShelfHint" : "interface:promptShelfHint")}</p>
        <div className="pr-actions knowledge-create-actions">{children}</div>
      </div>
    </header>
  );
}
