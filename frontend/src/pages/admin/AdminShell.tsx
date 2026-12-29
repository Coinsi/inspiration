import { useI18n } from "@/lib/i18n";
import { message as uiText, localizedData } from "@/lib/localization";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { NavLink, Navigate, Outlet, Link, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  BarChart3,
  Gauge,
  Inbox,
  Megaphone,
  Store,
  FolderSearch,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  Newspaper,
  LayoutDashboard,
  Server,
  Plug,
  Settings2,
  ShieldCheck,
  Users,
  Wallet,
  CreditCard,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { AccountHeaderActions } from "@/components/AccountMenu";
import { StandaloneAppearance } from "@/components/AppearanceControls";
import { useConfirm } from "@/components/ui/confirm";
import { AdminUnsavedContext } from "./navigation";
import { useAdminAccess } from "./access";
import { roles } from "./shared";
import "./admin.css";
import "./operations.css";
import "./overview.css";
import "./desk.css";

const getGroups = localizedData(
  () =>
    [
      {
        title: uiText("administration:deskOperations"),
        items: [
          ["/admin", uiText("shot.overview"), LayoutDashboard],
          ["/admin/trends", uiText("administration:ops.business"), BarChart3],
          ["/admin/users", uiText("administration:userManagement"), Users],
          ["/admin/projects", uiText("administration:projectReview"), FolderSearch],
        ],
      },
      {
        title: uiText("administration:deskProduction"),
        items: [
          ["/admin/tasks", uiText("nav.tasks"), Activity],
          ["/admin/cases", uiText("administration:ops.cases"), Inbox],
          ["/admin/channels", uiText("administration:ops.channels"), Gauge],
          ["/admin/models", uiText("models:manageModels"), Server],
        ],
      },
      {
        title: uiText("administration:deskFinance"),
        items: [
          ["/admin/billing", uiText("administration:paymentAndCredits"), CreditCard],
          ["/admin/quotas", uiText("administration:amountsAndCredits"), Wallet],
        ],
      },
      {
        title: uiText("administration:deskContent"),
        items: [
          ["/admin/website", uiText("administration:officialWebsiteContent"), BookOpen],
          ["/admin/announcements", uiText("account:notice.title"), Megaphone],
          ["/admin/creative", uiText("workbench:creative.admin"), Store],
          ["/admin/blog", uiText("administration:blogPost"), Newspaper],
        ],
      },
      {
        title: uiText("administration:deskSystem"),
        items: [
          ["/admin/system", uiText("administration:systemStatus"), Settings2],
          ["/admin/connections", uiText("account:drive.title"), Plug],
          ["/admin/audit", uiText("administration:operationRecord"), ShieldCheck],
        ],
      },
    ] as const,
);

export default function AdminShell() {
  const { t: uiText } = useI18n();
  const { me } = useAuth();
  const [dirty, setDirty] = useState(false);
  const confirm = useConfirm(),
    navigate = useNavigate();
  const [navOpen, setNavOpen] = useState(false);
  const navTrigger = useRef<HTMLButtonElement>(null);
  const { pathname } = useLocation();
  const { visible, role } = useAdminAccess();
  const groups = getGroups()
    .map(({ title, items }) => ({ title, items: items.filter(([path]) => visible(path)) }))
    .filter((group) => group.items.length);
  const visibleEntries = groups.flatMap((group) => group.items);
  const currentSection =
    visibleEntries.find(
      ([path]) => pathname === path || (path !== "/admin" && pathname.startsWith(path + "/")),
    )?.[1] ?? uiText("shot.overview");
  const navUsed = useRef(false);
  useEffect(() => {
    setNavOpen(false);
    if (navUsed.current) {
      document.getElementById("admin-content")?.focus({ preventScroll: true });
      navUsed.current = false;
    }
  }, [pathname]);
  const guard = async (e: MouseEvent) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>("a[href]");
    if (
      !dirty ||
      !link ||
      link.ownerDocument !== document ||
      link.target === "_blank" ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.button !== 0
    )
      return;
    const target = new URL(link.href);
    if (target.href === location.href) return;
    e.preventDefault();
    e.stopPropagation();
    if (
      !(await confirm({
        title: uiText("administration:leaveTheCurrentEditing"),
        message: uiText("administration:theChangesAreNotSavedYetIfYouLeave"),
        confirmText: uiText("administration:abandonModificationAndLeave"),
        danger: true,
      }))
    )
      return;
    setDirty(false);
    if (navOpen && link.closest("#admin-navigation")) navUsed.current = true;
    if (target.origin === location.origin) navigate(target.pathname + target.search + target.hash);
    else location.assign(target.href);
  };
  if (!me?.user.is_platform_admin)
    return (
      <main className="admin-denied">
        <StandaloneAppearance />
        <ShieldCheck size={36} />
        <h1>{uiText("administration:thisAreaIsForUseOnlyByPlatformAdministrators")}</h1>
        <p>{uiText("administration:theProjectAdministratorRoleDoesNotIncludePlatformManagement")}</p>
        <Link to="/projects">{uiText("administration:returnToTheCreationSpace")}</Link>
      </main>
    );
  if (
    !visibleEntries.some(
      ([path]) => pathname === path || (path !== "/admin" && pathname.startsWith(path + "/")),
    )
  )
    return <Navigate replace to={visibleEntries[0]?.[0] ?? "/projects"} />;
  return (
    <AdminUnsavedContext.Provider value={setDirty}>
      <a className="skip-link" href="#admin-content">
        {uiText("administration:jumpToContentManagement")}
      </a>
      <div
        className="admin-shell ops-shell"
        data-section={pathname.split("/")[2] || "overview"}
        onClickCapture={(e) => void guard(e)}
      >
        <aside
          className="admin-sidebar"
          onKeyDown={(event) => {
            if (event.key === "Escape" && navOpen) {
              setNavOpen(false);
              navTrigger.current?.focus();
            }
          }}
        >
          <div className="admin-sidebar-heading">
            <Link to="/admin" className="admin-brand">
              <ShieldCheck size={25} />
              <span>
                Inspiration<small>{uiText("administration:administration")}</small>
              </span>
            </Link>
            <button
              ref={navTrigger}
              className="admin-nav-toggle"
              type="button"
              aria-label={uiText("administration:manageNavigationCurrentlyInCurrentsection", {
                currentSection,
              })}
              aria-expanded={navOpen}
              aria-controls="admin-navigation"
              onClick={() => setNavOpen((open) => !open)}
            >
              {currentSection}
              <ChevronDown size={16} aria-hidden="true" />
            </button>
          </div>
          <nav
            id="admin-navigation"
            aria-label={uiText("administration:manageBackendNavigation")}
            data-open={navOpen}
          >
            {groups.map(({ title, items }) => (
              <section key={title}>
                <p className="admin-nav-group">{title}</p>
                {items.map(([path, label, Icon]) => (
                  <NavLink
                    key={path}
                    to={path}
                    end={path === "/admin"}
                    onClick={(event) => {
                      if (!navOpen || event.ctrlKey || event.metaKey || event.shiftKey) return;
                      if (pathname === path) {
                        setNavOpen(false);
                        navTrigger.current?.focus();
                      } else {
                        navUsed.current = true;
                      }
                    }}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>{label}</span>
                  </NavLink>
                ))}
              </section>
            ))}
          </nav>
          <div className="admin-sidebar-foot">
            <ShieldCheck size={16} aria-hidden="true" />
            <span className="admin-role">{roles[role]}</span>
          </div>
        </aside>
        <div className="admin-workspace">
          <header className="admin-topbar sticky-page-header">
            <span className="desk-console-path">
              <strong>{uiText("administration:platformAdmin")}</strong>
              <small>{currentSection}</small>
            </span>
            <div>
              <Link to="/projects" aria-label={uiText("administration:creativeWorkspace")}>
                <span className="hidden sm:inline">{uiText("administration:creativeWorkspace")}</span>
                <span className="sm:hidden">{uiText("administration:compactStudio")}</span>
                <ArrowUpRight size={15} aria-hidden />
              </Link>
              <Link to="/" aria-label={uiText("administration:visitTheOfficialWebsite")}>
                <span className="hidden sm:inline">{uiText("administration:visitTheOfficialWebsite")}</span>
                <span className="sm:hidden">{uiText("administration:compactSite")}</span>
                <ArrowUpRight size={15} aria-hidden />
              </Link>
              <AccountHeaderActions />
            </div>
          </header>
          <div
            className="admin-content"
            id="admin-content"
            role="region"
            aria-label={uiText("administration:manageContent")}
            tabIndex={-1}
          >
            <Outlet />
          </div>
        </div>
      </div>
    </AdminUnsavedContext.Provider>
  );
}
