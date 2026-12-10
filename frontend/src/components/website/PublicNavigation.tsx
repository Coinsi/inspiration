import { useI18n } from "@/lib/i18n";

import { LanguageSelect } from "../ui/language-select";
import { ArrowRight, BookOpen, Clapperboard, Download, Home, Images, Moon, Sun } from "lucide-react";
import { Link } from "react-router-dom";
import { useTheme } from "@/lib/theme";
import { GitHubLink } from "./GitHubLink";
import "./portal.css";

export function PublicHeader({ brand, active, projectUrl, accountUrl, accountLabel, mainId, skipLabel }: {
  brand: string;
  active: "home" | "blog" | "download";
  projectUrl: string;
  accountUrl: string;
  accountLabel: string;
  mainId: string;
  skipLabel?: string;
}) {
  const { t: uiText } = useI18n();
  const { theme, toggle } = useTheme();
  return <>
    <a className="portal-skip" href={`#${mainId}`}>{skipLabel ?? uiText("website:jumpToMainContent")}</a>
    <header className="portal-nav">
      <Link className="portal-brand" to="/"><Clapperboard size={25} />{brand}</Link>
      <nav aria-label={uiText("website:globalNavigation")}>
        <Link to="/" aria-current={active === "home" ? "page" : undefined}><Home size={17} />{uiText("website:home")}</Link>
        <Link to={projectUrl}><Images size={17} />{uiText("website:allProjects")}</Link>
        <Link to="/blog" aria-current={active === "blog" ? "page" : undefined}><BookOpen size={17} />{uiText("website:blog")}</Link>
        <Link to="/download" aria-current={active === "download" ? "page" : undefined}><Download size={17} />{uiText("img.download")}</Link>
        <GitHubLink />
      </nav>
      <div className="portal-account">
        <LanguageSelect />
        <button type="button" onClick={toggle} aria-label={theme === "dark" ? uiText("website:switchToLightColor") : uiText("website:switchToDarkMode")}>{theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}</button>
        <Link to={accountUrl}>{accountLabel}<ArrowRight size={15} /></Link>
      </div>
    </header>
  </>;
}

export function PublicFooter({ brand, footer }: { brand: string; footer?: string }) {
  const { t: uiText } = useI18n();
  return <footer className="portal-footer portal-width">
    <Link className="portal-brand" to="/"><Clapperboard size={22} />{brand}</Link>
    <p>{footer ?? uiText("website:forThoseWhoCreateWithDedicationLeaveASpace")}</p>
    <Link to="/blog">{uiText("website:blog")}</Link>
    <Link to="/download">{uiText("website:clientDownload")}</Link>
    <GitHubLink />
    <small>© {new Date().getFullYear()} {brand}</small>
  </footer>;
}
