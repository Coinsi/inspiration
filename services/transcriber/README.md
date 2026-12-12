# 本地语音转写服务

独立 Python 3.12 环境安装 `requirements.txt`，不与主 API 或视觉索引环境混装。默认监听本机；主 API 设置 `TRANSCRIBER_URL=http://127.0.0.1:8012`。部署到其他机器时在服务设置 `ASR_TOKEN`，主 API 设置对应 `TRANSCRIBER_TOKEN`，并用可信内网和 TLS 保护连接。

模型使用 Systran/faster-whisper-small，固定 revision `536b0662742c02347bc0e980a01041f333bce120`。下载完整的 config.json、tokenizer.json、vocabulary.txt、model.bin 到本地目录，设置 `ASR_MODEL` 指向该目录。本服务只读取本地模型，不会在请求中自动下载。model.bin 为 483546902 字节，SHA256 `3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671`。

从仓库根目录启动本机服务。

```sh
python -m uvicorn app:app --host 127.0.0.1 --port 8012 --app-dir services/transcriber
```

首次访问会对本地模型文件计算摘要，首次转写再加载 CPU int8 模型。`/health` 返回版本和是否加载。请在接收任务前先请求一次健康检查。`ASR_MODEL` 也可以是已经完整缓存的模型标识。解析本机缓存时传入 `ASR_MODEL_REVISION`，默认 small 使用[固定修订](https://huggingface.co/Systran/faster-whisper-small/tree/536b0662742c02347bc0e980a01041f333bce120)。模型目录缺少分词器时拒绝服务，避免 [faster-whisper 的后备下载](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/faster_whisper/transcribe.py)。

只有已验过的 small 文件组合沿用旧身份。其他本地模型的身份由权重、配置、分词器、词表文件摘要和配置修订共同决定，路径不会发给调用者。请只使用可信、只读的模型目录。检测到启动后的文件变化会返回 503，需要重启并确认新身份。不要原地覆盖运行中的模型。

新的转写执行端附上 `X-Inspiration-ASR-Model`，内容为预期 `model_key` 的 SHA256。服务在开始识别前拒绝版本不匹配的片段，返回 409。兼容旧客户端未附带摘要的请求。应用还会复核响应中的身份，连接配置请指向最终地址，HTTP 重定向会被拒绝。

主 API 从固定的音频或视频版本提取 30 秒单声道 PCM 音频，逐段发送，保存检查点。服务不接受文件路径或任意 URL。输出是待核对草稿，不识别人物身份；暂未做跨片段上下文拼接，须特别核对 30 秒边界、重叠人声、音乐和方言。

模型及实现参考：https://github.com/SYSTRAN/faster-whisper

## 离线恢复演练

在 Windows 安装英文 SAPI 语音、本机配置上述服务、使用隔离测试数据库并设置 `HARNESS_REAL_ASR=1`，再运行 `backend/tests/test_harness_transcription_live.py`。测试固定访问 `127.0.0.1:8012`，请确认本机端口上的服务归属。若使用令牌，需要在测试环境中提供相同的 `TRANSCRIBER_TOKEN`。

安装简体中文桌面语音后，还可设置 `HARNESS_REAL_ASR_RESUME=1`，并把 `TEMPORAL_TEST_CLI` 指向本地 Temporal 可执行文件。第二条用例会让专用的识别子进程在第一段提交后中止，等原租约真实到期，再由另一个进程继续。协调用的 Worker 在识别期间离线。执行约需数分钟。可选 `HARNESS_LIVE_ASR_EVIDENCE` 指定合成音频和检验结果的输出目录。
