import { ArrowRight, BookOpen, Bot, Clapperboard, Download, Home, Images, Moon, Sun } from "lucide-react";
import { Link } from "react-router-dom";
import { useTheme } from "@/lib/theme";
import { GitHubLink } from "./GitHubLink";
import "./portal.css";

export function PublicHeader({ brand, active, projectUrl, accountUrl, accountLabel, mainId, skipLabel = "跳到主要内容" }: {
  brand: string;
  active: "home" | "blog" | "download" | "agents";
  projectUrl: string;
  accountUrl: string;
  accountLabel: string;
  mainId: string;
  skipLabel?: string;
}) {
  const { theme, toggle } = useTheme();
  return <>
    <a className="portal-skip" href={`#${mainId}`}>{skipLabel}</a>
    <header className="portal-nav">
      <Link className="portal-brand" to="/"><Clapperboard size={25} />{brand}</Link>
      <nav aria-label="全局导航">
        <Link to="/" aria-current={active === "home" ? "page" : undefined}><Home size={17} />首页</Link>
        <Link to="/for-agents" aria-current={active === "agents" ? "page" : undefined}><Bot size={17} />For Agents</Link>
        <Link to={projectUrl}><Images size={17} />项目</Link>
        <Link to="/blog" aria-current={active === "blog" ? "page" : undefined}><BookOpen size={17} />博客</Link>
        <Link to="/download" aria-current={active === "download" ? "page" : undefined}><Download size={17} />下载</Link>
        <GitHubLink />
      </nav>
      <div className="portal-account">
        <button type="button" onClick={toggle} aria-label={theme === "dark" ? "切换浅色" : "切换深色"}>{theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}</button>
        <Link to={accountUrl}>{accountLabel}<ArrowRight size={15} /></Link>
      </div>
    </header>
  </>;
}

export function PublicFooter({ brand, footer }: { brand: string; footer?: string }) {
  return <footer className="portal-footer portal-width">
    <Link className="portal-brand" to="/"><Clapperboard size={22} />{brand}</Link>
    <p>{footer ?? "为认真创作的人，留一个让灵感生长的地方。"}</p>
    <Link to="/for-agents">For Agents</Link>
    <Link to="/blog">博客</Link>
    <Link to="/download">客户端下载</Link>
    <GitHubLink />
    <small>© {new Date().getFullYear()} {brand}</small>
  </footer>;
}
