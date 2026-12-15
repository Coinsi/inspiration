
import { Languages, LogOut, UserRound, ChevronDown, Coins, Globe2, ShieldCheck } from "lucide-react";
import { Link, useMatch, useSearchParams } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { isGeneratedUsername } from "@/lib/username";
import { Avatar } from "@/components/ui/avatar";
import { AnnouncementBell } from "@/components/Announcements";
import { AccountSettings } from "@/components/AccountSettings";
import { AppearanceControls } from "@/components/AppearanceControls";
import { HeaderMenu, HeaderMenuItem } from "@/components/ui/header-menu";

export function AccountHeaderActions({ showAppearance = true }: { showAppearance?: boolean }) {
  return <div className="account-header-actions">
    <AnnouncementBell />
    {showAppearance && <AppearanceControls />}
    <AccountMenu />
  </div>;
}

export function AccountMenu() {
  const { me, logout, logoutError } = useAuth();
  const { t: uiText } = useI18n();

  const username = me?.user.username;
  const projectId = useMatch("/projects/:projectId/*")?.params.projectId;
  const billingSearch = new URLSearchParams({ section: "memberships" });
  if (projectId) billingSearch.set("project", projectId);
  const [params, setParams] = useSearchParams();
  const panel = params.get("account");
  const show = (value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set("account", value);
    else next.delete("account");
    setParams(next, { replace: true });
  };
  return (
    <>
      {logoutError && (
        <p role="alert" className="text-xs text-danger max-w-64">
          {logoutError}
        </p>
      )}
      <HeaderMenu
        className="shrink-0"
        triggerClassName="rounded-full h-9 md:h-9 px-1 sm:px-2"
        label={uiText("account:accountMenu")}
        trigger={
          <>
            <Avatar
              src={me?.user.avatar_data}
              name={me?.user.display_name}
              size={28}
            />
            <ChevronDown size={12} className="hidden sm:block" />
          </>
        }
      >
        <div className="px-3 py-3 border-b mb-1 min-w-0">
          <p className="truncate text-sm font-medium">
            {me?.user.display_name}
          </p>
          {username && !isGeneratedUsername(username) && (
            <p className="truncate mt-1 text-xs text-muted-foreground">@{username}</p>
          )}
        </div>
        <HeaderMenuItem>
          <button onClick={() => show("profile")}>
            <UserRound size={16} />
            {uiText("account:personalSettings")}
          </button>
        </HeaderMenuItem>
        <HeaderMenuItem>
          <button onClick={() => show("preferences")}>
            <Languages size={16} />
            {uiText("account:appearanceLanguage")}
          </button>
        </HeaderMenuItem>
        <HeaderMenuItem>
          <Link to={`/billing?${billingSearch}`}>
            <Coins size={16} />
            {uiText("account:pointsBilling")}
          </Link>
        </HeaderMenuItem>
        {me?.user.is_platform_admin && (
          <HeaderMenuItem>
            <Link to="/admin">
              <ShieldCheck size={16} />
              {uiText("account:platformAdmin")}
            </Link>
          </HeaderMenuItem>
        )}
        <HeaderMenuItem>
          <Link to="/">
            <Globe2 size={16} />
            {uiText("account:website")}
          </Link>
        </HeaderMenuItem>
        <div className="border-t mt-1 pt-1">
          <HeaderMenuItem>
            <button onClick={logout}>
              <LogOut size={16} />
              {uiText("shell.logout")}
            </button>
          </HeaderMenuItem>
        </div>
      </HeaderMenu>
      <AccountSettings
        panel={panel}
        onSelect={show}
        onClose={() => show(null)}
      />
    </>
  );
}
