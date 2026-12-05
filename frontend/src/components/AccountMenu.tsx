import { Languages, LogOut, UserRound, ChevronDown, Coins, Globe2, ShieldCheck } from "lucide-react";
import { Link, useMatch, useSearchParams } from "react-router-dom";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { isGeneratedUsername } from "@/lib/username";
import { Avatar } from "@/components/ui/avatar";
import { AccountSettings } from "@/components/AccountSettings";
import { HeaderMenu, HeaderMenuItem } from "@/components/ui/header-menu";

export function AccountMenu() {
  const { me, logout, logoutError } = useAuth(),
    { lang } = useI18n();
  const zh = lang === "zh";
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
        label={zh ? "用户菜单" : "Account menu"}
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
            {zh ? "个人设置" : "Personal settings"}
          </button>
        </HeaderMenuItem>
        <HeaderMenuItem>
          <button onClick={() => show("preferences")}>
            <Languages size={16} />
            {zh ? "外观与语言" : "Appearance & language"}
          </button>
        </HeaderMenuItem>
        <HeaderMenuItem>
          <Link to={`/billing?${billingSearch}`}>
            <Coins size={16} />
            {zh ? "积分与账单" : "Points & billing"}
          </Link>
        </HeaderMenuItem>
        {me?.user.is_platform_admin && (
          <HeaderMenuItem>
            <Link to="/admin">
              <ShieldCheck size={16} />
              {zh ? "平台管理" : "Platform admin"}
            </Link>
          </HeaderMenuItem>
        )}
        <HeaderMenuItem>
          <Link to="/">
            <Globe2 size={16} />
            {zh ? "产品官网" : "Website"}
          </Link>
        </HeaderMenuItem>
        <div className="border-t mt-1 pt-1">
          <HeaderMenuItem>
            <button onClick={logout}>
              <LogOut size={16} />
              {zh ? "退出登录" : "Sign out"}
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
