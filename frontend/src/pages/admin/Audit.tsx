import { useI18n } from "@/lib/i18n";
import { message as uiText } from "@/lib/localization";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { StudioSelect } from "@/components/ui/studio-select";
import { api } from "@/lib/api";
import {
  date,
  Empty,
  ErrorNotice,
  Heading,
  Loading,
  Notice,
  Pager,
  useFilters,
} from "./shared";
type Record = {
  user_name: string;
  id: string;
  user_id: string | null;
  action: string;
  target_name: string | null;
  target_type: string | null;
  target_id: string | null;
  created_at: string;
  reason?: string;
  read_kind?: string;
  read_id?: string;
};
function readLabel(value: string) {
  const [kind, preview] = value.split(".");
  const name = kind === "conversation" ? uiText("administration:conversations")
    : kind === "generation" ? uiText("administration:generatedMedia")
    : uiText("workbench:library." + kind, { defaultValue: kind });
  return preview ? name + " · " + uiText("common:preview") : name;
}
const actions: { [key: string]: string } = {
  get "admin.project.inspect"() { return uiText("administration:reviewStarted"); },
  get "admin.project.close"() { return uiText("administration:reviewClosed"); },
  get "admin.project.read"() { return uiText("administration:reviewRead"); },
  get "admin.user.disable"() { return uiText("administration:disableAccount"); },
  get "admin.user.enable"() { return uiText("administration:restoreAccount"); },
  get "admin.user.revoke_sessions"() { return uiText("administration:cancelLoginSession"); },
  get "admin.user.set_role"() { return uiText("administration:adjustAccountCharacters"); },
  get "admin.quota.create"() { return uiText("administration:createInternalQuota"); },
  get "admin.quota.update"() { return uiText("administration:adjustInternalQuota"); },
  get "admin.system.check"() { return uiText("administration:checkingServiceConnection"); },
  get "admin.website.save"() { return uiText("administration:saveDraftOnTheOfficialWebsite"); },
  get "admin.website.publish"() { return uiText("administration:officialWebsiteRelease"); },
  get "admin.website.restore"() { return uiText("administration:restoreOfficialWebsiteDraft"); },
  get "admin.blog.create"() { return uiText("administration:createABlogPost"); },
  get "admin.blog.save"() { return uiText("administration:saveBlogPost"); },
  get "admin.blog.publish"() { return uiText("administration:publishBlogPost"); },
  get "admin.blog.unpublish"() { return uiText("administration:removeBlogPost"); },
  get "admin.blog.archive"() { return uiText("administration:archiveBlogPosts"); },
  get "billing.settings_updated"() { return uiText("administration:updatePaymentSettings"); },
  get "billing.credit_settings_updated"() { return uiText("administration:updateCreditsSettings"); },
  get "billing.pack_created"() { return uiText("administration:createACreditsPackage"); },
  get "billing.pack_updated"() { return uiText("administration:updateTheCreditsPackage"); },
  get "billing.plan_created"() { return uiText("administration:createMembershipPlans"); },
  get "billing.plan_updated"() { return uiText("administration:updateMembershipPackage"); },
  get "billing.provider_created"() { return uiText("administration:createPaymentChannels"); },
  get "billing.provider_updated"() { return uiText("administration:updatePaymentChannels"); },
  get "billing.payment_confirmed"() { return uiText("administration:confirmPayment"); },
  get "billing.order_cancelled"() { return uiText("administration:cancelThePaymentOrder"); },
  get "billing.points_credited"() { return uiText("administration:orderPointsReleased"); },
  get "billing.credit_grant"() { return uiText("administration:giftUserPoints"); },
  get "billing.credit_revoke"() { return uiText("administration:recoverGiftedPoints"); },
  get "billing.welcome_granted"() { return uiText("administration:distributingRegistrationBonusCredits"); },
  get "billing.membership_granted"() { return uiText("administration:grantMembershipBenefits"); },
  get "billing.refund_requested"() { return uiText("administration:requestRefund"); },
  get "billing.refund_approved"() { return uiText("administration:approvalForRefund"); },
  get "billing.refund_rejected"() { return uiText("administration:noRefundAvailable"); },
  get "billing.refund_succeeded"() { return uiText("administration:successfulRefund"); },
  get "billing.refund_failed"() { return uiText("administration:refundFailed"); },
  get "billing.easypay_refund_resolved"() { return uiText("administration:verifyEasyPaymentRefundResults"); },
  get "billing.generation_hold_resolved"() { return uiText("administration:creditsReservedForProcessing"); },
};
export default function AdminAudit() {
  const { t: uiText, lang } = useI18n();
  const { params, set, offset } = useFilters(),
    action = params.get("action") || "";
  const q = useQuery({
    queryKey: ["admin", "audit", action, offset, lang],
    queryFn: () =>
      api.get<{ items: Record[]; total: number }>(
        `/admin/audit?${new URLSearchParams({ action, offset: String(offset) })}`,
      ),
  });
  return (
    <>
      <Heading
        title={uiText("administration:operationRecord")}
        description={uiText("administration:traceThePerformersTimingAndTargetsOfPlatformManagement")}
      />
      <div className="admin-filters">
        <StudioSelect
          aria-label={uiText("administration:operationType")}
          value={action}
          onValueChange={(v) => set("action", v)}
        >
          <option value="">{uiText("administration:allOperations")}</option>
          <option value="billing.">{uiText("administration:allPaymentsAndCreditOperations")}</option>
          {Object.entries(actions).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </StudioSelect>
      </div>
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <section className="admin-panel">
          {q.data.items.length ? (
            <div className="admin-table-scroll">
              <table className="admin-resource-table" role="table" aria-label={uiText("administration:platformOperationRecord")}>
                <thead>
                  <tr>
                    <th>{uiText("common:actions")}</th>
                    <th>{uiText("administration:operator")}</th>
                    <th>{uiText("administration:item")}</th>
                    <th>{uiText("administration:time")}</th>
                    <th>{uiText("administration:reason")}</th>
                  </tr>
                </thead>
                <tbody>
                  {q.data.items.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <strong>{actions[r.action] || r.action}</strong>
                        {r.read_kind && <small>{readLabel(r.read_kind)}</small>}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:operator")}</span>
                        {r.user_id ? (
                          <Link to={`/admin/users?user=${r.user_id}`}>
                            {r.user_name}
                          </Link>
                        ) : (
                          uiText("administration:serverCommand")
                        )}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:item")}</span>
                        {r.target_name ||
                          {
                            user: uiText("administration:userAccount"),
                            project: uiText("administration:projectOverview"),
                            project_review: uiText("administration:projectReview"),
                            quota: uiText("administration:projectBudget"),
                            blog_post: uiText("administration:blogPost"),
                            credit_account: uiText("administration:userPointsAccount"),
                            billing: uiText("administration:paymentAndCreditsConfiguration"),
                            billing_order: uiText("administration:paymentOrders"),
                            generation_job: uiText("administration:generationTask"),
                          }[r.target_type || ""] ||
                          uiText("administration:platformConfiguration")}
                        <details>
                          <summary className="text-muted-foreground text-xs">{uiText("administration:troubleshootingInformation")}</summary>
                          <small>{r.action}</small>
                          <small>{r.target_id || r.id}</small>
                          {r.read_id && <small>{r.read_id}</small>}
                        </details>
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:time")}</span>
                        {date(r.created_at)}
                      </td>
                      <td>
                        <span className="admin-resource-label" aria-hidden="true">{uiText("administration:reason")}</span>
                        {r.reason || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty resetTo={action ? "/admin/audit" : undefined}>
              {action ? uiText("administration:noOperationRecordsMatchingCurrentFilters") : uiText("administration:noOperationRecordsOnThisPage")}
            </Empty>
          )}
          <Pager
            offset={offset}
            total={q.data.total}
            onPage={(n) => set("offset", String(n))}
          />
        </section>
      )}
      <Notice>{uiText("administration:onlyPlatformLevelOperationSummariesAreDisplayedCreationLogs")}</Notice>
    </>
  );
}
