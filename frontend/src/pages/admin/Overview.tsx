import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Badge,
  bytes,
  date,
  ErrorNotice,
  Heading,
  Loading,
  Notice,
  Stats,
  amount,
} from "./shared";
type Overview = {
  as_of: string;
  users: number;
  new_users_7d: number;
  active_users_7d: number;
  projects: number;
  active_tasks: number;
  attention_tasks: number;
  storage_bytes: number;
  usage_7d: {
    estimated: number;
    recorded_actual: number;
    unknown_jobs: number;
  };
  recent_attention: {
    title: string;
    project_name: string;
    user_name: string;
    id: string;
    kind: string;
    status: string;
    created_at: string;
  }[];
};
export default function AdminOverview() {
  const q = useQuery({
    queryKey: ["admin", "overview"],
    queryFn: () => api.get<Overview>("/admin/overview"),
  });
  return (
    <>
      <Heading
        title="平台概览"
        description="从待处理任务开始，了解平台的使用和运行情况。"
      >
        <Button
          variant="outline"
          disabled={q.isFetching}
          onClick={() => void q.refetch()}
        >
          <RefreshCw size={15} className={q.isFetching ? "animate-spin" : ""} />
          {q.isFetching ? "刷新中" : "刷新"}
        </Button>
      </Heading>
      {q.error ? (
        <ErrorNotice error={q.error} retry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <div className="admin-overview">
          <section className="admin-panel admin-queue" aria-labelledby="queue-heading">
            <div className="admin-queue-lead">
              <h2 id="queue-heading">需要关注的任务</h2>
              <strong className={q.data.attention_tasks ? "has-attention" : ""}>
                {amount(q.data.attention_tasks)}
              </strong>
              <p>含历史失败及待处理任务</p>
              <Link to="/admin/tasks?state=attention">
                查看任务 <ArrowUpRight size={16} aria-hidden="true" />
              </Link>
            </div>
            <div className="admin-queue-list">
              {q.data.recent_attention.length ? (
                <>
                  <h3>最近需要关注</h3>
                  <div className="admin-issue-list">
                    {q.data.recent_attention.map((t) => (
                      <Link
                        key={`${t.kind}:${t.id}`}
                        to={`/admin/tasks?${new URLSearchParams({ kind: t.kind, search: t.id, detail: t.id })}`}
                      >
                        <div>
                          <strong title={t.title}>{t.title}</strong>
                          <small>
                            <span title={`${t.project_name} · ${t.user_name}`}>{t.project_name} · {t.user_name}</span>
                            <time dateTime={t.created_at}>{date(t.created_at)}</time>
                          </small>
                        </div>
                        <Badge value={t.status} />
                        <ArrowUpRight size={16} aria-hidden="true" />
                      </Link>
                    ))}
                  </div>
                </>
              ) : (
                <p className="admin-queue-empty">目前没有需要关注的任务</p>
              )}
              <Link className="admin-queue-active" to="/admin/tasks?state=active">
                <span>进行中的任务</span>
                <strong>{amount(q.data.active_tasks)}</strong>
                <ArrowUpRight size={15} aria-hidden="true" />
              </Link>
            </div>
          </section>
          <section aria-labelledby="adoption-heading">
            <h2 className="admin-overview-subheading" id="adoption-heading">用户与项目</h2>
            <Stats items={[
              { label: "注册用户", value: amount(q.data.users), note: `近 7 天新增 ${amount(q.data.new_users_7d)} 人` },
              { label: "使用中的项目", value: amount(q.data.projects) },
              { label: "近 7 天有登录记录", value: amount(q.data.active_users_7d), note: "仅统计开始记录后的成功登录" },
            ]} />
          </section>
          <section aria-labelledby="usage-heading">
            <h2 className="admin-overview-subheading" id="usage-heading">存储与用量</h2>
            <Stats items={[
              { label: "已登记文件体积", value: bytes(q.data.storage_bytes), note: "文件去重后统计，不等于存储账单" },
              { label: "近 7 天已记录实际用量", value: amount(q.data.usage_7d.recorded_actual), note: `${amount(q.data.usage_7d.unknown_jobs)} 个任务尚无实际用量记录` },
            ]} />
          </section>
          <Notice>
            用量沿用现有内部计量单位，不代表人民币或供应商账单。数据更新于{" "}
            {date(q.data.as_of)}。
          </Notice>
        </div>
      )}
    </>
  );
}
