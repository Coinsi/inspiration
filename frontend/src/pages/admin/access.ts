import { useAuth } from "@/lib/auth";

export function useAdminAccess() {
  const { me } = useAuth();
  const role = me?.user.is_platform_admin ? (me.user.platform_role ?? "super") : "user";
  const superAdmin = role === "super";
  const operate = superAdmin || role === "admin";
  const cases = operate || role === "support";
  const finance = superAdmin || role === "finance";
  function visible(path: string) {
    if (["/admin/website", "/admin/blog", "/admin/creative"].includes(path)) return operate || role === "editor";
    if (["/admin/projects", "/admin/billing", "/admin/connections"].includes(path)) return superAdmin;
    if (
      [
        "/admin/models",
        "/admin/quotas",
        "/admin/system",
        "/admin/audit",
        "/admin/channels",
        "/admin/announcements",
      ].includes(path)
    )
      return operate;
    if (path === "/admin/trends") return operate || finance;
    return cases || finance;
  }
  return { role, superAdmin, operate, cases, finance, visible };
}
