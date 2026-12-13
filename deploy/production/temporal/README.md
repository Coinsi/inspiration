# 单机生产环境的 Temporal

2026 年 12 月 14 日，应用版本 `c858f40` 已在生产环境切换。调度器在创建运行时确定。新建的标准和长流程对话均使用 Temporal。继续已有运行时按原来的调度器处理。Celery 仍负责媒体任务。

## 运行边界

| 组件 | 位置和职责 |
| --- | --- |
| 应用 | `/opt/inspiration/current` 使用 `/opt/inspiration/runtime.env`。应用发布脚本按调度配置启动 `temporal-worker` |
| Temporal Server | `/opt/inspiration/temporal` 下的独立 Compose 项目 `inspiration-temporal`。服务名为 `agent-temporal` |
| 历史库 | 独立 PostgreSQL 16 和 `inspiration-temporal_histories` 持久卷。两个库分别为 `temporal` 与 `temporal_visibility`。应用业务表仍由原 PostgreSQL 实例保存 |
| 网络 | 服务端仅连接应用 Docker 网桥和历史库内部网络，不发布端口。历史库仅连接内部网络。应用私网内的 gRPC 未配置 TLS 或身份认证，不要接入不受信任的容器 |
| 恢复能力 | 三个常驻组件均采用 `unless-stopped`。单主机存在共同故障风险。关机后依赖原持久卷，磁盘丢失需要异机备份 |

初始资源上限为服务端 640 MiB、历史库 384 MiB、应用 Temporal Worker 768 MiB。它们与原应用共享主机。评估扩容时检查峰值内存、交换、磁盘、数据库连接数和任务排队时间。孤立的空闲采样不足以推断满载容量。

## 日常检查

在服务器执行以下命令。运维文件保存在应用发布目录之外，普通 GitHub 应用发版不会替换这套服务端或它的私有配置。

```sh
cd /opt/inspiration/temporal
python3 provision.py check
docker exec inspiration-production-api-1 python -m app.maintenance agent-status
docker exec inspiration-production-api-1 python -c 'import json, urllib.request as u; print(json.load(u.urlopen("http://127.0.0.1:8000/health/ready",timeout=15))["checks"])'
```

核对 `new_run_scheduler=temporal`、`worker_ready=true` 和 `temporal_worker=ok`。检查 `missing`、`misrouted`、`retrying`、`oldest_due_seconds` 及 `check_signals`。等待审批的工作流可以正常持有待唤醒记录。查看某一任务时，使用业务运行 ID 与[长流程运行手册](../../../docs/architecture/agent-harness/DURABLE_RUNBOOK.md)中的单任务检查和回放命令。

## 首次安装和恢复

这套配置使用已经存在的 `inspiration-production_default` 应用网桥。用独立的、仅运维人员可读写的目录存放本目录中的文件。单机脚本使用 Docker Compose、Python 3 和主机已有的 `pgvector/pgvector:pg16` 镜像。首次安装会把 PostgreSQL 镜像摘要和随机凭据保存在权限为 600 的 `.env` 中。两个 Temporal 镜像均已固定到验证过的 1.32.3 摘要。

- 仅在全新环境上运行 `python3 provision.py init`。它会创建独立历史库、非超级用户、表结构及命名空间。初始化不会切换应用流量。
- 已有环境使用 `python3 provision.py check`。需要重新启动或经评估后应用 schema 更新时，先核对备份，再运行 `python3 provision.py up`。缺少原历史卷、数据库或 schema 时先检查恢复来源。不要重新初始化并让应用指向空集群。
- 恢复同一集群必须保留原来的集群标识、命名空间、队列和历史分片数。不要在多个可写的历史库上同时恢复运行。

应用私有配置中的相关非敏感字段如下。不要将历史库密码写进应用环境。修改应用配置前备份原文件，先验证目标集群和 Worker，再加载新配置。

```dotenv
PRODUCTION_ORCHESTRATOR=temporal
COMPOSE_PROFILES=temporal
TEMPORAL_ADDRESS=agent-temporal:7233
TEMPORAL_CLUSTER_ID=inspiration-production-selfhost-01
TEMPORAL_NAMESPACE=inspiration
TEMPORAL_TASK_QUEUE=inspiration-production-v1
TEMPORAL_WORKER_CONCURRENCY=4
TEMPORAL_WAKE_LISTEN=true
```

### 验收新建对话

以下命令会短暂创建一次性账号和独立空项目，调用网关登录与对话接口。测试消息指定 `mode=test`，不传媒体请求，禁用沙箱。脚本检查重复发送、回放、长期任务额度和重新读取对话。清理操作只针对该随机测试标识对应的已结束运行。保留标识直到清理成功。演练失败时先检查原因，避免重复建账号。

```sh
cd /opt/inspiration/temporal
probe=$(cat /proc/sys/kernel/random/uuid)
echo "$probe"
docker exec -i inspiration-production-api-1 python - chat "$probe" < check_flow.py &&
docker exec -i inspiration-production-api-1 python - cleanup "$probe" < check_flow.py
```

### 备份与回退

切换前后备份位于服务器的 `/opt/inspiration/backups`。本次上线后的一组备份路径记录在 `/opt/inspiration/temporal/active-backup`，可在该目录执行 `sha256sum -c SHA256SUMS`。业务库和两个 Temporal 库均为独立的 PostgreSQL 自定义格式备份。逐库备份没有跨库原子性。恢复时还要对齐业务运行、投递记录、媒体回执、原有素材和服务端密钥。备份含私有配置，禁止提交到仓库。单机备份不能覆盖整机或磁盘丢失。

回退新流量时，仅将 `PRODUCTION_ORCHESTRATOR` 切为 `local` 并重新加载应用。保留 `COMPOSE_PROFILES=temporal`、原目标、Worker 和历史库。用 `agent-status` 核对仍在等待、暂停、待确认或收尾的旧任务。确认存量运行全部结束、投递已清空后再考虑下线旧服务。不要改写既有运行的调度归属。

## 本次生产验收

- 切流前只用独立测试项目。暂停后停止 Worker、Temporal Server 和历史库，离线重复恢复，产生一个恢复事件和一个待唤醒记录。子任务留在队列，未持有执行租约。重启后同一执行完成 3 个离线动作，66 个事件回放通过。
- 正式网关重复创建同一请求只得到一个业务运行。在工作台对话接口重复发送长流程消息，断开后重新读取，结果为一条用户消息和一条已完成的回复，54 个事件回放通过。
- 生产测试未调用真实模型、视频生成渠道或 E2B。长流程累计活跃执行额度为 604800 秒。命名空间对已结束执行的历史保留期为 168 小时。两者都不能代替实际连续运行七天的验收。
