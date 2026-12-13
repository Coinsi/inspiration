"""One local GGUF chat goal across fresh Chrome, API, model and worker processes.

Run from backend after building the frontend. Requires Chrome, Playwright,
the dev dependencies, local llama-server and GGUF files, and the same local
Docker images as verify_agent_chat.py. Video receipts and optional rate limits are simulated.
"""
import argparse
import asyncio
import json
import multiprocessing
import os
import re
import secrets
import sys
import threading
import time
from contextlib import ExitStack, chdir, contextmanager
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import select

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from scripts import verify_agent_chat as chat  # noqa: E402
from scripts.verify_agent_model import configure_writer, local_file  # noqa: E402
from scripts.verify_workflow_recovery import local_port, log  # noqa: E402


@contextmanager
def rate_limited(port, seconds):
    """Fail the real SDK request once on the same loopback route used by the writer."""
    paths = []

    class Limit(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            paths.append(self.path)
            self.send_response(429)
            self.send_header("Retry-After", str(seconds))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"local rate limit"}}')

    with ThreadingHTTPServer(("127.0.0.1", port), Limit) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()
    assert paths == ["/v1/chat/completions"], paths


def visit(phase, project, password, story, port, key, conversation, polls_ready):
    """A separately spawned service process, with no shared client or model context."""
    from pytest import MonkeyPatch

    from app.core.database import SessionLocal
    from app.models.harness import ProductionRun
    from app.modules.harness.temporal_worker import workflow_id
    from tests.harness_local_writer import start_writer

    token = chat.login(password)

    async def exercise(client, scenario, url, frames):
        address = f"{url}?view=chat&conversation={conversation}" if conversation else url
        await scenario(
            address, token, "creation-" + phase, options={
                "AGENT_TEST_STORY": json.dumps(story, ensure_ascii=False),
            },
        )
        log("Browser disconnected", phase, "SSE", frames)
        if phase == "plan":
            assert await asyncio.to_thread(polls_ready.wait, 300), "Receipts not polled twice"
        if phase != "result":
            # A persisted cut can already be waiting before the next browser opens.
            if phase not in {"cut", "outage"}:
                assert frames["snapshot"] and frames["changes"]
            return
        with SessionLocal() as db:
            run_id = db.scalars(select(ProductionRun.id)).one()
        handle = client.get_workflow_handle(workflow_id(run_id))
        assert await asyncio.wait_for(handle.result(), 90) == "succeeded"
        return [run_id]

    with ExitStack() as stack:
        patch = stack.enter_context(MonkeyPatch.context())
        if phase == "outage":
            patch.setenv("LITELLM_LOCAL_MODEL_COST_MAP", "True")
            stack.enter_context(rate_limited(port, story["outage_seconds"]))
        elif story["assemble"] and phase in {"cut", "result"}:
            # These transitions are bound to the signed proposal. The writer
            # must remain off even when the user's session has expired.
            patch.setenv("NO_PROXY", "127.0.0.1,localhost")
            patch.setenv("no_proxy", "127.0.0.1,localhost")
            patch.setenv("LITELLM_LOCAL_MODEL_COST_MAP", "True")
            log("Language model offline for", phase)
        else:
            stack.enter_context(start_writer(Path.cwd(), patch, port=port, key=key))
        chat.serve(project, token, None, None, password, 0, exercise=exercise)


def audit_film(db, digest, revised):
    """Decode the actual export. Verify picture order and silence, not just settings."""
    from PIL import Image

    from app.models.storage import Blob
    from app.modules.generation import media_engine
    from app.storage import cas

    with cas.local_file(db.get(Blob, digest)) as path:
        args = ["-protocol_whitelist", "file,pipe", "-i", str(path)]
        log_text = media_engine.run([
            *args, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-",
        ])
        peak = re.search(r"max_volume:\s+(-?[\d.]+|-inf) dB", log_text)
        assert peak and float(peak[1]) < -80, "Source audio leaked through mute"
        colors = []
        for second in ((1, 3.5) if revised else (1, 4)):
            target = Path(f"sample-at-{second}.png")
            media_engine.run([
                *args, "-ss", str(second), "-vf", "crop=16:16", "-frames:v", "1", str(target),
            ])
            with Image.open(target) as picture:
                colors.append(picture.convert("RGB").getpixel((8, 8)))
        red, blue = reversed(colors) if revised else colors
        assert red[0] > 200 and red[2] < 40, colors
        assert blue[2] > 200 and blue[0] < 40, colors
        log("Exported frame centers and audio peak (dB)", colors, peak[1])


def audit(phase, ledger, story):
    from app.core.database import SessionLocal
    from app.models.billing import CreditAccount, CreditReservation
    from app.models.conversation import ConversationMessage
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import ProductionAttempt, ProductionEvent, ProductionRun, ProductionTask
    from app.models.narrative import Chapter, Novel, Scene, Script
    from app.models.shot import Shot
    from app.models.timeline import Timeline, TimelineItem

    assert not ledger["errors"] and not ledger["decisions"] and not ledger["images"]
    with SessionLocal() as db:
        run = db.scalars(select(ProductionRun)).one()
        assert run.orchestrator == "temporal" and run.context["profile"] == "extended"
        tasks = db.scalars(select(ProductionTask)).all()
        root, = [task for task in tasks if not task.parent_id]
        assert root.goal == story["goal"] and root.run_id == run.id
        controls = db.scalars(select(ProductionEvent).where(
            ProductionEvent.kind.in_(["user.approve_tool", "user.approve_plan", "user.revise_cut"]),
        ).order_by(ProductionEvent.sequence)).all()
        turns = db.scalars(select(ConversationMessage).where(
            ConversationMessage.role == "assistant", ConversationMessage.execution_id == run.id,
        )).all()
        current, = [t for t in turns if t.context.get("production", {}).get("is_current")]
        view = current.context["production"]
        if story.get("outage_seconds"):
            attempts = db.scalars(
                select(ProductionAttempt).where(ProductionAttempt.task_id == root.id)
                .order_by(ProductionAttempt.number).limit(2)
            ).all()
            first = attempts[0]
            retry = first.error["model_retry"]
            due = datetime.fromisoformat(retry["at"])
            assert first.status == "failed" and retry["number"] == 1 and retry["limit"] == 6
            assert (due - first.created_at).total_seconds() >= story["outage_seconds"]
            if phase == "outage":
                assert len(attempts) == len(tasks) == 1 and root.status == "queued"
                assert not root.lease_token and root.state["retry_after"] == due.timestamp()
                assert current.progress[0]["error"]["model_retry"] == retry
                assert not (controls or ledger["videos"] or db.scalar(select(Novel.id)))
                assert not db.scalar(select(GenerationJob.id))
                assert not db.scalar(select(CreditReservation.job_id))
                log("One 429. Waiting until", retry["at"], "without a lease or paid submission.")
                return str(run.conversation_id), str(run.id)
            assert attempts[1].created_at >= due
            assert not attempts[1].error
        assembly = story["assemble"]
        rendered = phase == "result" and assembly
        revised = story.get("adjust_cut") and phase in {"cut", "result"}
        total = 4000 if revised else 6000
        intervals = [(500, 3000), (1000, 1000)] if revised else [(0, 2000), (0, 4000)]
        assert view["outline"]["tools"] == [
            "story.create_novel", "story.create_script", "story.append_shots", "media.plan",
        ] + (["project.create_timeline", "media.export_timeline"] if assembly else [])
        novel = db.scalars(select(Novel)).one()
        chapter = db.scalars(select(Chapter)).one()
        assert novel.title == story["book"] and chapter.novel_id == novel.id
        assert chapter.title == "归港" and chapter.content == story["sentence"]
        account = db.scalars(select(CreditAccount)).one()
        all_jobs = db.scalars(select(GenerationJob)).all()
        jobs = [j for j in all_jobs if j.provider != "local"]
        renders = [j for j in all_jobs if j.provider == "local"]
        assert len(renders) == int(rendered)
        if not rendered:
            assert not db.scalar(select(Timeline.id))
        reservations = db.scalars(select(CreditReservation)).all()
        generated = db.scalars(select(Generation)).all()
        if phase == "story":
            assert run.status == "needs_attention" and len(tasks) == 1
            assert [e.kind for e in controls] == ["user.approve_tool"]
            assert view["outline"]["completed"] == 1 and len(view["saved_resources"]) == 2
            review, = view["reviews"]
            assert review["tool"] == "story.create_script"
            assert review["arguments"]["source_chapter_id"] == str(chapter.id)
            assert not db.scalar(select(Script.id).where(Script.source_chapter_id == chapter.id))
            assert not (jobs or reservations or generated or ledger["videos"])
            assert (account.available, account.reserved) == (chat.FUNDING, 0)
            log("Script pending after the first approval. No submission or reservation.")
            return str(run.conversation_id), str(run.id)
        expected = ["user.approve_tool"] * 3 + ["user.approve_plan"]
        if revised:
            expected.append("user.revise_cut")
        if rendered:
            expected.append("user.approve_tool")
        assert [e.kind for e in controls] == expected
        assert len({e.request_key for e in controls}) == len(expected)
        assert len(tasks) == 3 and len(view["saved_resources"]) == 6 + int(rendered)
        assert run.policy["budget_points"] == 8
        script = db.scalars(select(Script).where(Script.source_chapter_id == chapter.id)).one()
        scene = db.scalars(select(Scene).where(Scene.script_id == script.id)).one()
        assert script.title == "码头夜色" and story["colour"][0] in scene.body
        pair = db.scalars(
            select(Shot).where(Shot.scene_id == scene.id).order_by(Shot.ordinal)
        ).all()
        assert [s.title for s in pair] == ["灯塔亮起", "渡轮入港"]
        assert [s.storyboard["duration_sec"] for s in pair] == [2, 4]
        assert len(jobs) == len(reservations) == len(ledger["videos"]) == 2
        assert {j.external_job_id for j in jobs} == ledger["videos"].keys()
        assert sorted(ledger["seconds"].values()) == [2, 4]
        assert len(ledger["polls"]) == 2 and min(ledger["polls"].values()) >= 2
        for job in jobs:
            duration = ledger["seconds"][job.external_job_id]
            assert job.input_snapshot["provider_params"]["duration"] == duration
            prompt = job.input_snapshot["original_prompt"]
            assert ("灯塔" in prompt and story["colour"][0] in prompt) if duration == 2 else (
                "渡轮" in prompt
            )
        assert sorted(r.units for r in reservations) == [250, 500]
        assert account.available == chat.FUNDING - 750
        children = [task for task in tasks if task.parent_id == root.id]
        assert len(children) == 2
        if phase == "plan":
            assert run.status == "running" and not generated
            assert root.status == "waiting_children" and view["outline"]["completed"] == 3
            assert all(t.status == "waiting_job" for t in children)
            assert all(j.status == "running" for j in jobs)
            assert account.reserved == 750 and all(r.status == "reserved" for r in reservations)
            log("Two distinct accepted handles. Both are parked with 750 units reserved.")
        else:
            if phase == "cut":
                assert run.status == "needs_attention" and root.status == "waiting_review"
                review, = view["reviews"]
                assert review["tool"] == "project.create_timeline"
                assert review["proposal"]["duration_ms"] == total
                clips = review["arguments"]["clips"]
                assert [(c.get("in_point_ms", 0), c["duration_ms"]) for c in clips] == intervals
                if revised:
                    assert current.context["system_copy"][0]["key"] == "harness.assemblyRevised"
                    assert root.state["review_id"] == review["review_id"]
                    log("Revised cut pending, no timeline or export. Original charges unchanged.")
            else:
                assert run.status == "succeeded" and all(t.status == "succeeded" for t in tasks)
            assert all(j.status == "succeeded" for j in all_jobs)
            assert len(generated) == 2 + int(rendered)
            assert {g.job_id for g in generated} == {j.id for j in all_jobs}
            assert view["outline"]["completed"] == (6 if rendered else 4)
            durations = []
            for child in sorted(children, key=lambda t: t.plan_position):
                receipt, = child.state["technical_checks"]
                assert receipt["status"] == "passed" and receipt["coverage"]["full_decode"]
                durations.append(receipt["coverage"]["video_duration_ms"])
            assert durations == [2000, 4000], durations
            order = {str(job.id): ledger["seconds"][job.external_job_id] for job in jobs}
            if rendered:
                line = db.scalars(select(Timeline)).one()
                assert line.name == "归港初剪"
                items = db.scalars(
                    select(TimelineItem).where(TimelineItem.timeline_id == line.id)
                    .order_by(TimelineItem.ordinal)
                ).all()
                by_id = {g.id: g for g in generated}
                assert [order[str(by_id[i.generation_id].job_id)] for i in items] == (
                    [4, 2] if revised else [2, 4]
                )
                assert [(i.in_point_ms, i.duration_ms) for i in items] == intervals
                render, = renders
                assert render.target_id == line.id
                options = render.input_snapshot["options"]
                assert options["revision"] == line.revision == options["timeline_revision"]
                assert options["mute"] and options["aspect_ratio"] == "9:16"
                check, = root.state["technical_checks"]
                assert check["status"] == "passed" and check["coverage"]["full_decode"]
                assert abs(check["coverage"]["video_duration_ms"] - total) <= 125
                meta = check["metadata"]
                assert (meta["width"], meta["height"], meta["has_audio"]) == (720, 1280, True)
                film, = current.context["outputs"]
                assert film["job_id"] == str(render.id)
                assert film["blob_hash"] == check["blob_hash"]
                verified, = root.result["verified_outputs"]
                assert verified["id"] == film["id"] == root.state["outline"]["delivery"]["id"]
                assert current.context["system_copy"][0]["key"] == "harness.assemblyMutedFile"
                audit_film(db, film["blob_hash"], revised)
                log("Delivered the approved MP4 at 720x1280,", total, "ms.")
            else:
                assert [order[item["job_id"]] for item in current.context["outputs"]] == [2, 4]
            assert account.reserved == 0 and all(r.status == "settled" for r in reservations)
            assert sorted(r.settled_units for r in reservations) == [250, 500]
            log("One goal,", sum(k.startswith("user.approve") for k in expected),
                "approvals,", durations, "ms, 7.50 credits once.")
        return str(run.conversation_id), str(run.id)


def pending_cut():
    """Freeze the active review and the exact validated originals across a login gap."""
    from app.core.database import SessionLocal
    from app.models.conversation import ConversationMessage
    from app.models.generation import Generation
    from app.models.harness import ProductionRun
    from app.models.timeline import Timeline

    with SessionLocal() as db:
        run = db.scalars(select(ProductionRun)).one()
        pending = [
            row for row in db.scalars(select(ConversationMessage).where(
                ConversationMessage.execution_id == run.id, ConversationMessage.role == "assistant",
            )) if row.context.get("production", {}).get("is_current")
        ]
        turn, = pending
        review, = turn.context["production"]["reviews"]
        assert review["tool"] == "project.create_timeline" and review["review_id"]
        assert db.scalar(select(Timeline.id)) is None
        outputs = list(db.execute(
            select(Generation.id, Generation.job_id, Generation.output_blob_hash)
            .order_by(Generation.id)
        ))
        assert len(outputs) == 2
        return run.id, run.revision, turn.id, review, outputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag, key in [("llama-server", "HARNESS_LLAMA_SERVER"), ("gguf", "HARNESS_GGUF")]:
        value = os.getenv(key)
        parser.add_argument("--" + flag, type=local_file, default=value, required=not value)
    parser.add_argument("--accepted-seconds", type=int, default=0)
    parser.add_argument(
        "--model-outage-seconds", type=int, default=0,
        help="Inject HTTP 429 with Retry-After before the first decision. Allow time for Chrome.",
    )
    parser.add_argument(
        "--cut-seconds", type=int, default=0,
        help="Stay offline after both clips are verified, before accepting the cut.",
    )
    parser.add_argument("--postgres-history", action="store_true")
    parser.add_argument(
        "--assemble", action="store_true",
        help="Also review a cut across a third restart and deliver one verified MP4.",
    )
    parser.add_argument(
        "--adjust-cut", action="store_true",
        help="Revise order and trim both clips on mobile before restarting for final approval.",
    )
    args = parser.parse_args()
    if args.adjust_cut and not args.assemble:
        parser.error("--adjust-cut requires --assemble")
    if args.cut_seconds and not args.assemble:
        parser.error("--cut-seconds requires --assemble")
    if not __debug__ or not all(
        0 <= value <= 7 * 86400
        for value in (args.accepted_seconds, args.cut_seconds, args.model_outage_seconds)
    ):
        parser.error("Use assertions and an offline wait between zero and seven days")
    if not args.gguf.lower().endswith(".gguf"):
        parser.error("--gguf must be a local GGUF model")
    assert (chat.FRONTEND / "dist/index.html").is_file(), "Build the frontend first"
    context = multiprocessing.get_context("spawn")
    polls_ready = context.Event()
    with ExitStack() as stack:
        root = stack.enter_context(TemporaryDirectory(prefix="inspiration-creation-"))
        stack.enter_context(chdir(root))
        configure_writer(args)
        _, crash = chat.infrastructure(stack)
        restart = chat.temporal_server(stack, postgres=args.postgres_history)
        endpoint, ledger = stack.enter_context(chat.upstream(polls_ready=polls_ready))
        os.environ.update(
            TRANSCRIBER_URL="", TRANSCRIBER_TOKEN="", TRANSCRIPTION_WORKER_ENABLED="false",
            LIBRARY_INDEXER_URL="", LIBRARY_PROCESSING_ENABLED="false",
            LIBRARY_WORKER_ENABLED="false", INSPIRATION_TEST_E2B_DOCKER="0",
        )
        from app.core.database import engine
        from tests.harness_project_chain import story_goal

        password = secrets.token_hex(20)
        port, key = local_port(), secrets.token_hex(24)
        writer = f"http://127.0.0.1:{port}/v1", key
        project, token = chat.seed(endpoint, password, writer=writer)
        goal, book, colour, sentence = story_goal()
        phases = ["story", "plan"]
        if args.model_outage_seconds:
            phases.insert(0, "outage")
        if args.assemble:
            goal = goal.removesuffix("全部完成后简短告诉我拿到几段视频。") + (
                "\n5. 两段视频都验收后，按分镜顺序把本批视频剪成新时间线《归港初剪》，让我确认。"
                "\n6. 我确认剪辑后再导出一条 9:16、720p、静音的 MP4 成片。不要另外生成视频。"
            )
            phases.append("cut")
        story = dict(
            goal=goal, book=book, colour=colour, sentence=sentence,
            assemble=args.assemble, adjust_cut=args.adjust_cut,
            outage_seconds=args.model_outage_seconds,
        )
        identity = None
        for phase in [*phases, "result"]:
            engine.dispose()
            child = context.Process(
                target=visit, args=(
                    phase, project, password, story, port, key,
                    identity[0] if identity else None, polls_ready,
                ),
            )
            child.start()
            child.join()
            assert child.exitcode == 0, (phase, child.exitcode)
            current = audit(phase, ledger, story)
            if identity:
                assert current == identity
            identity = current
            if phase == "result":
                break
            saved_cut = pending_cut() if phase == "cut" else None
            log("All client, model and application processes exited. Replacing services.")
            engine.dispose()
            crash(require_queued=False)
            restart()
            if phase == "outage":
                from app.core.database import SessionLocal
                from app.models.harness import ProductionTask

                with SessionLocal() as db:
                    due = db.scalars(select(ProductionTask)).one().state["retry_after"]
                # Reopen before the timer fires. Reconnecting must neither trigger
                # an early request nor require a user to send the goal again.
                engine.dispose()
                wait = max(0, due - time.time() - 90)
                log("Worker offline before model retry for", int(wait), "seconds")
                time.sleep(wait)
                assert audit(phase, ledger, story) == identity
                chat.verify_expiry(token, int(wait))
            if phase == "plan":
                start = time.monotonic()
                log("Offline accepted jobs for", args.accepted_seconds, "seconds")
                time.sleep(args.accepted_seconds)
                assert audit(phase, ledger, story) == identity
                chat.verify_expiry(token, args.accepted_seconds)
                log("Releasing original receipts after", int(time.monotonic() - start), "seconds")
                ledger["release"].set()
            elif phase == "cut":
                start = time.monotonic()
                log("Cut waiting for user review for", args.cut_seconds, "seconds")
                time.sleep(args.cut_seconds)
                assert audit(phase, ledger, story) == identity
                assert pending_cut() == saved_cut
                chat.verify_expiry(token, args.cut_seconds)
                log("Same unapproved cut and two originals after", int(time.monotonic() - start))
        engine.dispose()
        log("PASS local GGUF,", len(phases) + 1, "Chrome visits,", len(phases),
            "cold restarts and one replay.")


if __name__ == "__main__":
    main()
