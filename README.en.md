<h1 align="center">
  <a href="https://coinisi.com/?study=train&amp;shot=2">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/screenshots/letter-cover-mobile.webp">
      <img src="docs/screenshots/letter-cover.webp" width="100%" alt="Inspiration · Open the night train shot from An Unsent Letter">
    </picture>
  </a>
</h1>

<p align="center">
  <strong>Inspiration · AI film studio</strong><br>
  Bring a whole novel or just a line of dialogue.
</p>

<p align="center">
  <a href="https://coinisi.com/?study=train&amp;shot=2"><strong>Try this scene</strong></a> ·
  <a href="#run-locally">Run locally</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="README.md">简体中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="frontend/public/images/cinema-triptych.webp">
    <img src="docs/screenshots/letter-film.webp" width="100%" alt="An Unsent Letter. A woman stops outside a bookshop, writes “I’ll be at the pier at dawn” on the night train, then stands alone at the water’s edge.">
  </picture>
  <br>
  <sub>An Unsent Letter · 14 seconds · Silent</sub>
</p>

## Make your first cut

On the train, she writes, “I’ll be at the pier at dawn.”

Try “Don’t come to meet me.” Watch the last shot again. The same figure on the pier suddenly looks like someone saying goodbye.

Open [the night train](https://coinisi.com/?study=train&shot=2) and put your own line in **Dialogue**. You can also start [outside the bookshop](https://coinisi.com/?study=train&shot=1) or [at the pier](https://coinisi.com/?study=train&shot=3). Sign in when you’re ready to keep your version.

<details>
<summary>How we cut three stills into a 14-second scene</summary>

The camera pushes in for four seconds, tracks along the train for six, then holds still for the last four. You can make the entire cut without a model API key.

1. Open [shot 2](https://coinisi.com/?study=train&shot=2) and write a line in **Dialogue**. Give her an extra second to finish the letter by dragging the second cut to the right. That leaves three seconds at the pier.
2. Choose **Use in a project** or **Sign in to use**. Pick a project and select **Create storyboard copy**.
3. Choose **Preview scene → Send to edit**. Check the option to add subtitles from shot dialogue, then **Create and open**. Your line stays on screen for the length of the train shot.
4. Watch the cut all the way through. Choose **Export film** when you’re happy with it. Later, **Resume edit** on the projects page takes you back to the same timeline.

To switch the interface to English, use the language menu on the [home page](https://coinisi.com/) and reopen the scene.

</details>

<picture>
  <source media="(max-width: 600px)" srcset="docs/screenshots/letter-timeline-en-mobile.webp">
  <img src="docs/screenshots/letter-timeline-en.webp" width="100%" alt="The editor at four seconds. The subtitle begins as the film cuts to the train and ends when it cuts to the pier.">
</picture>

## Talk through a scene with AI

If you have a script, bring the scene you want to shoot into the conversation. A few notes work, too.

> A bookshop is about to close. Ning waits outside, then walks away. She spends the night on a train, rewriting a letter. At dawn she’s alone on the pier.
>
> Give me three shots. Let’s see Ning in a dark coat first, then storyboard the scene. I’d like to see the frames before we shoot.

Use **Pause after step** to stop at the storyboard. Maybe you want to get closer to her on the train. Choose **Revise step**, write “Push in slowly until she finishes the last word,” then **Save changes → Resume**. You can keep the character and setting you’ve already worked out.

<details>
<summary>Checking references and costs</summary>

Review each shot’s references, duration and estimated cost before approving generation. Pausing holds back the next jobs. A provider may still complete and bill for work already submitted.

[Model settings](docs/PLATFORM_MODELS.md) · [Pausing and resuming a production](docs/architecture/agent-harness/STORY_TO_FILM.md)

</details>

## Start with what you have

**A manuscript.** Import a TXT, Markdown, DOCX, EPUB or text-based PDF file. Check the chapter breaks and choose a chapter to adapt with a text model. Here’s a [short sample in Chinese](samples/示例小说.txt).

**A photograph.** Drop it into the conversation, or try two versions of the same scene on the canvas, one at dawn and one at dusk. With a video model that accepts a first frame, you can build the shot from the image you like best.

**Your own footage.** Create a work in **Works**, then choose **Start editing → Add media → Upload file**. If you’re torn between two endings, save both cuts as candidates and watch them before you choose. You can return to an earlier version later.

## Run locally

You can start in the [hosted workspace](https://coinisi.com/projects). To work on your own machine, clone the repository and choose either Windows or Docker Compose.

```bash
git clone https://github.com/Coinsi/inspiration.git
cd inspiration
```

### Windows

Install Python 3.11+ and Node.js 20+. Start Docker Desktop unless you already have the supporting services configured. Run this from the repository root.

```powershell
python start.py
```

### Docker Compose

With Docker and Compose installed, run this from the repository root.

```bash
cd deploy
docker compose up --build -d
```

Open [Projects](http://127.0.0.1:5173/projects) or [shot 2](http://127.0.0.1:5173/?study=train&shot=2). If the Windows launcher picks another port, follow the URL it prints. A fresh development setup includes the local account `demo@example.com` with password `demo1234`. Use separate credentials and the [production guide](deploy/production/README.md) for a public deployment.

## For developers

React and TypeScript power the editor. The FastAPI backend stores project history in PostgreSQL and media in MinIO or the local filesystem. Redis and Celery handle background work. Temporal supports resumable production workflows.

| Area | Resources |
| --- | --- |
| Setup | [Installation](docs/GETTING_STARTED.md) · [Frontend](frontend/README.md) · [Backend](backend/README.md) · [Connected desktop app](desktop/README.md) |
| Production workflows | [Agent capabilities](docs/architecture/agent-harness/CURRENT_STATUS.md) · [Media tools](docs/HARNESS_MEDIA_TOOLS.md) · [Recovery](docs/architecture/agent-harness/DURABLE_RUNBOOK.md) |
| Projects and integrations | [Versioning](docs/architecture/editable-project/CURRENT_STATUS.md) · [Creative methods](https://coinisi.com/for-agents) · [Inspiration CLI](https://coinisi.com/for-agents/cli) |
| Administration | [Model settings](docs/PLATFORM_MODELS.md) · [Optional media services](deploy/media-services/README.md) · [Admin console](docs/ADMIN_CONSOLE.md) |

Most technical guides are in Chinese. If you hit a snag, tell us what you were working on and where you got stuck in [GitHub Issues](https://github.com/Coinsi/inspiration/issues).
