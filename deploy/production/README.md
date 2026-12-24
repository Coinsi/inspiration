# 4 核 / 4GB 单机部署

独立生产栈 `inspiration-production`，不读取本机开发 `.env`，不启动 MediaCMS、WISE 或旧推理服务。原文件使用 MinIO 对象存储，API 和单并发 Celery worker 共用持久暂存/导出目录；PostgreSQL、Redis AOF、MinIO 各有独立卷。项目默认只发布 `127.0.0.1:18080`，公网 80/443 由 1Panel 的 OpenResty 管理；MinIO 的 9000/9001 仅监听宿主回环地址。

MinIO 由 GitHub 从官方源码固定提交 `7aac2a2c5b7c882e68c1ce017d8256be2feea27f` 构建，不拉取已失效的旧 MinIO 镜像。基础镜像只在首次安装或明确升级中间件时构建，普通业务更新不构建、不传输它；源码和许可证来源记录在镜像标签及 `/usr/share/doc/minio/LICENSE`。MinIO 内存上限 512MiB，Go 软内存目标 384MiB；需按实际上传负载观察。

## 首次准备

1. 服务器安装 Docker Compose、Python 3、flock，保留至少 3 GiB 空闲空间。
2. 将 `runtime.env.example` 按实际情况生成到 `/opt/inspiration/runtime.env`，权限 `600`。生产密钥必须随机生成并单独备份，密码使用十六进制避免数据库 URL 编码问题。
3. 将 `release_manifest.py`、`release_retention.py`（权限 600）和 `receive-release.sh`（权限 700）安装到 `/opt/inspiration/`，均由 root 所有。已有站点按下文初始化成功记录后再切换接收器。这三个文件独立安装，发布包仅更新版本目录。为 GitHub 单独生成 SSH 密钥，服务器 `authorized_keys` 中使用 `restrict,command="/opt/inspiration/receive-release.sh"` 限制此公钥，不能复用个人登录私钥。
4. 配置 GitHub `production` 环境的 Secrets：`DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_SSH_KEY`、`DEPLOY_KNOWN_HOSTS`。known_hosts 应来自已核对的服务器主机密钥，不能在流水线中盲目信任新密钥。
5. 首次安装准备固定 MinIO 镜像：`docker build -t inspiration-minio:source-7aac2a2c5b7c deploy/production/minio`（可在独立机器构建后传入）。服务器须可访问 GHCR 的 HTTPS 镜像下载入口。
6. 手动运行 `Deploy production` 首次部署，或推送到 main 等待 `Regression checks` 全部通过后自动部署。手动运行用于首次部署与排错，不会等待另一条测试流水线。

后端全量回归按完整测试文件分成四组并行，每组有独立 PostgreSQL，所有组通过后才发布；不在共享数据库上并发执行。分组保持文件覆盖完整，保留慢测试耗时供后续调整。

GitHub 构建 API、前端镜像并推送 GHCR，两个镜像都有持久构建缓存。自动发布直接使用同一次成功回归检查的前端产物，手动发布才重新编译前端。`public/media` 在独立镜像层，页面修改不重复传输大视频。服务器接收小型发布清单，按固定 SHA256 摘要拉取缺失镜像层，不在生产机编译。只有 main 的 push 检查成功才自动部署，PR 不部署。

镜像保持私有。仓库范围、当次运行有效的 GITHUB_TOKEN 仅经已有加密 SSH 传入临时目录；拉取完成立即删除临时 Docker 配置，异常退出也清理，不写入长期凭据或发布目录。`release.tgz` 含短期凭据，禁止上传为 Actions artifact。接收器校验提交、仓库白名单和固定摘要，并拒绝路径穿越、链接及重复文件。

首次发布需要下载基础层，仍可能较慢；后续才享受缓存和增量传输收益。应分别观察构建、推送、拉取和切换阶段耗时。

## 运行与更新

### 图片与视频参考（video.v1）

无需另配参考图域名。系统从提交请求的 HTTPS 站点地址自动获取域名并保存到任务快照，后台生成 worker 使用该地址生成临时链接。更换域名后，新提交和主动重试的任务自动使用新域名；已提交任务仍使用原地址，应保留旧域名直到这些任务完成。API 和 worker 使用同一正式 `SECRET_KEY`（至少 32 字符）。域名须允许供应商访问 `/api/v1/generation-references/*`，不可被登录页或防机器人验证拦截。

公网入口必须校验 Host 属于该站点并覆盖转发协议，参考 `openresty-site.conf.example`。应用只使用经 ASGI 代理处理后的协议和 Host，不直接相信客户端的 `X-Forwarded-Host`。API 不直接开放公网；本机 HTTP、私有 IP、没有请求来源的旧后台任务不会被当作可公开的素材地址。使用 HTTPS 域名重新提交即可生成新快照，不需要修改代码或环境变量中的域名。

在模型渠道设置中，按该模型的上游文档分别填写“最多参考图片数”和“最多参考视频数”（0 表示关闭；适配器最多 14 张图片、10 个视频，工作台每次最多选择 8 项素材）。只有明确支持视频参考的模型才启用视频数量，例如渠道的 `S-2.5-满血`；不要给只有图生视频能力的模型开启视频参考。图片与视频可以混选，图片用 `kind: image`，视频用 `kind: video`，用途均为 `reference`。仅有图片时使用 `image_to_video`；包含视频时自动使用 `video_to_video`。本接入不声明首尾帧角色或音频参考能力。本地访问仍可文生视频；需要公网素材的生成会提示通过 HTTPS 网站提交。

提交时服务为已授权的参考素材生成一小时有效、仅能读取该文件的签名链接；不会向供应商发送用户登录令牌，也不会公开整个素材库。视频支持 MP4、WebM、MOV，采用分段流式读取并支持 Range/HEAD，不会整段转成 base64。反向代理日志应避免记录此路径的查询参数。图片的 `gpt_image` 接入则直接使用图片编辑接口上传参考图，不需要公网地址；同样需确认上游模型支持 `/images/edits` 后再设置参考图上限。

先在 1Panel 安装 OpenResty 并创建反向代理网站：域名 `coinisi.com`、代理地址 `http://127.0.0.1:18080`。参考 `openresty-site.conf.example`，保留 1Panel 生成的证书、ACME 和日志配置，设置 260MiB 请求上限、300 秒代理超时、关闭请求/响应缓冲，并覆盖转发客户端 IP 和协议。项目内部 Nginx 只信任回环及 Docker 默认 172.16.0.0/12 的代理来源；使用自定义 Docker 子网时应相应调整。项目不负责重启或重写面板管理的 OpenResty 配置。

旧版本从公网 80 直出切换时，先确认 OpenResty 安装准备与回退路径，再设置私有 runtime.env 的 `WEB_BIND=127.0.0.1`、`WEB_PORT=18080` 并重建 web 服务释放 80。不要在 OpenResty 已占用 80 后把项目重新改回直出。后续 GitHub 发布会继续使用内部端口，不争用 OpenResty 的 80/443。

域名 A 记录指向服务器公网 IP；修复错误的 NS/解析区以及旧 AAAA 记录后再在面板申请 HTTPS 证书。上线前可以通过 IP 或本机 Host 覆盖验证代理，域名尚未正确解析时不能宣称 HTTPS 已完成。

首次安装不创建 demo，也不自动创建正式用户。公网账号密码注册已开放，注册接口配置请求体大小限制与访问限流，应用层另有限流；新注册用户为普通账户。可执行 `python -m app.modules.website.admin grant 用户名` 为指定账户授予平台管理权限。邮箱验证和邮件找回密码尚未接通。

新镜像先在旧版本仍服务时拉取。镜像摘要未变时复用容器，纯前端更新不停止 API/worker、不执行备份或迁移。后端更新优雅停止 worker 并备份数据库。迁移文件指纹变化或首次从旧协议升级时，执行停写、备份和迁移流程。120 秒优雅退出不能保证任意长任务完成，后端更新应选任务空闲期。

未改变数据库结构的更新若健康检查失败，会尝试恢复上一版本应用；发生结构迁移时不自动回滚数据库。只有健康检查成功才更新 current-release。检查 `/opt/inspiration/backups`、日志和数据库版本后再决定数据库恢复方式。

### 本机镜像保留与回滚

接收器在健康检查成功后更新 `/opt/inspiration/successful-releases.json`，按成功顺序保留当前版本和前两个不同版本。重复发布相同提交只更新顺序，失败或跳过的发布不占名额。多个版本共用的镜像只保存一份。

新站点从首次成功发布自动开始记录。升级已有站点时，先安装两个 Python 文件，在发布空闲时从部署日志的 `Deployment healthy` 核对最近三次成功的完整提交号，按从新到旧的顺序初始化，首项必须与 `current-release` 和 `current` 一致。不要用目录时间推断。初始化只校验并写入名单，不清理镜像。

```bash
cd /opt/inspiration
python3 release_retention.py seed "$CURRENT_SHA" "$PREVIOUS_SHA" "$THIRD_SHA"
python3 release_retention.py plan
```

切换接收器后，下载前自动清理残留镜像并保护即将下载的版本。下载前后均检查至少 3 GiB 空闲空间。新版本健康后轮换旧镜像，失败则沿用上次名单。维护命令和接收器共用 `deploy.lock`。清理失败会输出告警，健康版本继续运行。查看 `plan` 后可用 `python3 release_retention.py clean` 重试。名单缺失、指针不一致或缺少回滚镜像时会停止清理，请先核对部署记录并恢复对应文件或镜像。

清理范围限于本机项目的 GHCR 摘要镜像及旧版提交标签，跳过所有容器（含停用容器）引用和另有标签的镜像。不清理远端镜像、历史发布清单、数据卷或构建缓存。原有数据库备份独立保留七天，备份不包含素材。对象存储与环境密钥需另做异地备份。不要执行 `down -v` 或 `docker system prune --volumes`。

从此前 fs 试用版切换时，先备份 `/opt/inspiration/runtime.env`，设置 `STORAGE_BACKEND=minio`、`MINIO_ENDPOINT=minio:9000`、`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY`、`MINIO_BUCKET=inspiration`、`MINIO_SECURE=false`，保留原加密密钥和 app-data 卷。发布脚本在停写、备份数据库、执行结构迁移之后运行 `python -m app.maintenance migrate-fs-to-minio`：先核验全部本地源文件，再上传并回读校验每份副本，全部成功才提交数据库地址，原本地文件保留。失败会停止发布，不删除源文件；已上传但未提交的孤立对象不自动删除。后续发布重复执行时仅迁移尚为本地地址的对象。

管理控制台可通过 SSH 转发 `127.0.0.1:9001` 访问，凭据位于服务器私有 runtime.env；不要把对象存储管理端口直接开放公网。业务下载仍经过主站鉴权。

生产配置默认单文件 512MiB、暂存总额 2GiB、预留 3GiB；这是业务软限制，不是磁盘硬配额。40GB 根盘仍需监控素材和卷占用。没有域名时仅有 HTTP，正式使用供应商密钥前应补域名和 HTTPS，或使用 SSH 隧道访问。

配置改动随下一次发布生效；运行密钥只在服务器配置，绝不提交仓库。域名/HTTPS 入口以及未来新增服务需要相应基础设施配置，不会仅凭业务代码推送自动出现。

## Google 注册与登录

Google 登录作为独立入口使用现有用户和权限体系。新增迁移包含短期 OAuth 事务表，发布时仍执行现有数据库迁移流程。`/auth/providers` 只在配置完整有效时公开 Google；未配置的安装继续使用账号密码。

在服务器的私有 `/opt/inspiration/runtime.env` 中设置以下五项，不把凭据加入 Git、前端环境变量或镜像构建参数：

```dotenv
GOOGLE_CLIENT_ID=your-web-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-private-client-secret
GOOGLE_REDIRECT_URI=https://coinisi.com/api/v1/auth/google/callback
GOOGLE_FRONTEND_URL=https://coinisi.com
GOOGLE_REGISTRATION_ENABLED=true
```

Google Auth Platform 的 Web 客户端中，JavaScript 来源填写 `https://coinisi.com`，重定向 URI 填写上述完整回调地址。只申请 `openid email profile`。生产使用同一站点承载前端和 `/api/v1`，所有 OAuth Cookie 均使用 HttpOnly、SameSite=Lax 和 Secure；回调后的登录令牌通过同源 POST 换取，不写入 URL。代理应保留 Origin，并覆盖可信转发头。不要缓存 `/api/v1/auth/` 或 `/auth/google/complete`。面板 OpenResty 的回调访问日志也应关闭或去除查询参数，避免记录短期授权码。

`GOOGLE_REGISTRATION_ENABLED=true` 允许已验证邮箱的 Google 用户首次登录时创建普通账户，不授予平台管理员或任何现有项目权限。设为 `false` 后已有绑定仍可登录，已登录账户仍可绑定。此开关独立于账号密码注册，不控制密码注册入口。已有邮箱不会自动合并：用户需先通过原登录方式进入账户安全设置，再主动绑定 Google。Google 创建的无密码账户使用 Google 登录，当前不提供设置本地密码或解绑入口。

正式公开使用前，发布可访问的隐私政策等必要页面并配置 Google 品牌信息，按控制台提示完成发布/验证。客户端 JSON 只提供凭据和允许的地址，不能证明这些控制台设置或真实用户授权已完成。配置后发布新版本，再用浏览器完整验证取消授权、首次注册、再次登录、原账号绑定以及退出。

若另外需要本机测试，应为开发配置独立客户端及相同来源的回调，例如前端 `http://localhost:5173` 和经 Vite 代理的 `http://localhost:5173/api/v1/auth/google/callback`；不能把正式回调与本地前端混用。开发配置不要修改正式服务器的值。

## 对话流式回复与参考素材入口

文字模型请求使用 SSE 接收；浏览器通过已鉴权的对话事件流接收回复进展，原轮询保留作恢复路径。反向代理应关闭该路径的缓冲并保留 `X-Accel-Buffering: no`。供应商若忽略 stream 而返回完整 JSON，仍可接收，但不会获得逐步回复。中断的 JSON 动作不会执行，也不自动重新提交付费请求。

工具按目录发现、按名称加载，每轮最多保留四份完整定义；请求文本有整体预算，超限时优先缩减历史而不静默丢弃用户决策和固定引用。普通聊天采用轻量动作协议，需要工具时进入完整执行协议。

参考图片由适配器按协议传递：支持 multipart 的使用真实文件与 MIME，支持 data URL 的内嵌图片；`video_v1` 仍只接受公网 URL。可在私有运行配置中设置 `GENERATION_REFERENCE_PUBLIC_BASE_URL=https://your-media-entry.example`，该入口必须路由到**保存当前素材的同一个 API 和存储**，提供临时签名素材读取接口。不能把本机配置为另一套生产系统的域名来代替上传。未配置时尝试当前请求的可信公网 HTTPS 来源，均不可用时明确拒绝；不会把私有素材上传到任意第三方图床。模型特有的上传接口和 file_id 需在对应适配器实现，不能仅修改能力声明冒充支持。

## 联网检索与云盘

在创作对话中打开「＋ → 联网搜索」可单次指定网页、图片或视频。默认开关在个人设置中。项目自带的 SearXNG 只在容器内网提供 JSON，启用视频引擎后需更新 search 服务。若设置 `WEB_BRAVE_API_KEY`，应用优先使用 Brave。自定义搜索服务须支持所选的引擎和 JSON 格式。停用联网时将 `WEB_RESEARCH_ENABLED` 设为 `false`。视频只展示可核验的来源和封面，点击后才加载受支持的第三方播放器。部署更新搜索服务时只对内置网关运行公开示例检索，不调用模型，日志只记录数量或异常类别。

### 应用与连接

三家服务初始均关闭。第三方登录、手动选文件、允许助手查找分别授权。普通用户无需填写任何应用凭据。API 与工作进程必须共用稳定的 `CREDENTIALS_FERNET_KEY` 和 `CLOUD_DRIVE_ORIGIN`。生产编排默认使用 `https://coinisi.com`，其他站点请显式设置自己的 HTTPS 源站。更换加密密钥前须迁移已保存的凭据和文档副本。上线前按 [OpenResty 示例](openresty-site.conf.example) 关闭授权回调的访问日志，CDN、监控和错误收集也需排除回调查询参数。

超级管理员进入 [后台 → 应用与连接](https://coinisi.com/admin/connections)，检查回调地址与权限，按需启用单个应用。部署、查看设置、检查配置都不会注册第三方应用或连接个人账户。

- 仅需搜索和阅读飞书文档时，在飞书配置中选「快捷接入」，检查公开服务信息后点「登记并启用」。此操作向飞书登记本站的 HTTPS 回调地址，使用 OAuth 公共客户端和 PKCE，申请 `mcp-tool:docs:search-doc`、`mcp-tool:docs:fetch-doc`、`offline_access`。此模式不提供目录浏览和媒体导入。
- 若需浏览云盘或导入媒体，使用对应平台的开放应用。登记下表中的完整回调地址并取得平台要求的权限后，在后台填写应用编号与密钥。检查配置只核对站点设置和必要字段，正式授权需用测试账户验收。

| 开放应用及兼容变量前缀 | HTTPS 源站后的回调路径 | 应用权限 |
|---|---|---|
| 百度网盘 `CLOUD_BAIDU` | `/api/v1/cloud/oauth/baidu/callback` | 支持自有回调地址的应用，授权范围 `basic,netdisk`，需有下载权限 |
| 飞书 `CLOUD_FEISHU` | `/api/v1/cloud/oauth/feishu/callback` | `drive:drive:readonly`、`docx:document:readonly`、`offline_access` |
| Google Drive `CLOUD_GOOGLE` | `/api/v1/cloud/oauth/google/callback` | Web 应用开启 Drive API 和 `https://www.googleapis.com/auth/drive.readonly` |

未在后台保存过的服务仍读取 `/opt/inspiration/runtime.env` 中的 `_ENABLED`、`_CLIENT_ID` 和 `_CLIENT_SECRET`。后台保存后以数据库配置为准，停用也不会回退到环境变量。更换应用编号或接入方式会清除该应用的旧授权，用户需重新连接。单纯停用保留授权。密钥加密存储，后台不会返回原值。

1. 使用专用测试账号在「个人设置 → 应用与连接」选择「仅手动选择」，用「＋ → 从云盘添加」检查搜索、翻页和导入。旧授权保持手动模式。
2. 在对话中要求查找指定应用里的资料，核对应用与关键词。选择「连接并继续」或「允许并继续」应恢复同一任务。另测「本次跳过」、拒绝授权、刷新令牌、权限被收回、关闭助手查找、断开连接。未配置的服务不开放授权。自动测试使用模拟账号和文件，不能代替正式平台验收。
3. 导入媒体仍受上传额度和格式限制，图片最大 64 MiB，其他媒体最大 256 MiB。UTF-8 文本、Markdown、SRT、VTT、飞书新版文档及 Google 文档以纯文本导入，单份最大 2 MiB。手动每次可引用 4 份文档，助手单次任务最多查找和打开共 24 次、引用 8 个云端来源。云端更新后需重新读取。
4. 被引用的内容会进入模型请求和任务记录。断开连接会删除本站授权，已导入的副本和对话仍保留。要彻底撤销第三方授权，还需在对应平台的账户设置中撤销。

## 长流程任务

单机生产环境使用[独立的 Temporal 服务和历史库](temporal/README.md)。应用发版从服务器私有配置读取调度器，随版本更新应用 Worker。服务端与历史库单独管理。

启用 Temporal 前准备独立的集群、命名空间与任务队列。核对 API、Worker 和生成执行器的目标配置、数据库连接预算、服务端密钥和就绪探针。切换调度器只影响新运行，回退期间需要保留旧目标的 Worker。沙箱按需启用，使用独立的授权和额度。

具体配置、历史回放、队列恢复、演练和回退顺序见[长流程 Agent 运行手册](../../docs/architecture/agent-harness/DURABLE_RUNBOOK.md)。
