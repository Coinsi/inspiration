import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { Link, Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigationType } from "react-router-dom";
const AppShell = lazy(() => import("@/components/AppShell"));
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { StandaloneAppearance } from "@/components/AppearanceControls";
import { useMobileViewport } from "@/lib/useMobileViewport";
const Login = lazy(() => import("@/pages/Login"));
const GoogleAuthComplete = lazy(() => import("@/pages/GoogleAuthComplete"));
const Projects = lazy(() => import("@/pages/Projects"));
const Creative = lazy(() => import("@/pages/Creative"));
const CreativeLink = lazy(() => import("@/pages/Creative").then(m => ({default: m.CreativeLink})));
const Landing = lazy(() => import("@/pages/Landing"));
const ClientAuthorization = lazy(() => import("@/pages/ClientAuthorization"));
const AgentConsent = lazy(() => import("@/pages/AgentConsent"));
const ForAgents = lazy(() => import("@/pages/ForAgents"));
const MethodWorkspace = lazy(() => import("@/pages/MethodWorkspace"));
const Download = lazy(() => import("@/pages/Download"));
const Billing = lazy(() => import("@/pages/Billing"));
const ModelAdmin = lazy(() => import("@/pages/ModelAdmin"));
const WebsiteAdmin = lazy(() => import("@/pages/WebsiteAdmin"));
const Blog = lazy(() => import("@/pages/Blog"));
const BlogArticle = lazy(() => import("@/pages/BlogArticle"));
const BlogAdmin = lazy(() => import("@/pages/BlogAdmin"));
const AdminShell = lazy(() => import("@/pages/admin/AdminShell"));
const AdminOverview = lazy(() => import("@/pages/admin/Overview"));
const AdminUsers = lazy(() => import("@/pages/admin/Users"));
const AdminTasks = lazy(() => import("@/pages/admin/Tasks"));
const AdminCases = lazy(() => import("@/pages/admin/Cases"));
const AdminAnnouncements = lazy(() => import("@/pages/admin/Announcements"));
const AdminChannels = lazy(() => import("@/pages/admin/Channels"));
const AdminTrends = lazy(() => import("@/pages/admin/Trends"));
const AdminProjects = lazy(() => import("@/pages/admin/Projects"));
const AdminQuotas = lazy(() => import("@/pages/admin/Quotas"));
const AdminSystem = lazy(() => import("@/pages/admin/System"));
const AdminAudit = lazy(() => import("@/pages/admin/Audit"));
const AdminBilling = lazy(() => import("@/pages/admin/Billing"));
const AdminConnections = lazy(() => import("@/pages/admin/Connections"));

const AssetDetail = lazy(() => import("@/pages/AssetDetail"));
const Assets = lazy(() => import("@/pages/Assets"));
const Skills = lazy(() => import("@/pages/Skills"));
const Agent = lazy(() => import("@/pages/Agent"));
const Canvas = lazy(() => import("@/pages/Canvas"));
const Director = lazy(() => import("@/pages/Director"));
const Evidence = lazy(() => import("@/pages/Evidence"));
const Transcriptions = lazy(() => import("@/pages/Transcriptions"));
const Works = lazy(() => import("@/pages/Works"));
const Cuts = lazy(() => import("@/pages/Cuts"));
const Narrative = lazy(() => import("@/pages/Narrative"));
const ProjectMembers = lazy(() => import("@/pages/ProjectMembers"));
const Prompts = lazy(() => import("@/pages/Prompts"));
const ScriptEditor = lazy(() => import("@/pages/ScriptEditor"));
const Scripts = lazy(() => import("@/pages/Scripts"));
const AssetImport = lazy(() => import("@/pages/AssetImport"));
const Settings = lazy(() => import("@/pages/Settings"));
const Shots = lazy(() => import("@/pages/Shots"));
const StoryBible = lazy(() => import("@/pages/StoryBible"));
const Storyboard = lazy(() => import("@/pages/Storyboard"));
const ScriptOverview = lazy(() => import("@/pages/ScriptOverview"));
const Trash = lazy(() => import("@/pages/Trash"));
const Workbench = lazy(() => import("@/pages/Workbench"));
const Tasks = lazy(() => import("@/pages/Tasks"));
const Materials = lazy(() => import("@/pages/Materials"));
const MediaLibrary = lazy(() => import("@/pages/MediaLibrary"));
const GeneratedLibrary = lazy(() => import("@/pages/GeneratedLibrary"));

function LoadingPage() {
  return <><StandaloneAppearance /><WorkspaceLoading /></>;
}

function AuthLayout() {
  const { t } = useI18n();
  const callback = useMatch("/auth/google/complete");
  return <>
    <StandaloneAppearance>
      {!callback && <Link to="/" className="login-home-link">{t("login.home")}</Link>}
    </StandaloneAppearance>
    <Suspense fallback={<WorkspaceLoading />}>
      <Outlet />
    </Suspense>
  </>;
}

function Protected() {
  const { me, loading, restoreFailed, refresh } = useAuth();
  const { t } = useI18n();
  const [retrying, setRetrying] = useState(false);
  const location = useLocation();
  if (loading) return <LoadingPage />;
  if (!me && restoreFailed) {
    return <main className="grid min-h-dvh place-items-center p-6">
      <section className="max-w-sm space-y-4 text-center">
        <p role="alert">{t("core:restoreSessionFailed")}</p>
        <Button disabled={retrying} onClick={() => {
          setRetrying(true);
          void refresh().finally(() => setRetrying(false));
        }}>{t("common:retry")}</Button>
      </section>
    </main>;
  }
  if (!me)
    return (
      <Navigate
        to={`/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`}
        replace
      />
    );
  return <Outlet />;
}

export default function App() {
  useMobileViewport();
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();
  const previousPath = useRef(pathname);
  useLayoutEffect(() => {
    const changed = pathname !== previousPath.current;
    previousPath.current = pathname;
    if (!changed || navigationType === "POP" || hash) return;
    window.scrollTo({ top: 0, behavior: "instant" });
    // Electron scrolls the web root below its native title bar.
    document.getElementById("root")?.scrollTo({ top: 0, behavior: "instant" });
  }, [pathname, hash, navigationType]);
  return (
    <Suspense fallback={<LoadingPage />}>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/for-agents/:slug?" element={<ForAgents />} />
        <Route path="/download" element={<Download />} />
        <Route path="/creative/link" element={<CreativeLink />} />
        <Route path="/blog" element={<Blog />} />
        <Route path="/blog/:slug" element={<BlogArticle />} />
        <Route element={<AuthLayout />}>
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Login />} />
          <Route path="/auth/google/complete" element={<GoogleAuthComplete />} />
        </Route>
        <Route element={<Protected />}>
          <Route path="/admin" element={<AdminShell />}>
            <Route index element={<AdminOverview />} />
            <Route path="users" element={<AdminUsers />} />
            <Route path="models" element={<ModelAdmin />} />
            <Route path="tasks" element={<AdminTasks />} />
            <Route path="agents" element={<AdminTasks agents />} />
            <Route path="cases" element={<AdminCases />} />
            <Route path="announcements" element={<AdminAnnouncements />} />
            <Route path="creative" element={<Creative admin />} />
            <Route path="channels" element={<AdminChannels />} />
            <Route path="trends" element={<AdminTrends />} />
            <Route path="projects" element={<AdminProjects />} />
            <Route path="quotas" element={<AdminQuotas />} />
            <Route path="billing" element={<AdminBilling />} />
            <Route path="connections" element={<AdminConnections />} />
            <Route path="system" element={<AdminSystem />} />
            <Route path="audit" element={<AdminAudit />} />
            <Route path="website" element={<WebsiteAdmin />} />
            <Route path="blog" element={<BlogAdmin />} />
            <Route path="blog/:postId" element={<BlogAdmin />} />
          </Route>
          <Route path="/projects" element={<Projects />} />
          <Route path="/creative" element={<Creative />} />
          <Route path="/oauth/consent" element={<ClientAuthorization consent />} />
          <Route path="/account/connections" element={<ClientAuthorization />} />
          <Route path="/projects/:projectId/agent-consent" element={<AgentConsent />} />
          <Route path="/billing" element={<Billing />} />
          <Route path="/projects/:projectId" element={<AppShell />}>
            <Route index element={<Navigate to="workbench" replace />} />
            <Route path="workbench" element={<Workbench />} />
            <Route path="narrative" element={<Narrative />} />
            <Route path="bible" element={<StoryBible />} />
            <Route path="scripts" element={<Scripts />} />
            <Route path="scripts/:scriptId" element={<ScriptEditor />} />
            <Route path="assets" element={<Assets />} />
            <Route path="materials" element={<Materials />} />
            <Route path="library" element={<MediaLibrary />} />
            <Route path="generated" element={<GeneratedLibrary />} />
            <Route path="assets/import" element={<AssetImport />} />
            <Route path="assets/trash" element={<Trash />} />
            <Route path="assets/:assetId" element={<AssetDetail />} />
            <Route path="shots" element={<Shots />} />
            <Route path="storyboard" element={<Storyboard />} />
            <Route path="script-overview" element={<ScriptOverview />} />
            <Route path="prompts" element={<Prompts />} />
            <Route path="methods/:slug" element={<MethodWorkspace />} />
            <Route path="skills" element={<Skills />} />
            <Route path="director" element={<Director />} />
            <Route path="evidence" element={<Evidence />} />
            <Route path="transcriptions" element={<Transcriptions />} />
            <Route path="agent" element={<Agent />} />
            <Route path="canvas" element={<Canvas />} />
            <Route path="works" element={<Works />} />
            <Route path="works/:workId" element={<Works />} />
            <Route path="cuts" element={<Cuts />} />
            <Route path="tasks" element={<Tasks />} />
            <Route path="members" element={<ProjectMembers />} />
            <Route path="settings" element={<Settings />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/projects" replace />} />
      </Routes>
    </Suspense>
  );
}
