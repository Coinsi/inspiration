"""Run inside a release container. No customer identity, media provider or sandbox."""

import asyncio
import secrets
import sys
import uuid
from datetime import timedelta

import httpx
from app.core.config import settings
from app.core.database import SessionLocal
from app.core.deps import current_project_context
from app.core.security import hash_password
from app.main import app  # noqa: F401 - register the production tools
from app.models.conversation import Conversation
from app.models.generation import GenerationJob
from app.models.harness import (
    ProductionAttempt,
    ProductionEvent,
    ProductionRun,
    ProductionTask,
    ProductionWake,
)
from app.models.identity import Membership, Project, User
from app.modules.harness import schemas, service
from app.modules.harness.replay import replay_run
from app.modules.harness.temporal_flow import ProductionFlow
from app.modules.harness.temporal_worker import connect, queue_health, workflow_id
from sqlalchemy import func, select
from temporalio.service import RPCError, RPCStatusCode


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


class Probe:
    def __init__(self, nonce):
        self.nonce = nonce
        self.user = uuid.uuid5(nonce, "temporary-user")
        self.project = uuid.uuid5(nonce, "temporary-project")
        self.chat = uuid.uuid5(nonce, "temporary-conversation")
        self.name = "probe_" + nonce.hex
        self.data = schemas.Create(
            goal="Offline scheduler check",
            request_key=nonce,
            engine="mock",
            policy=schemas.Policy(effects=["read"], max_preview_jobs=0, budget_points=0),
        )

    def seed(self, db, password=None):
        db.add(
            User(
                id=self.user,
                username=self.name,
                email=self.name + "@example.com",
                password_hash=hash_password(password) if password else None,
                display_name="Temporary scheduler check",
            )
        )
        db.flush()
        db.add(Project(id=self.project, owner_id=self.user, code=self.name, name=self.name))
        db.flush()
        db.add(Membership(project_id=self.project, user_id=self.user, role="director"))
        db.flush()

    def context(self, db):
        ctx = current_project_context(db, self.project, self.user)
        check(
            ctx
            and ctx.project.code == self.name
            and ctx.project.owner_id == self.user
            and ctx.user.username == self.name
            and not ctx.user.is_platform_admin,
            "Wrong probe identity",
        )
        return ctx

    def find(self, db):
        self.context(db)
        rows = db.scalars(
            select(ProductionRun).where(ProductionRun.project_id == self.project)
        ).all()
        check(len(rows) == 1, "Expected a single business run")
        row = rows[0]
        key = self.nonce
        if row.conversation_id:
            check(row.conversation_id == self.chat, "Unexpected conversation")
            key = uuid.uuid5(self.chat, str(self.nonce))
        check(
            row.request_key == key
            and row.engine == "mock"
            and row.created_by == self.user
            and row.orchestrator == "temporal"
            and row.temporal_target,
            "Wrong run ownership",
        )
        check(
            not db.scalar(select(GenerationJob.id).where(GenerationJob.project_id == self.project)),
            "Unexpected media job",
        )
        return row

    def control(self, db, row, action):
        ctx = self.context(db)
        data = schemas.Control(
            request_key=uuid.uuid5(self.nonce, action),
            expected_revision=row.revision,
            action=action,
        )
        service.control(db, ctx, row.id, data)
        service.control(db, ctx, row.id, data)

    @staticmethod
    def attempts(db, row):
        return db.scalar(
            select(func.count(ProductionAttempt.id))
            .join(ProductionTask, ProductionTask.id == ProductionAttempt.task_id)
            .where(ProductionTask.run_id == row.id)
        )

    def park(self):
        with SessionLocal.begin() as db:
            self.seed(db)
            row = service.create_run(db, self.context(db), self.data)
            db.flush()
            self.control(db, self.find(db), "pause")
            check(row.status == "paused", "Unable to park")
            return row.id

    def offline_resume(self):
        with SessionLocal.begin() as db:
            row = self.find(db)
            check(row.status == "paused" and not self.attempts(db, row), "Unexpected dispatch")
            self.control(db, row, "resume")
            check(row.status in {"running", "queued"}, "Workflow not resumed")
        with SessionLocal() as db:
            row = self.find(db)
            pending = db.get(ProductionWake, row.id)
            task = db.scalars(select(ProductionTask).where(ProductionTask.run_id == row.id)).one()
            check(
                task.status == "queued" and task.lease_token is None,
                "Queued task must not own a lease while the worker is down",
            )
            check(
                db.scalar(
                    select(func.count(ProductionEvent.id)).where(
                        ProductionEvent.run_id == row.id,
                        ProductionEvent.kind == "user.resume",
                    )
                )
                == 1,
                "Duplicate resume event",
            )
            check(
                pending and pending.target == row.temporal_target and not self.attempts(db, row),
                "Resume must be durable before the worker comes back",
            )
            print(
                f"Offline: flow={row.status} task={task.status} lease=none "
                "resume_events=1 wake=1 attempts=0"
            )

    def live(self, *, gateway=False, conversation=False):
        password = secrets.token_urlsafe(28)
        with SessionLocal.begin() as db:
            self.seed(db, password)
        endpoint = "http://web/api/v1/" if gateway else "http://127.0.0.1:8000/api/v1/"
        with httpx.Client(base_url=endpoint, trust_env=False, timeout=10) as api:
            response = api.post("auth/login", json={"username": self.name, "password": password})
            token = response.raise_for_status().json()["access_token"]
            api.headers["Authorization"] = "Bearer " + token
            path = f"projects/{self.project}/production/"
            state = api.get(path + "runtime").raise_for_status().json()
            check(
                state["orchestrator"] == "temporal" and state["temporal_seen_at"],
                "API has not switched to a live worker",
            )
            if conversation:
                base = f"projects/{self.project}/conversations"
                created = api.post(base, json={"id": str(self.chat)}).raise_for_status().json()
                check(created["id"] == str(self.chat), "Wrong conversation")
                request = {
                    "content": self.data.goal,
                    "request_key": str(self.nonce),
                    "mode": "test",
                    "agent_options": {
                        "profile": "extended",
                        "use_memory": False,
                        "allow_sandbox": False,
                    },
                }
                chat_path = f"{base}/{self.chat}"
                ids = []
                for _ in range(2):
                    response = api.post(chat_path + "/messages", json=request).raise_for_status()
                    messages = response.json()["messages"]
                    check(
                        len(messages) == 2 and messages[-1]["execution_kind"] == "production",
                        "Chat did not create one production turn",
                    )
                    ids.append(messages[-1]["task_id"])
                check(ids[0] and ids[0] == ids[1], "Repeated message created a different task")
                with SessionLocal() as db:
                    row = self.find(db)
                    check(
                        str(row.id) == ids[0]
                        and row.context["profile"] == "extended"
                        and row.policy["max_active_seconds"] == 7 * 86400
                        and row.policy["max_total_actions"] == 1500
                        and not row.context["allow_sandbox"]
                        and not row.policy["budget_points"],
                        "Long-flow policy or cost permissions mismatch",
                    )
                print(
                    "Live chat: submissions=2 runs=1 profile=extended active_seconds=604800 "
                    "action_limit=1500 engine=mock sandbox=false budget=0"
                )
                return token, chat_path, ids[0]
            request = self.data.model_dump(mode="json")
            a, b = [
                api.post(path + "runs", json=request).raise_for_status().json() for _ in range(2)
            ]
            check(
                a["id"] == b["id"] and a["orchestrator"] == b["orchestrator"] == "temporal",
                "Duplicate request created another run",
            )
            print("Live HTTP: runtime=temporal, repeated create returned the same run")

    @staticmethod
    def reopen(token, path, run_id):
        with httpx.Client(base_url="http://web/api/v1/", trust_env=False, timeout=10) as api:
            api.headers["Authorization"] = "Bearer " + token
            messages = api.get(path).raise_for_status().json()["messages"]
            check(
                [m["role"] for m in messages] == ["user", "assistant"]
                and messages[-1]["status"] == "completed"
                and messages[-1]["content"]
                and messages[-1]["task_id"] == run_id,
                "Reopened conversation did not settle",
            )
            print("Reopened chat: user=1 assistant=1 completed=true same_run=true")

    async def inspect(self, paused=False):
        with SessionLocal() as db:
            row = self.find(db)
            check(row.temporal_target == settings.temporal_target, "Target changed")
            rid = row.id
        client = await connect()
        check(await queue_health(client, started=True), "Control queue not serving")
        handle = client.get_workflow_handle(workflow_id(rid))
        async with asyncio.timeout(75):
            while True:
                try:
                    await handle.describe(rpc_timeout=timedelta(seconds=5))
                    break
                except RPCError as exc:
                    if exc.status != RPCStatusCode.NOT_FOUND:
                        raise
                    await asyncio.sleep(0.5)
            if paused:
                while (await handle.query(ProductionFlow.progress))["status"] != "paused":
                    await asyncio.sleep(0.5)
            else:
                check(await handle.result() == "succeeded", "Offline kernel did not finish")
        report = await replay_run(rid, client=client)
        histories = report["retained_histories"]
        expected = "RUNNING" if paused else "COMPLETED"
        check(len(histories) == 1 and histories[0]["status"] == expected, "Unexpected history")
        with SessionLocal() as db:
            row = self.find(db)
            count = self.attempts(db, row)
            check(count == (0 if paused else 3), "Unexpected number of actions")
            if not paused:
                check(
                    row.status == "succeeded" and db.get(ProductionWake, rid) is None,
                    "Business run did not settle",
                )
            print(
                f"execution={histories[0]['execution']} status={row.status} "
                f"events={report['events']} replayed=1 actions={count} media_jobs=0"
            )

    def cleanup(self):
        with SessionLocal.begin() as db:
            ctx = self.context(db)
            row = self.find(db)
            rid = row.id
            check(
                row.status in service.TERMINAL and db.get(ProductionWake, row.id) is None,
                "Refusing cleanup of an active run",
            )
            check(
                db.scalars(
                    select(Membership.user_id).where(Membership.project_id == self.project)
                ).all()
                == [self.user],
                "Unexpected project membership",
            )
            db.delete(ctx.project)
            db.flush()
            db.delete(ctx.user)
            db.flush()
        with SessionLocal() as db:
            check(
                db.get(Project, self.project) is None
                and db.get(User, self.user) is None
                and db.get(Conversation, self.chat) is None
                and db.get(ProductionRun, rid) is None,
                "Probe cleanup failed",
            )
        print("Temporary project, account and run removed")


def main(action, nonce):
    probe = Probe(uuid.UUID(nonce))
    if action == "resume":
        probe.offline_resume()
        return
    if action == "cleanup":
        probe.cleanup()
        return
    check(
        settings.production_orchestrator == "temporal", "Use a Temporal-enabled release container"
    )
    reconnect = None
    if action == "park":
        probe.park()
    elif action in {"live", "gateway", "chat"}:
        reconnect = probe.live(gateway=action != "live", conversation=action == "chat")
    else:
        check(action == "verify", "Invalid action")
    asyncio.run(probe.inspect(paused=action == "park"))
    if reconnect:
        probe.reopen(*reconnect)


if __name__ == "__main__":
    main(*sys.argv[1:])
