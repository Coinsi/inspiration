import { setPageTitle, message as uiText } from "@/lib/localization";
import { useI18n } from "@/lib/i18n";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { PortalHome } from "@/components/website/PortalHome";
import { StandaloneAppearance } from "@/components/AppearanceControls";
import type { SiteContent } from "@/components/website/types";

export default function Landing() {
  const { lang } = useI18n();
  const { me } = useAuth();
  const site = useQuery({
    queryKey: ["public-website", lang],
    queryFn: () =>
      api.get<{
        revision: number;
        content: SiteContent;
        media_types: Record<string, string>;
      }>("/website"),
    staleTime: 0,
  });
  useEffect(() => {
    if (site.data)
      return setPageTitle(uiText("website:brandLetInspirationBeYourArt", { brand: site.data.content.brand }));
  }, [site.data, lang]);
  if (!site.data)
    return (
      <main className="portal-status">
        <StandaloneAppearance />
        {site.isLoading ? <p role="status">{uiText("website:loadingOfficialWebsite")}</p> : <>
          <h1 role="alert">{uiText("website:theSiteContentCouldNotBeLoaded")}</h1>
          <div>
            <Button disabled={site.isFetching} onClick={() => void site.refetch()}>
              {site.isFetching ? uiText("website:retrying") : uiText("common:retryClipdetails")}
            </Button>
            <Link to={me ? "/projects" : "/login"}>{uiText("website:enterYourStudio")}</Link>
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
