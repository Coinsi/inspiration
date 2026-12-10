import { useI18n } from "@/lib/i18n";
import { setPageTitle, message as uiText, formatLocale } from "@/lib/localization";
import { useEffect } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight, Download as DownloadIcon, Laptop, Monitor, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { DESKTOP_RELEASES_URL, getDesktopRelease, type DesktopRelease } from "@/lib/desktop-releases";
import { PublicHeader, PublicFooter } from "@/components/website/PublicNavigation";
import "@/components/website/portal.css";
import "@/components/website/download.css";

const platforms = [
  { id: "windows-x64", name: "Windows", get architecture() { return uiText("website:label64BitX64"); }, get description() { return uiText("website:suitableForIntelOrAmdProcessors"); }, get label() { return uiText("website:downloadTheWindowsVersion"); }, icon: Monitor },
  { id: "mac-arm64", name: "Mac", architecture: "Apple Silicon", get description() { return uiText("website:suitableForMacsEquippedWithTheAppleMSeries"); }, get label() { return uiText("website:downloadTheAppleSiliconVersion"); }, icon: Laptop },
  { id: "mac-x64", name: "Mac", architecture: "Intel", get description() { return uiText("website:suitableForMacsWithIntelProcessors"); }, get label() { return uiText("website:downloadIntelVersion"); }, icon: Laptop },
] satisfies { id: keyof DesktopRelease["assets"]; name: string; architecture: string; description: string; label: string; icon: typeof Monitor }[];

function fileSize(bytes: number) {
  return bytes > 0 ? `${(bytes / 1024 / 1024).toLocaleString(formatLocale(), { maximumFractionDigits: 1 })} MB` : null;
}

export default function Download() {
  const displayLanguage = useI18n().lang;
  const { me } = useAuth();
  const website = useQuery({
    queryKey: ["public-website"],
    queryFn: () => api.get<{ content: { brand: string; footer: string } }>("/website"),
  });
  const release = useQuery({
    queryKey: ["desktop-release"],
    queryFn: ({ signal }) => getDesktopRelease(signal),
    retry: false,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const brand = website.data?.content.brand || "Inspiration";
  const destination = me ? "/projects" : "/login?next=%2Fprojects";
  const releaseUrl = release.data?.releaseUrl || DESKTOP_RELEASES_URL;
  const missingAssets = release.data && platforms.some(({ id }) => !release.data?.assets[id]);
  useEffect(() => {
    return setPageTitle(uiText("website:clientDownloadBrand", { brand }));
  }, [brand, displayLanguage]);

  return <div className="portal-home download-page">
    <PublicHeader brand={brand} active="download" projectUrl={destination} accountUrl={me ? "/projects" : "/login"}
      accountLabel={me ? uiText("website:enterYourStudio") : uiText("website:registerLogin")} mainId="download-options" skipLabel={uiText("website:jumpToDownloadOptions")} />
    <main className="download-main portal-width">
      <header className="download-heading">
        <div className="download-intro">
          <h1>{uiText("website:downloadInspiration")}<span>{uiText("website:desktopVersion")}</span></h1>
          <p>{uiText("website:placeTheCreativeWorkspaceOnYourDesktopLogInWith")}</p>
          <Link className="download-text-link" to={destination}>{uiText("website:openTheWebVersion")}<ArrowRight size={15} /></Link>
        </div>
        <div className="download-product-preview">
          <img src="/images/desktop-editing.webp" width="920" height="561" alt={uiText("website:inspirationInTheEditingWorkspaceHandlingShotMaterialsPreviewing")} />
        </div>
      </header>
      <section id="download-options" aria-labelledby="download-options-title" className="download-options" tabIndex={-1}>
        <div className="download-section-heading">
          <h2 id="download-options-title">{uiText("website:selectYourComputer")}</h2>
          {release.data && <a className="download-text-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">{uiText("website:vVersionVersionDescription", { version: release.data.version })}<ArrowUpRight size={15} /></a>}
        </div>
        <div className="download-release-status" role="status" aria-live="polite">
          {release.isPending ? <p>{uiText("website:obtainingTheLatestVersion")}</p> : release.isError ? <>
            <p>{uiText("website:unfortunatelyItSCurrentlyNotPossibleToObtainThe")}</p>
            <button className="download-retry" onClick={() => void release.refetch()} disabled={release.isFetching}><RefreshCw size={14} />{release.isFetching ? uiText("website:retrying") : uiText("common:retry")}</button>
          </> : !release.data ? <p>{uiText("website:theOfficialInstallationPackageHasNotBeenReleasedYet")}</p> : missingAssets ? <p>{uiText("website:someInstallationPackagesAreNotYetAvailableYouCan")}</p> : <p>{uiText("website:theInstallationPackageComesFromTheInspirationOfficialGithubRelease")}</p>}
          {!release.isPending && (!release.data || missingAssets) && <a className="download-text-link" href={releaseUrl} target="_blank" rel="noopener noreferrer">{uiText("website:viewTheInstallationPackageOnGithub")}<ArrowUpRight size={15} /></a>}
        </div>
        <div className="download-platforms">
          {platforms.map(({ id, name, architecture, description, label, icon: Icon }) => {
            const asset = release.data?.assets[id];
            return <article className="download-platform" key={id} aria-labelledby={`${id}-title`}>
              <Icon className="download-platform-icon" size={30} strokeWidth={1.4} aria-hidden="true" />
              <h3 id={`${id}-title`}>{name}<span>{architecture}</span></h3>
              <p>{description}</p>
              <div className="download-platform-action">
                {asset ? <a className="download-button" href={asset.url} target="_blank" rel="noopener noreferrer"><DownloadIcon size={17} />{label}</a> : <button className="download-button" disabled>{release.isPending ? uiText("website:obtainingTheInstallationPackage") : !release.data && !release.isError ? uiText("website:unpublished") : uiText("website:downloadUnavailable")}</button>}
                {asset && <span className="download-file-meta">{[id === "windows-x64" ? uiText("website:exeInstallationPackage") : uiText("website:dmgInstallationPackage"), fileSize(asset.size)].filter(Boolean).join(" · ")}</span>}
              </div>
            </article>;
          })}
        </div>
        <div className="download-fallback">
          <p>{uiText("website:isTheDownloadNotStartedOrDoYouWant")}</p>
          <a className="download-text-link" href={DESKTOP_RELEASES_URL} target="_blank" rel="noopener noreferrer">{uiText("website:goToGithubToDownload")}<ArrowUpRight size={16} /></a>
        </div>
      </section>
      <section className="download-help" aria-labelledby="download-help-title">
        <h2 id="download-help-title">{uiText("website:beforeYouStart")}</h2>
        <div>
          <article><h3>{uiText("website:whichVersionOfMacShouldIChoose")}</h3><p>{uiText("website:openTheAboutThisDeviceMenuInTheApple")}</p></article>
          <article><h3>{uiText("website:youCanContinueToUseTheWebVersion")}</h3><p>{uiText("website:theDesktopVersionRequiresAnInternetConnectionToFunction")}</p></article>
          <article className="download-install-note"><h3>{uiText("website:systemPromptsDuringInstallation")}</h3><p>{uiText("website:theCurrentWindowsInstallationPackageHasNotBeenSigned")}</p></article>
        </div>
      </section>
    </main>
    <PublicFooter brand={brand} footer={website.data?.content.footer} />
  </div>;
}
