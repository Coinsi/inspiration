"""One local GGUF chat goal across fresh Chrome, API, model and worker processes.

Run from backend after building the frontend. Requires Chrome, Playwright,
the dev dependencies, local llama-server and GGUF files, and the same local
Docker images as verify_agent_chat.py. Only video receipts are simulated.
"""
import argparse
import asyncio
import json
import multiprocessing
import os
import secrets
import sys
import time
from contextlib import ExitStack, chdir
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import select

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from scripts import verify_agent_chat as chat  # noqa: E402
from scripts.verify_agent_model import configure_writer, local_file  # noqa: E402
from scripts.verify_workflow_recovery import local_port, log  # noqa: E402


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
            assert frames["snapshot"] and frames["changes"]
            return
        with SessionLocal() as db:
            run_id = db.scalars(select(ProductionRun.id)).one()
        handle = client.get_workflow_handle(workflow_id(run_id))
        assert await asyncio.wait_for(handle.result(), 90) == "succeeded"
        return [run_id]

    with MonkeyPatch.context() as patch, start_writer(Path.cwd(), patch, port=port, key=key):
        chat.serve(project, token, None, None, password, 0, exercise=exercise)


def audit(phase, ledger, story):
    from app.core.database import SessionLocal
    from app.models.billing import CreditAccount, CreditReservation
    from app.models.conversation import ConversationMessage
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import ProductionEvent, ProductionRun, ProductionTask
    from app.models.narrative import Chapter, Novel, Scene, Script
    from app.models.shot import Shot

    assert not ledger["errors"] and not ledger["decisions"] and not ledger["images"]
    with SessionLocal() as db:
        run = db.scalars(select(ProductionRun)).one()
        assert run.orchestrator == "temporal" and run.context["profile"] == "extended"
        tasks = db.scalars(select(ProductionTask)).all()
        root, = [task for task in tasks if not task.parent_id]
        assert root.goal == story["goal"] and root.run_id == run.id
        controls = db.scalars(select(ProductionEvent).where(
            ProductionEvent.kind.in_(["user.approve_tool", "user.approve_plan"]),
        ).order_by(ProductionEvent.sequence)).all()
        turns = db.scalars(select(ConversationMessage).where(
            ConversationMessage.role == "assistant", ConversationMessage.execution_id == run.id,
        )).all()
        current, = [t for t in turns if t.context.get("production", {}).get("is_current")]
        view = current.context["production"]
        assert view["outline"]["tools"] == [
            "story.create_novel", "story.create_script", "story.append_shots", "media.plan",
        ]
        novel = db.scalars(select(Novel)).one()
        chapter = db.scalars(select(Chapter)).one()
        assert novel.title == story["book"] and chapter.novel_id == novel.id
        assert chapter.title == "归港" and chapter.content == story["sentence"]
        account = db.scalars(select(CreditAccount)).one()
        jobs = db.scalars(select(GenerationJob)).all()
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
        assert [e.kind for e in controls] == ["user.approve_tool"] * 3 + ["user.approve_plan"]
        assert len({e.request_key for e in controls}) == 4
        assert len(tasks) == 3 and len(view["saved_resources"]) == 6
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
            assert run.status == "succeeded" and all(t.status == "succeeded" for t in tasks)
            assert all(j.status == "succeeded" for j in jobs) and len(generated) == 2
            assert {g.job_id for g in generated} == {j.id for j in jobs}
            assert view["outline"]["completed"] == 4
            durations = []
            for child in sorted(children, key=lambda t: t.plan_position):
                receipt, = child.state["technical_checks"]
                assert receipt["status"] == "passed" and receipt["coverage"]["full_decode"]
                durations.append(receipt["coverage"]["video_duration_ms"])
            assert durations == [2000, 4000], durations
            order = {str(job.id): ledger["seconds"][job.external_job_id] for job in jobs}
            assert [order[item["job_id"]] for item in current.context["outputs"]] == [2, 4]
            assert account.reserved == 0 and all(r.status == "settled" for r in reservations)
            assert sorted(r.settled_units for r in reservations) == [250, 500]
            log("One goal, four approvals, six writes,", durations, "ms, 7.50 credits once.")
        return str(run.conversation_id), str(run.id)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag, key in [("llama-server", "HARNESS_LLAMA_SERVER"), ("gguf", "HARNESS_GGUF")]:
        value = os.getenv(key)
        parser.add_argument("--" + flag, type=local_file, default=value, required=not value)
    parser.add_argument("--accepted-seconds", type=int, default=0)
    parser.add_argument("--postgres-history", action="store_true")
    args = parser.parse_args()
    if not __debug__ or not 0 <= args.accepted_seconds <= 7 * 86400:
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
        story = dict(goal=goal, book=book, colour=colour, sentence=sentence)
        identity = None
        for phase in ("story", "plan", "result"):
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
            log("All client, model and application processes exited. Replacing services.")
            engine.dispose()
            crash(require_queued=False)
            restart()
            if phase == "plan":
                start = time.monotonic()
                log("Offline accepted jobs for", args.accepted_seconds, "seconds")
                time.sleep(args.accepted_seconds)
                assert audit(phase, ledger, story) == identity
                chat.verify_expiry(token, args.accepted_seconds)
                log("Releasing original receipts after", int(time.monotonic() - start), "seconds")
                ledger["release"].set()
        engine.dispose()
        log("PASS local GGUF, three Chrome visits, two cold restarts and one replay.")


if __name__ == "__main__":
    main()
