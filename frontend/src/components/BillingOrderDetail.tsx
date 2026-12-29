import { useI18n } from "@/lib/i18n";
import { currentLanguage, type Lang } from "@/lib/localization";
import { useEffect, useState, type ReactNode } from "react";
import { Check, CheckCircle2, CircleAlert, Clock3, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useCopyText } from "@/lib/use-copy-text";
import { issueLabel } from "@/lib/billingFinance";
import { Button } from "@/components/ui/button";
import {
  billingDate,
  checkoutLink,
  money,
  paymentOrderLabel,
  points,
  qrImage,
  refundLabel,
  ongoingRefund,
  type PaymentOrder,
} from "@/lib/billing";

export function BillingOrderDetail({
  order,
  locale = currentLanguage(),
  busy,
  onCheck,
  children,
  checkout = false,
}: {
  order: PaymentOrder;
  locale?: Lang;
  busy?: boolean;
  onCheck: () => void;
  children?: ReactNode;
  checkout?: boolean;
}) {
  const { t: uiText } = useI18n();
  const link = checkoutLink(order.checkout_url);
  const qr = qrImage(order.qr_image_url);
  const { copy, copyState, fallback } = useCopyText(order.id);
  const pending = order.status === "pending";
  const membership = order.type === "membership";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!pending || !checkout) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pending, checkout, order.id]);
  const remaining = Math.max(
    0,
    Math.ceil((Date.parse(order.expires_at) - now) / 1000),
  );
  const status = checkout && pending && remaining === 0 ? "expired" : order.status;
  const label = paymentOrderLabel({ ...order, status }, locale);
  const step = status === "completed" ? 3 : status === "paid" ? 2 : 1;
  const showTimeline = checkout && (status === "pending" || status === "paid" ||
    (status === "completed" && !order.refunds.length));
  const showCheck = status !== "completed";
  const openRefund = ongoingRefund(order);
  const retryEntry = checkout && pending && remaining > 0 && !qr && !link;
  let checkLabel = uiText("billing:checkPayment", { lng: locale });
  if (retryEntry) checkLabel = uiText("billing:retryPaymentEntry", { lng: locale });
  if (busy) checkLabel = uiText("billing:checking", { lng: locale });
  const checkAction = (
    <Button variant="outline" disabled={busy} onClick={onCheck}>
      <RefreshCw size={15} className={busy ? "animate-spin" : ""} />
      {checkLabel}
    </Button>
  );
  return (
    <div className="billing-order-detail">
      <div className={`billing-order-state is-${openRefund ? "pending" : status}`} role="status">
        {openRefund ? <Clock3 size={22} /> :
          status === "completed" ? <CheckCircle2 size={22} /> :
          status === "failed" ? <CircleAlert size={22} /> : <Clock3 size={22} />}
        <div>
          <strong>{label}</strong>
          {openRefund && <p>{uiText(openRefund.status === "pending"
            ? "billing:refundWithChannel" : "billing:refundReceived", { lng: locale })}</p>}
          {order.status === "paid" && (
            <p>
              {membership
                ? uiText("billing:paymentConfirmedMembershipActivationWillUpdateAutomaticallyDoNotPay", { lng: locale })
                : uiText("billing:paymentConfirmedPointsWillUpdateAutomaticallyDoNotPayAgain", { lng: locale })}
            </p>
          )}
          {status === "pending" && (
            <p>
              {checkout
                ? uiText("billing:theStatusUpdatesAfterPaymentYouCanAlsoCheckManually", { lng: locale })
                : uiText("billing:checkTheLatestStatusAfterTheBuyerCompletesPayment", { lng: locale })}
            </p>
          )}
          {order.status === "failed" && (
            <p>
              {uiText("billing:checkTheOrderFirstIfChargedContactTheAdministratorWith", { lng: locale })}
            </p>
          )}
          {status === "expired" && (
            <p>
              {uiText("billing:doNotPayThisExpiredOrderIfChargedCheckIts", { lng: locale })}
            </p>
          )}
          {order.status === "cancelled" && order.cancel_mode === "local" && (
            <p>
              {uiText("billing:paymentOnThisSiteHasStoppedForThisOrderExisting", { lng: locale })}
            </p>
          )}
        </div>
        {checkout && <strong className="billing-receipt-amount">
          {money(order.amount_minor, order.currency, locale)}
        </strong>}
      </div>
      {showTimeline && (
        <ol className="billing-timeline" aria-label={uiText("billing:orderTimeline")}>
          {[uiText("billing:orderCreated"), uiText("billing:orderReceived"),
            membership ? uiText("billing:termIssued") : uiText("billing:pointsIssued")].map((text, index) => (
            <li key={text} data-done={index < step} aria-current={step === index ? "step" : undefined}>
              <span>{index < step ? <Check size={12} strokeWidth={3} /> : index + 1}</span>{text}
            </li>
          ))}
        </ol>
      )}
      {checkout && pending && remaining > 0 && (
        <div className="billing-checkout">
          {qr && (
            <img
              className="billing-qr"
              src={qr}
              alt={uiText("billing:paymentQrCodeForThisOrder", { lng: locale })}
            />
          )}
          <p>
            {uiText("billing:timeRemaining", { lng: locale })}
            {Math.floor(remaining / 60)}:
            {String(remaining % 60).padStart(2, "0")}
          </p>
          {link && (
            <a
              className="billing-checkout-link"
              href={link}
              target="_blank"
              rel="noopener noreferrer"
            >
              {uiText("billing:openCheckout", { lng: locale })}
              <ExternalLink size={16} />
            </a>
          )}
          {retryEntry && (
            <>
              <p>
                {uiText("billing:thePaymentLinkOrQrCodeIsNotAvailableYet", { lng: locale })}
              </p>
              <div className="billing-actions">
                {checkAction}
                {children}
              </div>
            </>
          )}
          {qr && (
            <p>
              {uiText("billing:scanWithTheSelectedPaymentApp", { lng: locale })}
            </p>
          )}
        </div>
      )}
      <dl className="billing-details">
        <div>
          <dt>
            {membership
              ? uiText("billing:membershipPlan", { lng: locale })
              : uiText("billing:pointsPack", { lng: locale })}
          </dt>
          <dd>{order.pack_name}</dd>
        </div>
        {(!checkout || order.conversion) && <div className="ops-payment-total">
          <dt>{uiText("billing:payment", { lng: locale })}</dt>
          <dd>{money(order.amount_minor, order.currency, locale)}</dd>
        </div>}
        {order.conversion && (
          <>
            <div>
              <dt>{uiText("billing:planListPrice", { lng: locale })}</dt>
              <dd>
                {money(
                  order.conversion.original_amount_minor,
                  order.conversion.original_currency,
                  locale,
                )}
              </dd>
            </div>
            <div>
              <dt>{uiText("billing:rateAtCheckout", { lng: locale })}</dt>
              <dd>1 USD = {order.conversion.rate} CNY</dd>
            </div>
          </>
        )}
        <div>
          <dt>
            {membership
              ? uiText("billing:termAllowanceBillingorderdetail", { lng: locale })
              : uiText("billing:pointsPurchased", { lng: locale })}
          </dt>
          <dd>{points(order.credits, locale)}</dd>
        </div>
        {membership && order.membership_days != null && (
          <div>
            <dt>{uiText("billing:purchasedTerm", { lng: locale })}</dt>
            <dd>
              {order.membership_days} {uiText("billing:days", { lng: locale })}
            </dd>
          </div>
        )}
        {membership && order.membership && (
          <>
            <div>
              <dt>{uiText("billing:startsBillingorderdetail", { lng: locale })}</dt>
              <dd>{billingDate(order.membership.starts_at, locale)}</dd>
            </div>
            <div>
              <dt>{uiText("billing:expiresBillingorderdetail", { lng: locale })}</dt>
              <dd>{billingDate(order.membership.expires_at, locale)}</dd>
            </div>
          </>
        )}
        <div>
          <dt>{uiText("billing:paymentMethod", { lng: locale })}</dt>
          <dd>{order.provider_name}</dd>
        </div>
        <div>
          <dt>{uiText("billing:created", { lng: locale })}</dt>
          <dd>{billingDate(order.created_at, locale)}</dd>
        </div>
        {order.paid_at && (
          <div>
            <dt>{uiText("billing:paymentReceivedAt")}</dt>
            <dd>{billingDate(order.paid_at, locale)}</dd>
          </div>
        )}
        {status === "pending" && (
          <div>
            <dt>{uiText("billing:payBefore", { lng: locale })}</dt>
            <dd>{billingDate(order.expires_at, locale)}</dd>
          </div>
        )}
        <div className="billing-details-wide">
          <dt>{uiText("billing:orderId", { lng: locale })}</dt>
          <dd className="billing-id billing-copy-row">
            {copyState === "manual" ? (
              <textarea ref={fallback} readOnly value={order.id} aria-label={uiText("billing:orderId")} />
            ) : <span>{order.id}</span>}
            <Button size="icon" variant="ghost" aria-label={uiText("billing:orderCopy")}
              title={uiText(copyState === "copied" ? "billing:orderCopied" : "billing:orderCopy")}
              onClick={() => void copy()}>
              {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
            </Button>
          </dd>
        </div>
        {!checkout && order.check_issue && (
          <div className="billing-details-wide">
            <dt>{uiText("billing:verificationIssue")}</dt>
            <dd>{issueLabel(order.check_issue)}{order.last_check_at && " · " + billingDate(order.last_check_at, locale)}</dd>
          </div>
        )}
        {!checkout && order.provider_order_id && (
          <div className="billing-details-wide">
            <dt>{uiText("billing:gatewayRef")}</dt>
            <dd className="billing-id">{order.provider_order_id}</dd>
          </div>
        )}
        {!checkout && order.payment_id && (
          <div className="billing-details-wide">
            <dt>{uiText("billing:paymentRef")}</dt>
            <dd className="billing-id">{order.payment_id}</dd>
          </div>
        )}
      </dl>
      {!!order.refunded_minor && (
        <p className="billing-muted">
          {uiText("billing:totalRefunded", { lng: locale })}
          {money(order.refunded_minor, order.currency, locale)}
        </p>
      )}
      {!!order.refunds.length && (
        <section className="billing-refund-history">
          <h3>{uiText("billing:refundHistory", { lng: locale })}</h3>
          {order.refunds.map((refund) => (
            <div key={refund.id}>
              <div className="billing-row">
                <strong>{refund.id === openRefund?.id
                  ? uiText("billing:refundRequestedAmount", { lng: locale }) : refundLabel(refund.status, locale)}</strong>
                <span>{money(refund.amount_minor, order.currency, locale)}</span>
              </div>
              <p>{refund.reason}</p>
              <small>{billingDate(refund.created_at, locale)}</small>
              {refund.resolved_at && <p>{uiText("billing:handledAt", { date: billingDate(refund.resolved_at, locale) })}</p>}
              {!checkout && refund.provider_refund_id && <p className="billing-id">
                {uiText("billing:refundRef")} · {refund.provider_refund_id}
              </p>}
              {!checkout && refund.check_issue && <p>{issueLabel(refund.check_issue)}</p>}
            </div>
          ))}
        </section>
      )}
      {!retryEntry && (
        <div className="billing-actions">
          {showCheck && checkAction}
          {!(checkout && pending && remaining === 0) && children}
        </div>
      )}
    </div>
  );
}
