# 长流程 Agent 运行手册

适用于本仓库的创作对话、制作运行、Temporal Worker 和生成队列。命令中的 `RUN_ID` 是应用返回的 `production_run.id`，可从运行详情或运维总览取得。它与对话 ID、上游任务号、Temporal 每段的执行 ID 不同。

## 先确认谁在运行

| 进程或存储 | 负责的事 | 掉线后的表现 |
| --- | --- | --- |
| Web、SSE | 显示消息、已核实进度和审批，断线后取快照 | 关页不取消任务。凭据过期后重新登录同一账号 |
| API | 校验成员权限和版本，把意图、审批、事件与唤醒记录写入数据库 | 断线重试要带原请求键。先查已保存的消息和运行 |
| PostgreSQL | 运行、任务图、尝试、租约、账本、工程版本、媒体回执和待投递信号 | 恢复数据库与相匹配的对象存储。不要清空任务表重新启动 |
| Temporal 服务 | 持久计时、信号、协调任务历史和分段 | 暂停推进。数据库中的待投递记录会在连接恢复后重试 |
| Temporal Worker | 检查任务图，按额度领取动作，协调模型、工具、回执和人工决定 | 未领取的动作继续排队。已领取的动作按租约和副作用类型处理 |
| 生成执行器、交付扫描、存储 | 受理、查单、下载、验收和结算 | Redis 队列可以重建。已受理的外部任务用原句柄查单 |
| 素材与转写工作线程 | 接收私有附件、处理原片、分段识别和续传结果 | 在数据库里领用到期任务，只提交当前租约的结果 |
| E2B | 在单次审批授权内运行短时 Python 任务 | 结果未知时要核对执行记录。沙箱不保存跨天状态 |

运行创建时就保存调度器和目标。`PRODUCTION_ORCHESTRATOR` 只决定**新运行**。同一个运行不会在本地调度器与 Temporal 之间自动漂移。Temporal Workflow ID 是 `inspiration-production-<RUN_ID>`。模型请求、项目正文、代码、上游凭据和媒体保存在业务侧，协调历史传递运行标识、调度决定和计时信息。

## 启动和验证

开发环境可从仓库根目录用 Docker Compose 启动。先检查本机端口和现有数据卷。`deploy/docker-compose.yml` 读取的是示例环境，供本地开发使用。

```sh
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -fsS http://127.0.0.1:8000/health/ready
```

Windows 的 `start.py` 也能在启用 Temporal 后检查服务和启动 Worker。手动启动时，在 `backend` 目录使用同一个环境和同一份应用版本执行迁移。独立 Worker 的命令如下。

```sh
python -m alembic upgrade head
python -m app.modules.harness.temporal_worker
```

API、生成执行器和共享存储仍须启动。不要把容器中的 `postgres`、`redis` 和 `minio` 主机名直接用于宿主机配置。宿主机和容器通过不同地址访问同一 Temporal 服务时，显式设置相同的稳定集群标识。

| 变量 | 行为 |
| --- | --- |
| `PRODUCTION_ORCHESTRATOR` | 缺省 `local`。开发 Compose 示例启用 `temporal`。两种模式使用同一套任务、预算和收据 |
| `TEMPORAL_ADDRESS`、`TEMPORAL_CLUSTER_ID` | 前者是连接地址，后者用于区分逻辑集群。标识留空时，目标随地址变化 |
| `TEMPORAL_NAMESPACE`、`TEMPORAL_TASK_QUEUE` | 与逻辑集群共同确定投递目标。Worker 同时轮询该队列和同名 `-actions` 队列 |
| `TEMPORAL_TLS`、`TEMPORAL_API_KEY` | 由服务端配置。提供 API Key 时客户端启用 TLS。不要把密钥提交到 Git、镜像或前端 |
| `PRODUCTION_CHAT_PARALLEL` | 新的普通和长流程对话最多同时执行的动作数，默认 3，可选 1–8。直接点选模型生成一个任务时保持 1 |
| `PRODUCTION_USER_CONCURRENCY`、`PRODUCTION_PROJECT_CONCURRENCY`、`PRODUCTION_PROJECT_PROVIDER_CONCURRENCY` | 跨运行的用户、项目、项目内同一对话模型供应商三层动作数，默认 3、4、2。分别设为 0 可关闭。三项均关闭时省略共享准入锁和计数 |
| `TEMPORAL_WAKE_LISTEN` | 默认启用，需要支持会话语义的 PostgreSQL 连接。使用事务池或不允许长连接时关闭 |
| `TEMPORAL_WORKER_CONCURRENCY` | 单 Worker 执行动作的线程和并发活动上限，默认 8。协调检查使用独立队列和活动容量 |
| `TEMPORAL_RPC_TIMEOUT_SECONDS` | 控制面 RPC 超时，默认 5 秒 |
| `PRODUCTION_ACTION_TIMEOUT_SECONDS` | 一次执行活动的超时，默认 1,800 秒。异步视频和人工等待会交回执行槽位 |

本地调度器和 Temporal Worker 必须使用相同的共享限制。限制只计算执行中的有效租约，包含同一运行里的工具和验证动作。第三层按运行上指定的模型供应商分组，没有指定时跳过。它不表示外部模型的实际请求数。视频上游的排队、查单、交付和用户审批不会持续占用动作额度。调整这些参数不会增加已授权预算、改变模型路由或突破生成服务自己的容量。扩容前分别观察执行器、数据库连接池、上游和存储的余量。

生成任务和查单消息共用持久投递表。调度时按用户轮转，每批最多取 32 条，到期项足够且队列可用时，约 250 毫秒后再取下一批。队列空闲或消息代理故障时每 5 秒检查一次。每轮提交数据库事务后，在本批内复用 Redis 写连接。失败的消息独立退避，连接异常时未发送的余项一起退避。执行器收到消息还要重查权限、状态和租约。这里的批量大小与媒体生成的并发数分开。

生产要准备独立的 [Temporal 服务](https://docs.temporal.io/self-hosted-guide) 和命名空间。本地 `server start-dev` 仅用于开发和演练。在 [生产环境示例](../../../deploy/production/runtime.env.example) 中配置地址、命名空间、任务队列与凭据。使用 `deploy.sh` 时，选择 Temporal 会自动启用对应 Compose profile。若由独立服务托管 Worker，可设置 `TEMPORAL_EXTERNAL_WORKER=true`。手动调用生产 Compose 时给本机 Worker 加上 `--profile temporal`。别让两个独立的集群复用一个集群标识。

`/health` 只说明 API 存活。`/health/ready` 在启用 Temporal 时检查本目标最近 45 秒的 Worker 心跳，还会按配置检查迁移、存储、队列和生成执行器。心跳记录最近一次成功扫描投递表的时间，只有在任务队列探测也通过后才会更新。单个投递循环异常退出会独立重启。旧实例的迟到心跳不能把另一实例的健康时间写回过去。心跳是整个目标的信号，无法证明某一次运行的活动已经开始或所有信号均已送达。

Compose 还会独立检查每个 Worker 容器。`--container-probe` 只在当前进程通过队列检查、扫描过发件表并完成数据库心跳写入后，才把本次扫描时间记到容器私有的 `/run/inspiration-worker` 内存文件系统。健康命令 `python -m app.core.temporal_probe` 不访问数据库，不向外监听端口。重启会清空标记，其他副本的心跳不能使本容器通过检查。不要把这个目录放到共享卷。检查旧版本是否还在消费同一队列时，仍需逐台查看进程和镜像版本。

Windows 上 `python start.py --action status` 包括本工作区的 Temporal Worker。启动器在复用 Worker 前最多等 30 秒，确认同一目标的心跳继续前进。停止和重启只识别本工作区的虚拟环境与对应模块。重启本机 Worker 后要等到新的心跳才算成功。进行中且有外部副作用的动作应先等回执再停机，旧执行器被强制中断后可能需要人工查单。

### 数据库通知与连接池

同一调度目标下，每个启用通知的投递进程在普通连接池外保留一个专用连接，应用名为 `inspiration-wake`。用 PostgreSQL 会话锁选出一个监听者。其他投递进程仍能按到期时间并发领取。待发送记录、业务更改和空负载的 [NOTIFY](https://www.postgresql.org/docs/16/sql-notify.html) 同时提交。监听者建立 [LISTEN](https://www.postgresql.org/docs/16/sql-listen.html) 后会再扫描一次，填补订阅前的空档。

数据库表是投递依据。通知可合并或丢失。空闲扫描间隔最长 15 秒，已知的重试会提前唤醒。连接失败或显式关闭监听时回到短轮询，间隔 0.75 秒。遇到事务池代理时应把 `TEMPORAL_WAKE_LISTEN=false` 同步到 API 和 Worker，避免会话锁、订阅残留在代理复用的连接里。核对连接预算时，另算业务进程池、生成执行器和迁移任务。

### 对话时长和审批

在发送新指令前打开“助手设置”，为长流程选择 `extended`。执行中的运行保留原配置。以下为普通助理对话的默认额度，直接选择媒体模型的请求有独立计划。

| 额度 | 标准 | 长流程 |
| --- | ---: | ---: |
| 图中任务数 | 64 | 192 |
| 单任务动作数 | 40 | 120 |
| 整次运行累计动作 | 240 | 1,500 |
| 累计活跃执行时间 | 2 小时 | 7 天 |
| 生成预览和时间线导出次数 | 12 | 12 |
| 模型令牌 | 4,000,000 | 4,000,000 |
| 新增输出存储和媒体传输 | 2 GiB、4 GiB | 2 GiB、4 GiB |

活跃时间累计各个执行尝试，并行工作会相加。等待上游回执、人工审批、持久计时器的时间不计入。延长流程不会提高积分授权。单个动作还受活动超时、请求超时和租约约束。额度用尽、权限撤销、需要付费确认、缺少输入或副作用未明都会停止自动推进。恢复前检查暂停原因和最后一次有效回执。

对话任务详情显示累计动作、单步最高尝试次数、累计活跃时间和资源用量。调整额度时只提交修改项。触及多项上限时，逐项核对后继续。暂停或重启不会清零。若单步动作数耗尽导致失败，调高到超过已用次数后原步骤自动回到队列，已有回执保留。人工暂停的流程仍需恢复。执行器会重新校验当前资源与权限。

遇到 `QUOTA_EXCEEDED` 时，先看失败步骤和最近一次提交记录。

| 情况 | 恢复方式 |
| --- | --- |
| `error.detail.run_limits` 给出本次制作的用量下限 | 查看“用量与资源设置”。上次尝试缺少的各项额度都需满足。调整无关项、降低额度、重复保存不会重试。提示按上次尝试估算，重新领取时还会检查实时消耗 |
| 确认无生成任务和创意记录的 `media.generate` | 补足所缺资源或个人积分后，点击原步骤的“重试”。同一请求键的重复控制只处理一次。已提交或结果未明时应收取原回执或核单 |
| 其他任务暂占可释放的存储或传输额度 | 保留动作，等待相关回执。实际用量低于预留后可供其他步骤申请 |
| 沙箱的日限额、制作预算、含义不明的历史错误 | 调高并行度或其他上限不会重试。查看限制来源，必要时重新规划。旧版能识别资源类别但缺少数值的记录，需要调高对应类别后再次核验 |

生成完毕后模型给出的文件引用仍可能不符合交付格式。系统会在原有决策重试次数内只允许修正最终答复。修正期间禁用工具和新计划，每次都重新核对真实产物。授权失效、技术检查未通过和缺失的存储文件必须分别处理。

- 付费计划先查模型、可用通道、价格和输入能力。画布按依赖关系编排，镜头和角色可以同批产生候选。确认前核对每项的目标、参考源和总点数。报价或绑定发生变化时按新计划复核。
- 局部重绘将选择区域、原图、估价与任务绑定。先加载带选区的预览再确认。所有 API 实例需要共享可靠的 `SECRET_KEY`。轮换会使旧的预览凭据失效，需重新登录、重新查看当前预览。请勿把预览凭据当作项目的访问凭据。
- 工程候选可先预览、退回并留意见，接受要核对候选版本。采用镜头、送审、作出审阅决定、保存剪辑、创建剪辑版和定剪分别确认。采用时会保留原始来源，定剪冻结基线。导出 MP4 本身不会采用素材或锁定成片。
- `media.read_timeline` 分页读取轨道。`media.export_timeline` 固定时间线修订、所有轨道和素材哈希，以本地 FFmpeg 执行。单次上限 100 段、30 分钟、512 MiB，受剩余存储和解码预算共同约束。超长 1080p 先改为 720p 或拆分。完整解码验证尺寸、流和时长后仍需要人判断内容。

### 附件入库和字幕

1. 对话附件原件默认私有。新建项目素材前核对原件、共享范围和用途。只能导入本人有权限的完整原件。`project.import_attachment` 使用固定摘要和独立操作标识，生成可供项目成员访问的版本。撤销后续任务不会自动撤回已完成的共享。
2. API 进程中的素材、转写线程各自受 `LIBRARY_WORKER_ENABLED`、`TRANSCRIPTION_WORKER_ENABLED` 控制。每进程默认各 2 线程，`LIBRARY_WORKER_CONCURRENCY` 和 `TRANSCRIPTION_WORKER_CONCURRENCY` 可设 1–8。检查所有副本的总量、数据库连接池、FFmpeg 和模型吞吐。线程领取使用 180 秒租约，每 45 秒续租。进程中断后等待租约到期，勿手工清除别的实例的租约。
3. 启用对话转写还需要配置 `TRANSCRIBER_URL`。仅在确认部署的识别服务由自己托管且不按调用收费时，将 `HARNESS_TRANSCRIPTION_COST_MODE=self_hosted` 同步到 API、调度 Worker 和转写执行端。默认 `unknown` 会拦截发起请求。识别每 30 秒保存进度，保留原始识别和独立校对稿。
4. 独立[转写服务](../../../services/transcriber/README.md)按本地模型文件摘要确定版本，后续分段附带同一版本的摘要。配置实际服务地址，避免重定向。识别服务返回的身份或原件摘要不符时，需要检查原任务与模型安装。
5. 在项目文件里引用字幕，逐项核对变更和时间。保存校对稿与发布到项目台词检索分别确认。发布绑定完整字幕摘要与修订。校对后若未重新发布，检索仍用上次确认的版本。HTTP 发起、控制、保存和发布接口都接受 `request_key`，请求结果不明时沿用原键和原参数。

### 记忆和沙箱

`use_memory` 在新对话运行中默认启用。记忆按用户和项目隔离，作品记忆还需匹配当前关联作品。非对话运行不注入私人记忆。助手可以提议，用户在界面确认后持久化，也可主动新增、置顶、编辑和删除。每人每项目最多 100 条，含最多 4 条置顶，每次最多召回 8 条。模型决定恢复时复查所引用记忆的版本。关闭召回和删除记忆不会抹掉已经写入对话或已提交给模型的内容。

沙箱默认关闭。要启用需给服务端设置 `E2B_ENABLED=true`、`E2B_API_KEY` 和可用的 `E2B_TEMPLATE`，并在新运行中明确打开沙箱。确认模板中存在 Python 3、`user` 账号、`/home/user` 和业务所需依赖，可参考 [模板说明](https://github.com/e2b-dev/code-interpreter/blob/main/template/README.md)。先在隔离环境验证当前服务端版本、出入站策略、配额、数据留存和计费，再考虑生产使用。

每次确认只授权一份代码和固定输入，使用一次性沙箱，应用发出[禁止沙箱访问互联网](https://docs.e2b.dev/network/internet-access)和关闭公网入站的配置。选择发送的输入会传给 E2B 服务，禁用沙箱联网并不阻止上传。不要选择含密钥或未获许可的素材。

| 设置或行为 | 具体边界 |
| --- | --- |
| `E2B_DAILY_LIMIT` | 每个用户跨项目滚动 24 小时，默认 12 次，0 禁用。按发放的执行许可计数 |
| `E2B_SANDBOX_TIMEOUT_SECONDS` | 默认 180 秒，范围 60–300 秒，超时请求销毁。单条 Python 命令最多 90 秒 |
| 输入、执行和输出 | 最多 6 个输入、合计 32 MiB。代码最多 16,000 字符。只读取 `result.txt` 或 `result.png`，分别限制 12,000 字节和 8 MiB |
| 权限和清理 | 需要 `agent.run`。图像输出还需要 `generation.trigger`。执行中周期检查授权，结束后请求销毁，失败时检查云端存活状态和超时策略 |

沙箱创建成功后、上传文件前还会重新确认原件、成员权限与审批内容。传输期间和命令执行前复核成员与租约，失去权限后停止后续传输。创建时显式关闭网络并设置到期销毁，程序结束主动清理。销毁没有得到确认时，保留实例 ID 与预计过期时间供排查。

审批后执行中断时查 `sandbox_execution` 和原审批。已发出创建或命令请求且结果不明会标记中断，不能据此自动再开一个收费沙箱。沙箱不承担跨日保存工作区的职责。

### 对话如何跟踪长任务

关闭任务详情时，工作台直接使用对话流的进度。断线会重新订阅，过期后要重新登录。打开详情后请求 `GET /api/v1/projects/{project_id}/production/runs/{run_id}?view=inspector`。服务端只投影进度、资源用量、当下需核对的计划、候选、差异和错误，省去普通步骤的上下文与历史回执。完整 API 仍按旧格式返回。

有 `cursor` 时可携带 `known=<cursor>` 再查。服务端每次重新校验权限。版本、语言和步骤都没变时返回 204，无需解析响应体。是否能重试还取决于其他账本的额度错误不会返回游标。客户端按项目、运行和语言缓存，收到更高的事件序号或修订时短暂合并更新。活动详情接有对话快照时，兜底查询间隔为 30 秒。

对话 SSE 增量订阅使用独立的版本检查。稳定等待时，每次探测仍校验登录、成员和对话归属。到刷新时间后，同一条查询额外比较运行、任务和已关联生成任务的变动，覆盖批次里没显示的条目。没有变动就省去任务正文、检查点和回执。在此期间每 30 秒重新读取一次，处理旧写入者未更新时间戳的情况。已有成功回执、部分产物、执行中的动作或缺少来源信息时，继续核对活跃消息及其产物。连接恢复后先取完整消息页。

## 排查一个停在队列里的任务

以下命令在 `backend` 下执行。先看汇总和指定运行，再按需要查 Temporal。汇总使用固定 3 条查询，只给出最多 20 条异常信号样本，不下载所有历史或模型输入。

```sh
python -m app.maintenance agent-status
python -m app.maintenance agent-status --run-id RUN_ID
python -m app.maintenance agent-status --run-id RUN_ID --temporal
```

第三条命令会先释放数据库连接，再对已验证目标发起一次 [Describe 请求](https://python.temporal.io/temporalio.client.WorkflowExecutionDescription.html)。它不依赖 Worker 应答，不取完整历史。两次采样之间状态可能变化，必要时重复确认。

| 看到的状态 | 后续动作 |
| --- | --- |
| `action_limits_here` 中某项 `active` 已达到 `limit` | 对照 `max_parallel` 和正在运行的任务数，区分本运行已满、共享额度用完和执行器排队。仅列出本机配置启用且适用的共享限制，其他机器配置需核对 |
| `configured_here=false` 或 `misrouted` | 核对运行原来的目标、命名空间和队列。恢复原 Worker 或在正确环境检查 |
| `worker_ready=false` | 查 Worker 进程、集群连通性、认证、轮询队列与数据库。API 健康不代表执行器可用 |
| `missing`、`overdue` 或 `retrying` | 核对待投递记录和重试时间。在确认目标正确、连接恢复后，必要时补发检查信号 |
| `wake.attempts=0` 且时间在未来 | 成功投递会保留低频的兜底唤醒。这个时间不是视频的预计交付时间 |
| `execution.status=unavailable` | 可能尚未创建工作流、历史已过保留期或集群不可用。结合数据库和安全错误码判断 |
| `workflow_task` 等待启动、反复尝试 | 查协调队列轮询、宿主机负载和历史回放耗时。检查 `history_events` |
| `activities[].state=scheduled` | 看 `activity` 是 `inspect` 还是 `dispatch`，检查对应队列、Worker 数量及可用槽位。未开始的活动没有占业务租约 |
| `activities[].state=started` | 比较从调度到启动、启动至今、最近心跳的毫秒数。检查阶段很短，可以没有心跳 |
| `waiting_job`，活动列表为空 | 在等异步结果。查看 `media` 里的提交、查单或人工核对状态。等待时协调器可以完全空闲 |
| `waiting_candidate`、`waiting_review`、`waiting_input`、`waiting_plan` | 回到原对话处理指定版本。审批前核对主体、范围、素材和费用 |
| `expired_leases` 非零或 `uncertain` | 先核对尝试和副作用回执。外部提交结果未知时不要重新购买 |

确实需要补发检查信号时，先预演并核对运行 ID，再用相同列表加上 `--apply`。每次显式指定 1 至 128 个运行，重复 ID 合并。任一 ID 不存在、跨目标、已结束或由本地调度时，整批拒绝写入。每批只锁定列出的运行，更新信号表。不恢复暂停、不代替审批、不直接重发模型请求。唤醒后，仍在执行中的流程会按原有权限、租约和预算继续工作。

```sh
python -m app.maintenance agent-wake RUN_ID
python -m app.maintenance agent-wake RUN_ID --apply
python -m app.maintenance agent-wake RUN_A RUN_B RUN_C
python -m app.maintenance agent-wake RUN_A RUN_B RUN_C --apply
```

### 多次保存后再制作

创作对话可在同一运行内使用 `outline` 记录 2 至 16 个相连的步骤。可选项来自用户能访问的小说与首章、追加章节、剧本、分镜、资产、设定和提示词保存工具。通过 `media.plan` 汇总独立媒体报价。之后可选新建时间线和导出。只问价格的请求不能启用该路径。需要并行、依赖图、工程候选或其他工具时，仍然可以使用完整制作计划。

- 该顺序由模型根据用户意图提出。它不授予写入权限或预算。开始时固定工具契约，真正执行和审批时再次校验。尝试提前结束、绕过审批、换工具执行、强行委派或提前提交制作都会被拒绝。
- 每次确认提交文件的同一笔事务推进步骤。只同意一项就只保存一项。退回后停在这一步，等待修改说明或停止指令。已保存内容保留。
- 相邻步骤之间，新小说和首章、章节改编的剧本、剧本场次新增的分镜按服务端文件标识和版本衔接。唯一来源由普通只读工具取回。多个场次时模型需要选中并读取正确的场次。读取和审批之间发生更改，原提案即失效。
- 从新分镜接到媒体制作时，对其版本批量复核。提交报价和确认前各检查一次。下游生成仍只受已确认的参数及预算约束。进度以保存结果和媒体交付为准，报价通过时不算交付。

### 从分镜到单条成片

顺序计划可以用 `media.plan`、`project.create_timeline`、`media.export_timeline` 结尾。省略导出时只保存时间线。如果只要原片，媒体计划仍是最后一步。以下约束用于同一批原片直接剪辑的场景。

1. 每个生成子任务只产出一段视频。已有分镜时，逐个绑定已批准的时长、通道支持的参数和位置。报价页展示镜头与导出设置。改画幅、分辨率、时间线名称和静音选项不重写媒体请求。过期报价仍然要重审。原计划没有导出时不能在确认中增加导出。
2. 等待全部原片验收完毕，按计划顺序制作剪辑提案。每个输入都有生成记录、内容哈希和实际可用时长。检查容器、音视频轨和实际画面时间戳。缺少时间戳的旧视频验收记录不能直接复用。缩略图未完成时，允许按同一文件和同一物理版本的完整解码回执核对时长。
3. 提案保存前可以查看原片。退回后等待新的修改要求，已结算的原片保留。批准会保存一条新时间线。如果还确认了导出，只允许导出本次批准的时间线修订、片段顺序、入出点、转场和输出参数。文件或修订已变更时停止执行。
4. 本地渲染意图已保存但没有任务时，持锁核对原审批、请求键与预留。确定还没有入队才可按同一请求键重试。已入队时只重新关联原任务并消耗待执行动作。详情中可通过 `task.safe_recovered` 和 `task.job_recovered` 区分。
5. 成片通过检查后，普通交付不再调用语言模型。执行器按实际时长和尺寸生成答复，仍走同一套权限、交付文件和技术验证。若计划另有创意质检或人工采用要求，必须分别满足这些条件。导出不执行定剪、采用或对外发布。

质检按同一轮有效的依赖、子任务和有效用户决定复核。历史材料在原步骤可查。旧汇总里复制的内容不能恢复已被替换的依赖。质检报告固定交付文件的身份、数量与顺序，重新排序后要按新的顺序复核。生成文件已通过技术检查也不能代替对画面、对白和剧情的审阅。

### 保存的条目很多时

模型请求保留最近 24 条保存记录。每完成 64 条，执行器在同一事务写入 `task.saved_page` 事件，步骤状态仅保留页序号及最近的 64 条。对话中的旧任务升级后，从仍存留的记录开始计数。已在旧版本被截断的更早条目需从项目目录或原始审批记录核对。

使用 `production.read_result` 读取本步骤或有效的直接依赖和子任务。`offset` 同时定位回执链接与保存的文件，每次返回至多 12 个文件，继续查询用 `next_saved_offset`。`message_offset` 独立定位答复，`output_offset` 独立定位已校验的媒体引用。模型拿到文件标识仍需检查版本与授权。审批和技术验收不能互相替代。备份、还原时保留 `production_event` 及其原始顺序。

### 区分参数纠错和业务重试

- 看到 `requested_tool` 与 `capabilities.discover`，表示模型跳过了加载参数说明这一步。这次只读取可用工具的说明，原调用参数被丢弃。需要下一次模型决定和正常的权限审批。仅适用于有权限的普通读取及需审阅的创作提案。
- 看到 `invalid_tool_arguments`，表示输入在处理函数运行前被拒绝。错误只返回允许显示的字段路径和类型。连续纠错共用 `max_retries`，即使每次更换输入也不会一直尝试。超过上限时查看所选工具和最近一次字段提示。
- 已发给上游且受理不明的请求不能当作参数错误重试。先找上游请求号和回执。只有交付选择格式错误时才可重选已存在的文件。没有可用产物时不进入重选循环。

### 失败时先找哪一条记录

| 中断位置 | 安全处理 |
| --- | --- |
| 模型已返回，尚未调工具 | 使用已保存的结构化决定，复核上下文、记忆和工具版本。依据变更后重新判断 |
| 本地处理或导出，准备入队时崩溃 | 先按原任务、修订和规范化参数找回原任务。仅在原租约失效、未绑定任何资源且本地事务确实没有写入时，允许在重试额度内继续入队 |
| 外部创建超时，无法确定是否受理 | 保留不确定状态、预算及请求标识。向供应商核验。不要切路由重提或按失败退款 |
| 已有外部任务号，查询或下载中断 | 用原路径和句柄重试安全读取。普通策略最多重试 8 次。长流程对可恢复错误最多 48 小时或 256 次，前 8 次之后采用约 15 分钟加错峰间隔。查询与下载分别计数 |
| 已受理，还在排队 | 释放应用执行槽位，由到期队列继续查单。排队不代表上游已失败。上面的 48 小时限制针对连续读错误 |
| 有成功回执但没有可以读取的产物 | 检查对象存储和结果索引，核实原任务是否还能取回。只使用原任务的回执恢复操作 |
| 解码中断或收到迟到结果 | 复用相同输出做技术验证，写回时再次检查租约、目标和版本。旧尝试不能改变当前选择 |

## 升级与回退

每组常驻进程应使用固定版本的代码和依赖。同一 Worker 存活时不要在其运行目录覆盖源码。它可能已经受理了一项制作，直到数小时后才用到另一段逻辑。当前 Worker 会在启动时一并加载执行、沙箱和校验模块。复验时也应使用固定检出或镜像，避免将多个版本混在一轮长测中。参见[本地复验记录](VALIDATION_2026_12.md)。

此版本包含从 `0084_temporal_orchestration` 到 `0100_task_preview` 的增量迁移。`0097_import_wait` 允许等待入库，`0098_media_leases` 给素材与识别增加独立执行权，`0099_asr_receipts` 保存转写写入回执，`0100_task_preview` 将流式文字预览从任务检查点分离。先停止旧 API 中的素材和转写线程，再切换至支持执行令牌的新版本。自管的外部进程也要一起停止和升级。使用 `alembic current`、`alembic heads` 核对目标版本。不要将新旧领取逻辑同时运行在同一队列上。

已批准的计划固定工具参数结构、实现版本和输入。即使是给 `project.browse` 和 `project.read` 增加字幕类型，旧计划的契约校验也可能失败。先处理待批事项或保留兼容版本处理存量。遇到契约变化时重新规划并确认，不要改写旧审批摘要。历史可回放与工具仍能执行要分开检查。

1. 备份数据库和对象存储，核对对象可读。保留旧应用镜像、旧队列和 Temporal 历史。核对迁移前后目标配置，特别是已在运行的历史任务。
2. 在候选版本环境中对代表性长任务、等待审批、取消过的任务分别执行回放。跨大量历史时显式调整上限。
3. 更新 API、Worker 和生成执行器，确认 `/health/ready`、投递积压和运行进度。先用隔离项目验证一条可撤回的短流程。
4. 如需停止接入新工作流，将新运行改为 `local`。让原目标的 Worker 保持运行直至存量任务处理完毕，生产 Compose 可保留 `COMPOSE_PROFILES=temporal`。涉及暂停、等待用户或跨天查单的任务也要保留。
5. 回退镜像前用目标版本验证历史兼容。还有未完成任务时，不要直接删除新表、清空队列、回退数据库或重置 Workflow。恢复备份时先停止写入并核对上游已受理任务及账本差异。

```sh
python -m app.maintenance agent-replay RUN_ID
python -m app.maintenance agent-replay RUN_ID --max-histories 256
```

回放校验业务 ID、Workflow 类型、目标、队列和首个输入，用 [Temporal Replayer](https://python.temporal.io/temporalio.worker.Replayer.html) 逐段检查当前代码。它只读保留期内可见的历史，不调用活动。默认最多 128 段，超限会明确失败。新建执行将 128 个协调轮次作为启动参数，旧的单参数历史沿用原先的 256 轮规则。工作流会在适当的边界 [Continue-As-New](https://docs.temporal.io/develop/python/workflows/continue-as-new)，一个业务运行可跨多段历史。业务事件和支出记录仍在 PostgreSQL 中。

回放报告中 `coordinator` 汇总保留段内的工作流任务计数。`longest_queue_ms` 是能配对的调度至开始的最长间隔，`longest_execution_ms` 是开始至完成、失败或超时的最长间隔。`timed_out` 包括未能按时开始的协调任务。它们反映调度器表现，不含模型的实际响应时长。结合 `agent-status --temporal` 查看当前活动排队和最近一次心跳。即使运行最终成功，也应调查反复超时的历史。

## 在隔离环境复验

使用干净检出、独立 Python 虚拟环境、Node 22 或更新版本、Chrome 和 Docker。不要加载线上环境文件或供应商密钥。以下演练使用本机构造的对话与生成服务、独立的 PostgreSQL 和 Redis、新建的 Temporal 开发服务。需要能启动容器和绑定回环端口。镜像需预先在本机可用，演练使用 `--pull=never`。不要设置 `PYTHONOPTIMIZE` 或使用 `-O`。

```sh
python -m pip install -e './backend[dev]'
npm ci --prefix frontend
npm run build --prefix frontend
npm install --prefix /tmp/inspiration-browser --no-fund --no-audit playwright@1.57.0
export PLAYWRIGHT_MODULE=/tmp/inspiration-browser/node_modules/playwright/index.mjs
docker pull pgvector/pgvector:pg16
docker pull redis:7.4.2-alpine
docker pull temporalio/temporal:1.10.2
docker pull python:3.13-slim
```

在 Windows 下把 `PLAYWRIGHT_MODULE` 设为 Playwright 对应的本机 `index.mjs` 绝对路径。对话测试使用已安装的 Google Chrome。FFmpeg 默认取自 Python 包，可用 `FFMPEG_BINARY` 指定支持 H.264、AAC、字幕和转场的版本。以下命令从仓库根目录运行。

```sh
python backend/scripts/verify_workflow_recovery.py --temporal --users 8 --shots 12 --shared-project --schedulers 2
python backend/scripts/verify_agent_chat.py --restart-after-close
docker build -t inspiration-backend:drill backend
python backend/scripts/verify_agent_containers.py --image inspiration-backend:drill
```

1. 第一条演练检测并发用户、同一工程、丢队列、执行器中断、回执读取超时、唯一生成和结算，最后用 SDK 回放。第二条走真实页面、API、调度、审批与媒体处理，重启后通过新的 Chrome 会话核对。截图默认写入 `test-results/agent-chat/live`，可通过 `ARTIFACT_DIR` 指定隔离目录。
2. 后两条仅构建并演练本地容器镜像。脚本使用独立 Docker 网络检查没有 Worker 时的持久排队、恢复和就绪状态变化。它不需要访问正式项目或集群。
3. 需要实时时长证据时，给第一条追加 `--soak-seconds 50400 --restart-rounds 5 --extended-outage` 做 14 小时演练。给第二条追加 `--detached-seconds 79200` 做 22 小时浏览器离线和过期凭据检查。主进程需要一直保留，用来模拟上游、控制故障和做最终审计。正常退出会清理临时容器。不要在共享环境批量删除 Docker 资源。
4. 加速时间演练需要本地可执行的 Temporal 测试时钟程序。将 `TEMPORAL_TEST_SERVER` 指向它，用隔离的 PostgreSQL 测试库运行 `backend/tests/test_harness_temporal_week.py`。未配置时，带时钟的用例会跳过。两个连续制作场景依次等待 3 段或 7 段各 24 小时的视频，中间加入 8 小时人工等待、重复回复和 Worker 替换。七段场景还要在早期回执离开最近十步后读回产物标识。`TEMPORAL_TEST_CLI` 则用于依赖本机 Temporal CLI 的独立测试。
5. [手动工作流](../../../.github/workflows/agent-drill.yml) 包含前两项短演练和业务备份恢复演练，使用只读仓库权限。脚本不会主动触发发布。运行结果要区分本地进程、容器镜像、托管 CI、生产集群和外部供应商，不能互相替代。

浏览器脚本覆盖 16 次运行，包括记忆提案、保存故事、隔离计算、并行视频、画布依赖、局部重绘、镜头与角色候选、工程退回与采用、送审、时间线修改与导出、定剪、录音入库、字幕校对发布、批量询价和多镜头分镜审阅。还会在工作流等待时关闭 Chrome、重新登录后核对结果，检查控制请求重复发送和丢失校对确认时的恢复。

浏览器验收保留真实的 SDK 编解码、数据库、浏览器、视频处理和工作流。模型决策使用固定的结构化脚本，视频上游由回环服务模拟。E2B SDK 的 API 和沙箱地址都指向回环服务，在禁网容器里执行测试程序。该检查覆盖协议和应用授权，无法证明真实云模板、供应商可用性、跨区域时延或计价。

### 在本地替换自托管的 Temporal 和历史库

准备支持 `configs.content` 的 Docker Compose、已构建的后端镜像和前述数据库镜像。以下使用与 [Temporal 自托管文档](https://docs.temporal.io/self-hosted-guide/deployment) 一致的 Server 和 Admin Tools 分工，参考 [PostgreSQL 样例](https://github.com/temporalio/samples-server/blob/main/compose/docker-compose-postgres.yml)。在仓库根目录执行。

```sh
docker pull temporalio/server:1.32.3
docker pull temporalio/admin-tools:1.32.3
python backend/scripts/verify_agent_containers.py --image inspiration-backend:drill --postgres-history
```

脚本按次创建隔离网络、随机凭据和独立卷，[Compose 文件](../../../deploy/temporal/compose.yml) 不向宿主机发布端口。使用另外一个 PostgreSQL 实例保存工作流及可见性数据，站点业务数据保留在应用库。验收脚本负责创建和清理自己的资源，应用和 Temporal 均不连接开发环境或线上集群。

1. API、生成执行器启动，暂时不启动 Temporal Worker。重复提交一条 HTTP 请求，核对只有一条业务运行和唤醒记录，尚未执行动作。
2. 重发暂停命令，启动 Worker，确认工作流进入已记录计时器的等待状态。停止 Worker，强制停止并重建服务端和历史数据库容器，保留数据库卷。
3. 在 Worker 仍未启动时，读回原执行 ID，按事件顺序对比已存在的历史摘要。重发同一条恢复请求，再启 Worker。核对同一执行最终结束，只有三次离线动作，生成任务、积分预留和账本流水均为零。
4. 再次停止 Worker。过期心跳须令就绪探针变为不可用。恢复后再查已完成的任务，核对没有重复动作。

该环境只有一个 Temporal 节点，未配置外部访问认证、高可用或备份。集群内部网络仅供本机隔离验收使用。测试命名空间 `inspiration-local` 的已关闭历史保留期为七天，与运行期限分开设置。测试结束后清理临时卷，所以不会长期保存这次历史。生产部署需独立安排访问控制、监控、数据库容灾与容量，参见 [Temporal 生产检查表](https://docs.temporal.io/self-hosted-guide/production-checklist)。


需要用本机的 Python 和浏览器访问同一类自托管环境时，另外两种演练也可加 `--postgres-history`。它们临时叠加[回环端口配置](../../../deploy/temporal/compose.loopback.yml)，在专用 Docker 桥接网络上关闭 IP 伪装，只将 Temporal 前端绑定到 `127.0.0.1` 的一个随机端口。历史库只连接内部网络。适用于本机 Docker Engine，不要把 `DOCKER_HOST` 指向远程主机。

```sh
python backend/scripts/verify_workflow_recovery.py --postgres-history --users 5 --shots 11 --shared-project --schedulers 2
python backend/scripts/verify_agent_chat.py --postgres-history --restart-after-close
```

第一条在验收和轮询过程中中断执行器，清空临时 Redis 队列，重启应用数据库并重建 Temporal 和历史数据库容器。用 `--soak-seconds 45000 --restart-rounds 4 --extended-outage` 可以延长到约 12.5 小时，再重建四次。第二条在画布的第一段视频受理后关闭浏览器和服务，再验证后续节点与正常交付。两条都要求所有工作流成功关闭、可回放且通过业务审计。长时间演练要保留脚本父进程及其临时目录，父进程承担模拟上游和最终对账。

### 只有业务备份时怎样复验

优先保留并恢复原有 Temporal 历史。下面的演练假设旧集群已经停用、业务库与媒体备份一致，所有上游提交都能逐一核对。只在脚本创建的临时环境运行。两个命令分别使用开发服务和 PostgreSQL 版服务，选一个即可。它们不接收外部备份文件、连接地址或真实供应商账单。

```sh
python backend/scripts/verify_agent_restore.py
python backend/scripts/verify_agent_restore.py --postgres-history
```

1. 三个账号在一个工程中提交 15 个视频。取回两个结果后，在查单和产物校验期间终止工作进程。等待所有写入者退出。核对独立的模拟供应商流水、两份输出和 13 笔未结预留。
2. 通过 `app.maintenance.backup` 导出同一快照内的业务库和不可变素材，使用源容器同版本的 `pg_dump`。核对哈希清单，销毁源应用库、队列、全部 Temporal 历史和原始素材目录。
3. 在另一个空库中使用 `pg_restore` 的单事务模式。默认 `public` 已存在，只在恢复清单里排除其创建条目。还原应用存储，按内容哈希复核每个文件。生成服务的加密密钥和逻辑调度目标由演练保留。检查新 Redis 和新 Temporal 为空。
4. 分别预演、两次提交同一批唤醒。确认只有三行信号，业务标识、任务状态、原回执和积分流水保持不变。启动两组调度和执行进程，用原业务运行 ID 建立新的工作流历史。等待旧校验租约失效，核对每个任务的一次提交、一次输出、一次结算，并回放新历史。

该路径不能重建丢失的旧工作流历史，也不能补全备份后才发生的外部扣款。实际恢复见[备份和恢复说明](../../59-运行可靠性与部署修复.md)。先隔离所有旧写入者，包括旧工作节点和队列消费者。在任何 API 或调度器启动前，逐一比对供应商实际受理记录、业务库、支付流水和备份后的变更。模拟供应商提供完整账本，真实供应商可能不具备同等查询能力。无法核实的记录保留停机或隔离状态处理，不要直接唤醒、切换线路或再次提交。即使没有手动补发，数据库里原有的到期投递也可能在服务启动后自动执行。

### 用本机模型复验

本机准备好可信的 `llama-server`、GGUF 文件和 Temporal CLI。不要把密钥写进命令。下例从仓库根目录运行。使用前面安装的开发依赖及 PostgreSQL、Redis 两个本地镜像。所有选项都可以指向本机已有文件。

```sh
python backend/scripts/verify_agent_model.py \
  --llama-server /opt/llama/llama-server \
  --gguf /opt/models/Qwen3.5-4B-Q5_K_M.gguf \
  --temporal-cli /opt/temporal/temporal
```

三个路径也可由 `HARNESS_LLAMA_SERVER`、`HARNESS_GGUF`、`TEMPORAL_TEST_CLI` 提供。使用本地 GGUF 离线推理，测试服务绑定回环地址。运行器临时创建数据库、Redis、测试用户、工作流和文件空间，退出时回收。模型输出随模型文件、推理程序与硬件变化。小模型可能问错问题或选错工具，这也会导致验收失败。跳过用例不计通过。

| `--case` | 断言 |
| --- | --- |
| `all` | 默认串行运行下列九项 |
| `lookup` | 从项目实际记录读取随机生成的测试资料 |
| `memory` | 用户确认前不写，确认后开启新对话，召回同一用户的记忆 |
| `authoring` | 发起创建小说及首章的提案，拒绝写入后不保存草稿 |
| `edit` | 读取选中的镜头，确认后修改名称，另一位编辑改名后新对话读取新值 |
| `storyboard` | 从真实镜头目录取出两条记录，确认前不写，确认后核对两种时长和未修改字段 |
| `price` | 选择路由模型，给两项只读报价，不创建生成任务、预留或审批 |
| `video` | 汇总双镜头计划，确认后独立提交，倒序回执，检查交付与结算并回放 |
| `journey` | 同一对话中确认个人偏好，按原文创建小说和首章，读取指定章节改编剧本，读取新场次添加两镜，再合并报价并交付两段模拟视频。四次写入分别审批，复核实际数据库记录与五条工作流历史 |
| `chain` | 一条用户目标实现新建小说、关联剧本、新建两镜和视频生成。其余用户消息只做确认。每次检查同一运行、来源版本、未授权写入、内容和进度，最后复验两段视频和两笔结算 |

给 `video`、`journey`、`chain` 或 `all` 追加以下参数进行真实等待。选择 `all` 时只在 `journey` 中等待一次。每段默认零秒，最长七天。时间较长时需保持测试机、容器与 Temporal 服务可用。退出这个临时测试进程会释放环境。生产环境的恢复由独立的持久化服务承担。

- `--approval-seconds 48900` 在计划待批期间停止 Worker。模拟另一位编辑修改生成要求，保持原价，检查旧确认及其重发只能触发一次报价刷新。新确认才可执行。
- `--accepted-seconds 50400` 在模拟视频服务已受理两个请求后停止 Worker。恢复时核对相同的工作流执行、任务标识、上游句柄及冻结积分。
- 任一段单独超过 12 小时，检查旧登录被拒绝，签发新的测试令牌后仍能看到同一对话。超过两分钟的等待将启用本机模型空闲卸载，要求推理程序支持 `--sleep-idle-seconds`。

这些用例使用实际的对话模型推理、应用 API、数据库、Temporal 本地服务与媒体校验。视频服务返回测试片段，使用测试积分账本，不调用云视频或 E2B。生产模型质量及上游真实服务需要独立验收。

### 用浏览器跨重启复验

在仓库根目录先构建 `frontend/dist`。准备本地 Chrome、Playwright、本机语言模型、PostgreSQL、Redis 和上述 Temporal 服务镜像。可用 `PLAYWRIGHT_MODULE` 指向本地安装的 Playwright 模块，`ARTIFACT_DIR` 指向单独的临时截图目录。只在隔离的本地环境运行。示例在受理后实际等待 45 秒，再在成片剪辑待确认时等待 30 秒。

```sh
python backend/scripts/verify_agent_creation.py --postgres-history --accepted-seconds 45 --assemble --cut-seconds 30
```

从一次用户消息开始，依次在浏览器核对小说首章、剧本和来源、两条分镜、报价、剪辑和导出。关闭浏览器及工作进程后重启业务库、Redis、Temporal 历史库和服务端。带 `--assemble` 时分四次打开浏览器，最后两次不启动语言模型。用 `--cut-seconds` 单独延长原片验收后的离线时间。重登时核对同一个对话、审批内容、两段素材的任务编号和哈希，并确认审批前没有创建时间线。视频上游使用本机 HTTP 替身。检查两个请求、两笔结算、两段原片以及唯一导出文件。解码导出文件的实际画面和音频，验证两段测试片的次序和静音。去掉 `--assemble` 可以只验收原片，去掉 `--postgres-history` 可以改用本机 CLI。每次运行使用新的隔离空间，结束后自动清理服务。
