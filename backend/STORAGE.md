# 文件存储配置

`STORAGE_BACKEND` 选择新文件写入的位置，默认值仍为 `minio`。本地开发在 `backend/.env` 配置，变量见 [.env.example](.env.example)。请为 API、任务进程和 Temporal Worker 提供相同的配置，重启后生效。

| 后端 | 新文件地址 | 适用配置 |
| --- | --- | --- |
| `minio` | `bucket/key` | 沿用已有 `MINIO_*` |
| `fs` | 本地绝对路径 | `FS_STORAGE_DIR`，多进程部署时需要共享目录 |
| `rustfs` | `rustfs://bucket/key` | 独立的 `RUSTFS_*` |
| `oss` | `oss://bucket/key` | 独立的 `OSS_*` |

小说原文件、图片、视频、音频等共用这套存储。章节与项目关系等结构化数据继续使用数据库。上传暂存、解码、转码和工程打包仍需要本地工作空间。

## RustFS

接入已运行的 [RustFS S3 服务](https://docs.rustfs.com/en/reference/s3-compatibility)。下面的地址适用于本机单独监听 9100 端口的测试服务。使用 API 端口，地址中不写协议或路径。启用 TLS 时设置 `RUSTFS_SECURE=true`。

```dotenv
STORAGE_BACKEND=rustfs
RUSTFS_ENDPOINT=127.0.0.1:9100
RUSTFS_SECURE=false
RUSTFS_BUCKET=inspiration
RUSTFS_ACCESS_KEY=
RUSTFS_SECRET_KEY=
```

使用独立的测试凭据和全新的数据目录。请勿把 RustFS 指向已有的 MinIO 数据卷。建议提前建好私有桶。使用空桶名会导致请求失败。与 MinIO 一样，应用首次初始化当前 S3 后端时如发现桶不存在会尝试创建，需要对应权限。

## 阿里云 OSS

先创建私有桶。填写桶所在地域及限定在该桶的访问凭据。默认按地域生成 HTTPS 地址。使用内网时可以填写 `https://oss-cn-hangzhou-internal.aliyuncs.com` 一类的服务地址，省略桶名和路径。

```dotenv
STORAGE_BACKEND=oss
OSS_REGION=cn-hangzhou
OSS_BUCKET=
OSS_ENDPOINT=
OSS_ACCESS_KEY_ID=
OSS_ACCESS_KEY_SECRET=
OSS_SECURITY_TOKEN=
```

- 使用 [OSS Python SDK V2](https://help.aliyun.com/zh/oss/developer-reference/2-0-manual-preview-version/)。只有使用临时 STS 凭据才填写 `OSS_SECURITY_TOKEN`。该配置使用静态凭据，过期前需更新整组凭据并重启相关进程。
- 启动和就绪检查会调用 [GetBucketInfo](https://help.aliyun.com/zh/oss/developer-reference/getbucketinfo)，需要 `oss:GetBucketInfo` 权限。应用不自动创建 OSS 桶。检查通过只能确认桶信息可读。
- 按用途授予对象读取、写入和[分片上传](https://help.aliyun.com/zh/oss/developer-reference/multipart-upload-using-oss-sdk-for-python-v2)失败时取消分片的权限。开启物理回收时再配置相应的删除权限。视频播放使用[范围下载](https://help.aliyun.com/zh/oss/developer-reference/scope-download-using-oss-sdk-for-python-v2)，经过代理时需保留 Range、Content-Range 和 206 状态码。
- 凭据仅保存在服务端。不要把密钥写进示例文件、项目设置、仓库或前端。

## 切换和回退

1. 切换前先让所有读写进程支持新地址格式，同时保留旧存储的地址、凭据和数据卷。旧版程序无法识别新地址。
2. 修改 `STORAGE_BACKEND` 只改变新写入。相同内容仍按 SHA-256 去重，重复上传已有文件不会触发批量迁移。读取、备份和回收按每份文件自己的地址执行。物理回收还会校验配置的桶名和对象键。
3. 切回原写入后端后，仍需保留新存储的配置，直到上面的文件完成另行迁移和逐件校验。每种后端只配置一组服务地址。不要直接把旧地址换成指向空桶的新地址。
4. 生产部署保持原样。旧的 `migrate-fs-to-minio` 只处理本地文件到 MinIO，不能用于 RustFS 或 OSS。正式切换前应单独核对生产部署脚本、历史数据、备份恢复和回退方案。

## 本地验证

本机运行时直接使用 `backend/.env`。如果用本地 Compose，把上面的存储配置放到仓库根目录下未跟踪的 `.runtime/storage.env`，并叠加 [compose.storage.yml](../deploy/compose.storage.yml)。容器里的 RustFS 地址应能从容器访问。基础 Compose 仍保留 MinIO 服务，以便读取历史对象。

```sh
docker compose -f deploy/docker-compose.yml -f deploy/compose.storage.yml config --quiet
```

在 `backend` 目录使用已安装开发依赖的 Python 环境执行以下测试。

```sh
python -m pytest -q -ra tests/test_object_storage.py
```

- OSS 测试使用官方 SDK、临时测试凭据和本机模拟服务，另行离线核对公网与内网地址。无需提供任何云密钥。
- 将 `RUSTFS_TEST_BINARY` 设为本机可信的 RustFS 可执行文件路径后，测试会在随机回环端口启动独立进程，使用临时目录和随机密钥，结束后停止该进程。可使用 [RustFS Windows 发行版](https://docs.rustfs.com/en/installation/windows)。
- 设置 `TEST_DATABASE_URL` 指向本地测试 PostgreSQL 后，会在随机临时 schema 中验证小说导入、视频上传和定位播放、跨项目隔离、去重、修复及混合存储备份。缺少测试依赖时相应测试会标为跳过。
