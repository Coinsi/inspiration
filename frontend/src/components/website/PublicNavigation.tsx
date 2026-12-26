import { ArrowRight, BookOpen, GalleryHorizontalEnd, Clapperboard, Download, Home, Images } from "lucide-react";
import { Link } from "react-router-dom";
import { useI18n } from "@/lib/i18n";
import { AppearanceControls } from "../AppearanceControls";
import { GitHubLink } from "./GitHubLink";
import "./portal.css";

export function PublicHeader({ brand, active, projectUrl, accountUrl, accountLabel, mainId, skipLabel, preview = false }: {
  brand: string;
  active: "home" | "blog" | "download" | "agents";
  projectUrl: string;
  accountUrl: string;
  accountLabel: string;
  mainId: string;
  skipLabel?: string;
  preview?: boolean;
}) {
  const { t: uiText } = useI18n();
  return <>
    <a className="portal-skip" href={`#${mainId}`}>{skipLabel ?? uiText("website:jumpToMainContent")}</a>
    <header className="portal-nav sticky-page-header" data-site-section="hero">
      <Link className="portal-brand" to="/"><Clapperboard size={25} /><span>{brand}</span></Link>
      <nav aria-label={uiText("website:globalNavigation")}>
        <Link to="/" aria-current={active === "home" ? "page" : undefined}><Home size={17} />{uiText("website:home")}</Link>
        <Link to="/for-agents" aria-current={active === "agents" ? "page" : undefined}><GalleryHorizontalEnd size={17} />{uiText("agents:creativeMethods")}</Link>
        <Link to={projectUrl}><Images size={17} />{uiText("website:allProjects")}</Link>
        <Link to="/blog" aria-current={active === "blog" ? "page" : undefined}><BookOpen size={17} />{uiText("website:blog")}</Link>
        <Link to="/download" aria-current={active === "download" ? "page" : undefined}><Download size={17} />{uiText("img.download")}</Link>
        <GitHubLink />
      </nav>
      <div className="portal-account">
        <Link to={accountUrl}>{accountLabel}<ArrowRight size={15} /></Link>
        <div className="contents" ref={node=>{if(node) node.inert = preview;}}><AppearanceControls /></div>
      </div>
    </header>
  </>;
}

export function PublicFooter({ brand, footer }: { brand: string; footer?: string }) {
  const { t: uiText } = useI18n();
  return <footer className="portal-footer portal-width" data-site-section="footer">
    <Link className="portal-brand" to="/"><Clapperboard size={22} />{brand}</Link>
    <p>{footer ?? uiText("website:forThoseWhoCreateWithDedicationLeaveASpace")}</p>
    <Link to="/for-agents">{uiText("agents:creativeMethods")}</Link>
    <Link to="/blog">{uiText("website:blog")}</Link>
    <Link to="/download">{uiText("website:clientDownload")}</Link>
    <GitHubLink />
    <small>© {new Date().getFullYear()} {brand}</small>
  </footer>;
}
