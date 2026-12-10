import { useI18n } from "@/lib/i18n";

import { Github, ArrowUpRight } from "lucide-react";

export function GitHubLink({ onClick }: { onClick?: () => void }) {
  const { t: uiText } = useI18n();
  return (
    <a
      className="site-github-link"
      href="https://github.com/Coinsi/inspiration"
      target="_blank"
      rel="noopener noreferrer"
      aria-label={uiText("website:githubProjectRepositoryNewTabOpen")}
      onClick={onClick}
    >
      <Github size={15} aria-hidden="true" />
      GitHub
      <ArrowUpRight size={12} aria-hidden="true" />
    </a>
  );
}
