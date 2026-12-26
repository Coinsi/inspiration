<h1 align="center">
  <a href="https://coinisi.com/?study=train&amp;shot=2">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/screenshots/letter-cover-mobile.webp">
      <img src="docs/screenshots/letter-cover.webp" width="100%" alt="Inspiration · 让灵感成为作品。打开《没有寄出的信》的夜车镜头">
    </picture>
  </a>
</h1>

<p align="center">
  <strong>Inspiration · AI 视频创作工作台</strong><br>
  可以带着一整本小说来，也可以只带一句台词。
</p>

<p align="center">
  <a href="https://coinisi.com/?study=train&amp;shot=2"><strong>试剪这一段</strong></a> ·
  <a href="#快速开始">本地运行</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="frontend/public/images/cinema-triptych.webp">
    <img src="docs/screenshots/letter-film.webp" width="100%" alt="《没有寄出的信》无声短片。她在书店门口停下，坐上夜车，在信里写下「天亮后，我在渡口等你。」清晨，她独自站在渡口。">
  </picture>
  <br>
  <sub>《没有寄出的信》　·　14 秒</sub>
</p>

## 第一次剪一段样片

夜车上，她在信里写了一句「天亮后，我在渡口等你」。

换成「不用来接我了」，再看最后那个背影。原来像是在等人，现在倒像是在告别。

点开[夜车过江](https://coinisi.com/?study=train&shot=2)，在 **台词 / 旁白** 里写一句试试。想从头看，就回到[书店外](https://coinisi.com/?study=train&shot=1)。想看看结尾，就跳到[渡口](https://coinisi.com/?study=train&shot=3)。保存时再登录就好。

<details>
<summary>这 14 秒是怎么剪出来的？</summary>

这段短片只用了三张图。书店外，镜头用四秒慢慢推近。在车上，留六秒给她写信。最后四秒，镜头停在渡口。跟着剪一遍，不需要模型密钥。

1. 打开[第二镜](https://coinisi.com/?study=train&shot=2)，选 **台词 / 旁白**，写下信里的话。想让她多写一会儿，把第二个切点往右拖一秒。车厢就有了七秒，渡口还剩三秒。
2. 点 **带入项目**。如果还没登录，按钮上会写着 **登录并带入项目**。登录后，刚才的修改还在。选择或新建项目，点 **创建分镜副本**。
3. 从 **整场预演** 里选 **送入剪辑**，勾选 **用分镜台词添加 1 条字幕**，再点 **创建并打开剪辑**。字幕会跟着第二镜一起出现，一起结束。
4. 在时间线上把片子从头看一遍。满意了就点 **导出成片**。哪天想换个结尾，从项目页点 **继续剪辑** 就能接着改。

![在夜车这一镜写台词，也可以替换画面，拖动切点调整两镜之间的节奏](docs/screenshots/letter-study.webp)

</details>

<picture>
  <source media="(max-width: 600px)" srcset="docs/screenshots/letter-timeline-mobile.webp">
  <img src="docs/screenshots/letter-timeline.webp" width="100%" alt="剪辑成片工作台。播放头停在第 4 秒，字幕「天亮后，我在渡口等你。」覆盖第二镜的 6 秒">
</picture>

## 和 AI 商量怎么拍

写好了剧本，可以在创作对话里直接引用其中一场。要是脑海中只有几个零散的画面，就从那几个画面说起。

> 阿宁在快打烊的书店门口站了一会儿，没进去。她坐了一夜火车，把那封信改了又改。天亮了，她一个人站在渡口。
>
> 帮我把这段拍成三个镜头。先看看她穿着那件深色大衣的样子，再画分镜。等我看过，咱们再往下拍。

在制作计划里点 **完成哪一步后暂停**，选好想先看的那一步。比如，等分镜画好，再决定夜车这一镜要不要拍得更近。

<picture>
  <source media="(max-width: 600px)" srcset="docs/screenshots/letter-revision-mobile.webp">
  <img src="docs/screenshots/letter-revision.webp" width="100%" alt="创作对话里的调整示例。第二镜推近一点，等她写完最后一个字再切到渡口。">
</picture>

在 **调整本步** 里写下这个想法，保存后点 **继续**。前面已经定下来的角色和场景可以接着用。

<details>
<summary>生成前，怎么看参考图和费用？</summary>

图里是演示对话。实际生成视频时，先在制作计划里核对每个镜头的参考图、时长和预计用量，再确认。暂停后，新的任务会等你确认继续。已经交给服务商的任务仍可能完成并计费。

[选择模型](docs/PLATFORM_MODELS.md) · [暂停、修改和恢复](docs/architecture/agent-harness/STORY_TO_FILM.md)

</details>

## 带上自己的故事

**写到一半的小说**，可以在 **故事 → 小说** 里导入，先看看章节有没有分对。用[示例小说](samples/示例小说.txt)试试，选中第一章「启程」，配置好文字模型后点 **AI 生成剧本**。支持 TXT、Markdown、DOCX、EPUB 和带文字层的 PDF。

**一张喜欢的照片**，直接拖进对话就好。想看看同一个场景在清晨和黄昏有什么不同，可以在自由画布上用同一张参考图试两版。如果视频模型支持首帧，就用你更喜欢的那张作开场。

**手头有拍好的片段**，就从 **作品 → 新建作品 → 开始剪辑** 进入时间线，选 **添加素材 → 本地上传**。如果两个结尾都舍不得删，先在 **作品版本** 里把它们留作候选，过几天再看。

## 快速开始

打开[在线工作台](https://coinisi.com/projects)就能开始创作。在自己的电脑上运行的话，先把项目克隆到本地，再选下面一种方式启动。

```bash
git clone https://github.com/Coinsi/inspiration.git
cd inspiration
```

### Windows 本地体验

装好 Python 3.11+ 和 Node.js 20+。第一次运行建议先打开 Docker Desktop，让启动器准备数据库和存储。在仓库根目录执行下面的命令。

```powershell
python start.py
```

### Docker Compose

如果更习惯用 Docker，也可以直接在仓库根目录运行这两行。

```bash
cd deploy
docker compose up --build -d
```

打开[本地工作台](http://127.0.0.1:5173/projects)，或[从第 2 镜开始](http://127.0.0.1:5173/?study=train&shot=2)。Windows 启动器若选择了备用端口，请用它显示的地址。

第一次在本地登录，可以用 `demo@example.com` 和密码 `demo1234` 打开「示例项目」。这组账号只用于本地开发，部署到公网时请单独配置。

[完整安装与排错](docs/GETTING_STARTED.md) · [生产部署指南](deploy/production/README.md)

## 开发与自建

网页端用 React 和 TypeScript，后端用 FastAPI。作品和版本存在 PostgreSQL，媒体文件放在 MinIO 或本地。后台任务由 Redis 和 Celery 处理，需要中途暂停、恢复的长流程可以用 Temporal。

| 主题 | 文档 |
| --- | --- |
| 开发 | [前端](frontend/README.md) · [后端](backend/README.md) · [Windows 与 macOS 联网客户端](desktop/README.md) |
| 模型 | [文字、图片和视频模型](docs/PLATFORM_MODELS.md) · [管理后台](docs/ADMIN_CONSOLE.md) |
| 素材 | [接入 WISE 和 MediaCMS](deploy/media-services/README.md) · [媒体工具](docs/HARNESS_MEDIA_TOOLS.md) |
| 创作工具 | [创作方法与示例](https://coinisi.com/for-agents) · [Inspiration CLI](https://coinisi.com/for-agents/cli) |
| 作品 | [版本与恢复](docs/architecture/editable-project/CURRENT_STATUS.md) · [创作助理](docs/architecture/agent-harness/CURRENT_STATUS.md) · [长流程运行指南](docs/architecture/agent-harness/DURABLE_RUNBOOK.md) |

剪片时卡在哪一步，或者有什么想试的拍法，都欢迎到 [GitHub Issues](https://github.com/Coinsi/inspiration/issues) 聊聊。
