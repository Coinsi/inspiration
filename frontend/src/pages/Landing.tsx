import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { PortalHome } from "@/components/website/PortalHome";
import type { SiteContent } from "@/components/website/types";

export default function Landing() {
  const { me } = useAuth();
  const site = useQuery({
    queryKey: ["public-website"],
    queryFn: () =>
      api.get<{
        revision: number;
        content: SiteContent;
        media_types: Record<string, string>;
      }>("/website"),
    staleTime: 0,
  });
  useEffect(() => {
    const title = document.title;
    if (site.data)
      document.title = `${site.data.content.brand} · 让灵感成为作品`;
    return () => {
      document.title = title;
    };
  }, [site.data]);
  if (!site.data)
    return (
      <main className="portal-status">
        {site.isLoading ? <p role="status">正在加载官网…</p> : <>
          <h1 role="alert">官网内容暂时无法加载</h1>
          <div>
            <Button disabled={site.isFetching} onClick={() => void site.refetch()}>
              {site.isFetching ? "正在重试…" : "重新加载"}
            </Button>
            <Link to={me ? "/projects" : "/login"}>进入工作台</Link>
          </div>
        </>}
      </main>
    );
  return (
    <PortalHome
      content={site.data.content}
      mediaTypes={site.data.media_types}
      authenticated={!!me}
    />
  );
}
