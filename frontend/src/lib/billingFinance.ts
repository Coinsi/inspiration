import { message } from "./localization";

export type OrderQueue = "requests" | "overdue" | "orders";
export type Operations = {
  attention: Record<OrderQueue | "findings", number>;
  recovery: {
    healthy: boolean;
    heartbeat_at: string | null;
    finished_at: string | null;
    checked: number;
    errors: number;
    audited_through: string | null;
  };
};

type Totals = {
  currency: string;
  paid_minor: number;
  refunded_minor: number;
};
type Statement = Totals & {
  fee_minor: number | null;
  row_count: number;
  source: "stripe" | "upload";
};
export type Channel = Totals & {
  id: string;
  name: string;
  kind: string;
  active: boolean;
  statement_from: string | null;
  statement_retry_at: string | null;
  payment_count: number;
  refund_count: number;
  statement: (Statement & { updated_at: string }) | null;
};
export type Overview = Operations & {
  day: string;
  channels: Channel[];
  credits: Record<"permanent" | "membership" | "gift" | "held", number>;
};
type Difference = {
  code: string;
  reference: string | null;
  order_id: string | null;
  currency: string | null;
  expected_minor: number | null;
  actual_minor: number | null;
};
export type Finding = Difference & {
  id: string;
  day: string;
  source: "ledger" | "statement" | "webhook" | "sync";
  provider_id: string | null;
  user_id: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution: string | null;
  resolved_by: string | null;
};
export type Preview = Statement & {
  preview: string;
  replacement: boolean;
  issue_count: number;
  issues: Difference[];
};

export const financePath = "/admin/billing/finance";
export function utcDay(daysAgo = 0, now = Date.now()) {
  return new Date(now - daysAgo * 86400000).toISOString().slice(0, 10);
}

export function issueLabel(code: string) {
  return message(`billing:issue_${code}`, { defaultValue: code });
}

export function queueLabel(key: OrderQueue | "findings") {
  return message(`billing:queue_${key}`);
}

export function isOrderQueue(value: string): value is OrderQueue {
  return value === "overdue" || value === "orders" || value === "requests";
}
