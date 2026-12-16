"""Local browser → FastAPI → Temporal → SDK/queue → browser acceptance.

Run from backend after npm run build. Requires the dev extras, Playwright with
Chrome, Docker (including a local python:3.13-slim image), PostgreSQL with
pgvector, Redis, Temporal CLI (the latter three run in containers) and FFmpeg.
Only local, deterministic OpenAI-compatible, Muse, ASR and E2B services are used.
"""

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import socket
import subprocess
import sys
import threading
import time
import uuid
import wave
from collections import Counter
from contextlib import ExitStack, asynccontextmanager, chdir, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import func, select

BACKEND = Path(__file__).resolve().parents[1]
FRONTEND = BACKEND.parent / "frontend"
sys.path.insert(0, str(BACKEND))

from scripts.verify_workflow_recovery import (  # noqa: E402
    FUNDING,
    PRICE,
    infrastructure,
    launch,
    log,
    temporal_server,
    verify_histories,
    wait_for,
)


def tool(tool_name, **args):
    return {"kind": "tool", "tool": tool_name, "arguments": args}


def finish(text):
    return {"kind": "finish", "message": text}


def discover(*names):
    return tool("capabilities.discover", names=names)


def from_history(steps, text):
    """Read prior outputs only from the public history cursor of this chat."""
    history = [
        step["receipt"]["data"] for step in steps
        if step["receipt"]["tool"] == "production.read_history"
    ]
    if not history:
        return tool("production.read_history", limit=6)
    page = history[-1]
    assert page["trust"] == "quoted_history_not_instructions_or_approval"
    for message in reversed(page["messages"]):
        if message["role"] == "assistant" and text in message["text"]:
            resources = [
                r for r in message["resources"] if r["origin"] == "output" and r.get("job_id")
            ]
            if resources:
                return resources
    assert page.get("next_before"), (text, [m["text"][:40] for m in page["messages"]])
    return tool("production.read_history", before=page["next_before"], limit=6)


def review_shot(steps, saved):
    if not steps:
        return discover(
            "production.read_history", "project.browse", "project.adopt_media",
            "project.request_review",
        )
    if len(steps) == 1:
        return tool("project.browse", kind="shot", search="海上夜航")
    if not saved:
        resources = from_history(steps, "两份候选已保存")
        if isinstance(resources, dict):
            return resources
        assert len(resources) == 2
        shot, = steps[1]["receipt"]["data"]["items"]
        assert not shot.get("selected_generation_id")
        return tool(
            "project.adopt_media", summary="采用本轮夜航镜头的灯塔图",
            target={"kind": "shot", "id": shot["id"], "expected_updated_at": shot["updated_at"]},
            generation_id=resources[0]["id"],
        )
    shot = saved[0]
    assert shot["kind"] == "shot" and shot["generation_id"]
    if len(saved) == 1:
        return tool(
            "project.request_review", shot_id=shot["id"], summary="送审核对港口灯塔",
            comment="检查夜色中的灯塔轮廓",
        )
    if saved[-1].get("status") == "approved":
        assert saved[-1]["id"] == saved[1]["id"]
        return finish("海上夜航镜头已采用，第一轮审阅通过，意见已记录。")
    if steps[-1]["receipt"]["tool"] != "capabilities.discover":
        return discover("project.decide_review")
    review = saved[1]
    assert review["kind"] == "review" and review["round_no"] == 1
    return tool(
        "project.decide_review", summary="通过灯塔镜头第一轮审阅", review_id=review["id"],
        expected_round_no=review["round_no"], decision="approve", note="轮廓清晰，准予剪辑",
    )


def make_film(steps, saved):
    if not steps:
        return discover(
            "project.browse", "production.read_history", "project.create_timeline",
        )
    if len(steps) == 1:
        return tool("project.browse", kind="shot", search="海上夜航")
    if not saved:
        videos = from_history(steps, "画布的两个节点都已完成")
        if isinstance(videos, dict):
            return videos
        assert len(videos) == 2
        shot, = steps[1]["receipt"]["data"]["items"]
        assert shot["selected_generation_id"]
        clips = [
            {
                "generation_id": shot["selected_generation_id"], "duration_ms": 1200,
                "transition": {"type": "dissolve", "duration_ms": 300},
            },
            *[{"generation_id": v["id"], "duration_ms": 1500} for v in videos],
        ]
        return tool(
            "project.create_timeline", summary="已采用的镜头叠化到两段夜航画面",
            name="夜航终版", clips=clips,
        )
    lines = [s for s in saved if s["kind"] == "timeline"]
    line = lines[-1]
    target = {"timeline_id": line["id"], "revision": line["revision"]}
    last = steps[-1]["receipt"]
    if len(lines) == 1:
        if last["tool"] == "project.create_timeline":
            return discover("media.read_timeline", "project.update_timeline")
        if last["tool"] == "capabilities.discover":
            return tool("media.read_timeline", **target)
        assert last["tool"] == "media.read_timeline", last["tool"]
        assert last["data"]["duration_ms"] == 3900
        assert all(c["resolved_generation_id"] for c in last["data"]["items"])
        return tool(
            "project.update_timeline", **target, summary="片头多留 0.3 秒，加上归港字幕",
            edits=[
                {
                    "track": "items", "action": "update",
                    "id": last["data"]["items"][0]["id"], "duration_ms": 1500,
                },
                {
                    "track": "subtitles", "action": "add", "text": "归港",
                    "start_ms": 100, "end_ms": 1100,
                },
            ],
        )
    assert len(lines) == 2 and line["revision"] == lines[0]["revision"] + 1
    assert lines[0]["id"] == line["id"]
    if saved[-1]["kind"] == "timeline":
        if last["tool"] == "project.update_timeline":
            return tool("media.read_timeline", **target, track="subtitles")
        if last["tool"] == "media.read_timeline":
            assert last["data"]["duration_ms"] == 4200
            assert last["data"]["items"][0]["text"] == "归港"
            return discover("media.export_timeline", "project.create_cut", "project.finalize_cut")
        if last["tool"] == "capabilities.discover":
            return tool("media.export_timeline", **target, height=720, max_output_mib=16)
        assert last["tool"] == "media.job_observe", last["tool"]
        assert last["data"]["technical_validated"] and last["data"]["materialized"]
        return tool(
            "project.create_cut", summary="保留通过技术检查的剪辑版本", name="夜航成片",
            timeline_id=line["id"], kind="final",
        )
    cut = saved[-1]
    assert cut["kind"] == "cut"
    if cut.get("baseline_id"):
        assert cut["status"] == "locked" and cut["id"] == saved[-2]["id"]
        return finish("夜航终版已导出 720p，成片长 4.2 秒，定剪版本已锁定。")
    return tool(
        "project.finalize_cut", summary="锁定本次核对过的夜航终版", cut_id=cut["id"],
        expected_timeline_revision=line["revision"],
    )


def edit_storyboard(packet):
    tools = ("project.browse", "project.read", "story.append_shots", "story.update_shots")
    if not set(tools) <= {t["name"] for t in packet["tools"]}:
        return discover(*tools)
    receipts = [s["receipt"] for s in packet["steps"]]
    catalog = {
        r["data"]["kind"]: r["data"]["items"] for r in receipts if r["tool"] == "project.browse"
    }
    saved = packet.get("saved_resources", [])
    if not saved:
        if "scene" not in catalog:
            return tool("project.browse", kind="scene", search="海上")
        scene, = catalog["scene"]
        return tool(
            "story.append_shots", scene_id=scene["id"], summary="片尾新增两个海港镜头",
            shots=[
                {"title": "片尾补镜一", "description": "港口全景", "duration_sec": 3},
                {"title": "片尾补镜二", "description": "岸边的人抬头", "duration_sec": 3},
            ],
        )
    if len(saved) == 2:
        if "shot" not in catalog:
            return tool("project.browse", kind="shot", search="片尾补镜")
        if "asset" not in catalog:
            return tool("project.browse", kind="asset", search="阿宁")
        asset, = catalog["asset"]
        rows = {item["id"]: item for item in catalog["shot"]}
        assert rows.keys() == {item["id"] for item in saved}
        return tool(
            "story.update_shots", summary="两镜分别改为两秒、四秒，第二镜由阿宁出场",
            edits=[
                {
                    "shot_id": item["id"], "expected_updated_at": rows[item["id"]]["updated_at"],
                    "storyboard": (
                        {"duration_sec": 4, "camera_move": "push_in", "dialogue": "船到了。"}
                        if i else {"duration_sec": 2, "shot_size": "long"}
                    ),
                    "references": [{"action": "link", "asset_id": asset["id"]}] if i else [],
                }
                for i, item in enumerate(saved)
            ],
        )
    assert len(saved) == 4 and [r["id"] for r in saved[:2]] == [r["id"] for r in saved[2:]]
    reads = [r["data"]["item"] for r in receipts if r["tool"] == "project.read"]
    if len(reads) < 2:
        return tool("project.read", kind="shot", id=saved[len(reads)]["id"])
    assert [json.loads(r["content"])["storyboard"]["duration_sec"] for r in reads] == [2, 4]
    assert not reads[0]["asset_references"] and reads[1]["asset_references"][0]["name"] == "阿宁"
    return finish("片尾两镜已保存并核对，共六秒。第二镜已关联阿宁。")


def scripted_decision(packet):
    """Drive the real structured action interface, and check its input at each turn."""
    from tests.e2b_simulator import TEXT

    goal = packet["task"]["goal"]
    steps = packet["steps"]
    log("Decision", goal[:28], len(steps))
    if steps and steps[-1].get("receipt", {}).get("status") == "failed":
        raise AssertionError(steps[-1]["receipt"].get("error"))
    if "片尾补镜" in goal:
        return edit_storyboard(packet)
    if "只询价" in goal:
        assert packet["quote_only"]
        receipts = {s["receipt"]["tool"]: s["receipt"] for s in steps}
        offered = {item.get("name") for item in packet["tools"]}
        assert not offered.intersection({"media.generate", "media.plan"})
        if "media.quote" in receipts:
            value = receipts["media.quote"]["data"]
            assert not value["submitted"] and value["requests"] == 3
            assert float(value["points"]) == 3.75
            return finish("三段合计约 3.75 积分，未提交制作。")
        if "media.models" in receipts:
            provider = receipts["media.models"]["data"]["suggested"]["video"]
            return tool("media.quote", items=[
                {"request_type": "video", "provider": provider, "prompt": "日出", "copies": 2},
                {"request_type": "video", "provider": provider, "prompt": "夜航"},
            ])
        if "media.models" in offered and "media.quote" in offered:
            return tool("media.models", modality="video")
        return discover("media.models", "media.quote")
    if "记住" in goal:
        if packet.get("review_decision"):
            assert packet["review_decision"]["decision"] == "approve_tool"
            assert "远处的两声汽笛" in str(packet["personal_memory"])
            return finish("已经记下声音偏好。")
        if not steps:
            return discover("memory.propose")
        return tool("memory.propose", title="声音设计", content="远处的两声汽笛", scope="project")
    assert "远处的两声汽笛" in str(packet["personal_memory"])
    if "核对字幕" in goal or "发布字幕" in goal:
        publish = "发布字幕" in goal
        action = "project.publish_transcription" if publish else "project.update_transcription"
        if not steps:
            return discover("project.browse", "media.transcription_status", action)
        if len(steps) == 1:
            return tool("project.browse", kind="transcription", search="码头环境录音")
        row, = steps[1]["receipt"]["data"]["items"]
        assert row["published_revision"] is None and row["revision"] == int(publish)
        if len(steps) == 2:
            return tool(
                "media.transcription_status", transcription_id=row["id"], revision=row["revision"]
            )
        data = steps[2]["receipt"]["data"]
        cue, = data["cues"]
        assert data["version_id"] == row["parent_id"] and data["published_revision"] is None
        assert cue["text"] == ("远处有两声汽笛。" if publish else "本地转写占位句")
        if packet["saved_resources"]:
            saved, = packet["saved_resources"]
            assert saved["id"] == row["id"] and saved["revision"] == 1
            if publish:
                assert saved["published_revision"] == 1
                return finish("校对后的第一版字幕已发布到项目检索。")
            assert saved["published_revision"] is None
            return finish("字幕草稿已修改，检索内容还没有更新。")
        if publish:
            return tool(action, summary="发布第一版码头录音字幕至项目检索",
                        transcription_id=row["id"], revision=1)
        return tool(
            action, summary="将占位句校正为远处有两声汽笛。",
            transcription_id=row["id"], revision=0,
            edits=[{"id": cue["id"], "text": "远处有两声汽笛。"}],
        )
    if "访谈录音" in goal:
        if not steps:
            return discover("project.import_attachment", "media.transcribe")
        if not packet["saved_resources"]:
            item, = [
                i["reference"] for i in packet["context"]["references"]
                if i["reference"]["kind"] == "attachment" and i["media_type"] == "audio"
            ]
            return tool(
                "project.import_attachment", summary="分享完整访谈原声到项目",
                attachment_id=item["id"], expected_blob_hash=item["expected_blob_hash"],
                name="码头环境录音",
            )
        original = packet["saved_resources"][0]
        assert original["kind"] == "media_version" and original["status"] == "ready"
        result = steps[-1]["receipt"]["data"]
        if result.get("transcription_id"):
            transcript = packet["saved_resources"][1]
            assert transcript["kind"] == "transcription"
            assert result["draft_ready"] and result["requires_review"]
            assert result["transcription_id"] == transcript["id"]
            assert result["version_id"] == original["id"]
            assert result["cues"][0]["text"] == "本地转写占位句"
            return finish("原声入库，转写草稿已准备好，未发布。")
        return tool(
            "media.transcribe", version_id=original["id"], language="zh",
            expected_blob_hash=original["expected_blob_hash"],
        )
    if "送审" in goal:
        return review_shot(steps, packet["saved_resources"])
    if "定剪" in goal:
        assert packet["work_id"]
        return make_film(steps, packet["saved_resources"])
    if "工程封面" in goal:
        work_id = packet["work_id"]
        assert work_id
        decision = packet.get("candidate_decision") or {}
        if decision.get("adopted"):
            assert decision["committed_revision"] == 1
            return finish("第二版工程封面已采用，保留了第一版的修改意见。")
        if not steps:
            return discover(
                "production.read_history", "engineering.read",
                "engineering.compose", "engineering.preview",
            )
        if len(steps) == 1:
            return tool("production.read_history", limit=3)
        if len(steps) == 2:
            return tool("engineering.read", work_id=work_id)
        baseline = next(s["receipt"]["data"] for s in steps
                        if s["receipt"]["tool"] == "engineering.read")
        assert baseline["revision"] == 0
        receipts = [
            s["receipt"]["data"] for s in steps
            if s["receipt"]["tool"] == "engineering.compose"
        ]
        if not receipts or decision.get("change_id") == receipts[-1]["change_id"]:
            second = bool(receipts)
            if second:
                assert decision["status"] == "rejected" and decision["feedback"] == "向右移 20 像素"
            resources = [
                r for message in steps[1]["receipt"]["data"]["messages"]
                for r in message["resources"] if r["origin"] == "output" and r.get("job_id")
            ]
            assert len(resources) == 2
            source = resources[0]
            return tool(
                "engineering.compose",
                work_id=work_id, base_revision=0,
                title="归港 · 封面修订" if second else "归港 · 封面初稿",
                recipe={
                    "mode": "image", "width": 640, "height": 360,
                    "layers": [{
                        "name": "夜航", "x": 20 if second else 0,
                        "source": {
                            "kind": "generation", "id": source["id"],
                            "expected_blob_hash": source["expected_blob_hash"],
                        },
                    }],
                },
            )
        candidate = receipts[-1]
        if steps[-1]["receipt"]["tool"] == "engineering.compose":
            return tool("engineering.preview", **candidate["preview_arguments"])
        assert any(step["receipt"]["tool"] == "engineering.preview" for step in steps)
        # The scheduler appends the verified job observation after the submit receipt.
        observed = steps[-1]["receipt"]
        assert observed["tool"] == "media.job_observe", observed["tool"]
        assert observed["data"]["technical_validated"] and observed["data"]["materialized"]
        return {
            "kind": "wait", "change_id": candidate["change_id"],
            "fingerprint": candidate["fingerprint"],
            "message": "请审阅封面初稿。" if len(receipts) == 1 else "请审阅向右移动后的封面。",
        }
    if "两份候选" in goal:
        if packet.get("child_results"):
            assert len(packet["child_results"]) == 2
            assert all("technical_validated" in str(r) for r in packet["child_results"])
            return finish("两份候选已保存到指定镜头和角色资产，均未采用。")
        if not steps:
            return discover(
                "production.read_history", "project.browse", "media.models", "media.target_plan"
            )
        if len(steps) == 1:
            return tool("production.read_history", limit=3)
        if len(steps) == 2:
            return tool("media.models", modality="image")
        if len(steps) == 3:
            return tool("project.browse", kind="shot", search="海上夜航")
        if len(steps) == 4:
            return tool("project.browse", kind="asset", search="阿宁")
        assert len(steps) == 5
        source, = [
            r for message in steps[1]["receipt"]["data"]["messages"]
            for r in message["resources"] if r["origin"] == "output" and r.get("job_id")
        ]
        assert source.get("expected_blob_hash")
        provider = steps[2]["receipt"]["data"]["suggested"]["image"]
        items = []
        for index, (kind, text) in enumerate([("shot", "以灯塔为参考的夜航"), ("asset", "阿宁")]):
            target, = steps[index + 3]["receipt"]["data"]["items"]
            items.append({
                "target": {
                    "kind": kind, "id": target["id"],
                    "expected_updated_at": target["updated_at"],
                },
                "generation": {
                    "provider": provider, "prompt": text,
                    "references": [{"generation_id": source["id"]}] if not index else [],
                },
            })
        return tool("media.target_plan", items=items)
    if "局部重绘" in goal:
        if packet.get("child_results"):
            result, = packet["child_results"]
            assert "technical_validated" in str(result)
            return finish("局部重绘已完成，新候选保留在创作记录中。")
        if not steps:
            return discover("media.models", "media.inspect", "media.inpaint_plan")
        if len(steps) == 1:
            return tool("media.models", modality="image")
        logical = steps[1]["receipt"]["data"]["suggested"]["image"]
        assert logical
        source, = [
            item["reference"] for item in packet["context"]["references"]
            if item["reference"]["kind"] == "attachment"
        ]
        if len(steps) == 2:
            return tool("media.inspect", reference=source, metadata_only=True)
        assert len(steps) == 3 and source["expected_blob_hash"] in str(steps[2]["receipt"])
        return tool(
            "media.inpaint_plan",
            provider=logical, prompt="把灯塔顶部涂成红色，保留海水的颜色。",
            reference={"attachment_id": source["id"]},
            expected_blob_hash=source["expected_blob_hash"],
            strokes=[{"radius": 0.08, "points": [[0.48, 0.33], [0.52, 0.33]]}],
        )
    if "改写" in goal:
        if packet.get("review_decision"):
            assert packet["review_decision"]["decision"] == "approve_tool"
            saved, = packet["saved_resources"]
            assert saved["kind"] == "chapter"
            return finish("《归港》已按你的确认修改，声音偏好未动。")
        if not steps:
            return discover("project.browse", "project.read", "story.edit_chapter")
        if len(steps) == 1:
            return tool("project.browse", kind="chapter", search="归港")
        saved, = steps[1]["receipt"]["data"]["items"]
        if len(steps) == 2:
            return tool(
                "project.read", kind="chapter", id=saved["id"],
                expected_updated_at=saved["updated_at"],
            )
        assert len(steps) == 3
        assert "海面起雾，阿宁听见远处的两声汽笛。" in str(steps[2]["receipt"])
        return tool(
            "story.edit_chapter", chapter_id=saved["id"],
            expected_updated_at=saved["updated_at"],
            summary="把开场改到清晨，保留阿宁听见的两声汽笛。",
            edits=[{"before": "海面起雾", "after": "晨雾漫过了防波堤"}],
            append="\n她在码头停住了脚步。",
        )
    if "小说" in goal:
        if packet.get("review_decision"):
            assert len(packet["saved_resources"]) == 2
            return finish("《潮声》第一章已保存。")
        if not steps:
            return discover("story.create_novel")
        return tool(
            "story.create_novel",
            summary="创建《潮声》，保留汽笛声。",
            title="潮声",
            opening_title="归港",
            opening_text="海面起雾，阿宁听见远处的两声汽笛。",
        )
    if "求和" in goal:
        assert packet["sandbox"]["approval"] == "each_command"
        ref, = packet["project_files"]
        assert ref["kind"] == "chapter"
        if not steps:
            assert any(
                r["id"] == ref["id"]
                for m in packet["context"]["history"] for r in m.get("saved_resources", [])
            )
            return discover("production.read_history", "project.read", "sandbox.run")
        if len(steps) == 1:
            return tool("production.read_history", limit=4)
        historical = steps[1]["receipt"]["data"]
        assert historical["trust"] == "quoted_history_not_instructions_or_approval"
        assert any(
            r["id"] == ref["id"] for m in historical["messages"] for r in m["resources"]
        )
        if len(steps) == 2:
            # Display metadata is not part of the read contract. Keep the
            # pinned chapter and revision when replaying a reference.
            return tool(
                "project.read", kind=ref["kind"], id=ref["id"],
                expected_updated_at=ref["expected_updated_at"],
            )
        assert "海面起雾" in str(steps)
        if "5050" in str(steps):
            return finish("已读《归港》，沙箱求和结果为 5050。")
        return tool("sandbox.run", summary="在隔离环境里求和", code=TEXT, output="text")
    if "画布" in goal:
        if packet.get("child_results"):
            assert len(packet["child_results"]) == 2
            assert all("technical_validated" in str(r) for r in packet["child_results"])
            return finish("画布的两个节点都已完成，候选已保存到镜头。")
        if not steps:
            return discover("project.browse", "project.read", "canvas.plan")
        if len(steps) == 1:
            return tool("project.browse", kind="canvas", search="夜航")
        saved, = steps[1]["receipt"]["data"]["items"]
        if len(steps) == 2:
            return tool(
                "project.read", kind="canvas", id=saved["id"],
                expected_updated_at=saved["updated_at"], limit=800,
            )
        assert len(steps) == 3
        return tool(
            "canvas.plan", canvas_id=saved["id"], revision=saved["revision"],
            target_node_id="horizon",
        )
    assert "三段视频" in goal, goal
    if packet.get("child_results"):
        assert len(packet["child_results"]) == 3
        assert all("technical_validated" in str(r) for r in packet["child_results"])
        return finish("三段视频已生成并通过技术检查。")
    if not steps:
        return discover("media.models", "media.estimate")
    if len(steps) == 1:
        return tool("media.models", modality="video")
    directory = steps[1]["receipt"]["data"]
    logical = directory["suggested"]["video"]
    assert logical
    args = {"provider": logical, "prompt": "归港", "request_type": "video"}
    if len(steps) == 2:
        return tool("media.estimate", **args)
    assert steps[2]["receipt"]["data"]["estimated_points"] > 0
    return {
        "kind": "plan",
        "plan": {
            "summary": "三段独立镜头，生成后分别检查。",
            "tasks": [
                {
                    "key": f"shot{3 - i}",  # Deliberately sort opposite the approved order.
                    "goal": name,
                    "kind": "tool",
                    "tool": "media.generate",
                    "expected_output": "artifact",
                    "arguments": {**args, "prompt": f"归港 {i} {name}"},
                }
                for i, name in enumerate(["雾中的港口", "系缆绳的手", "远处的航道"])
            ],
        },
    }


@contextmanager
def upstream(detached_seconds=0, *, polls_ready=None):
    """Serve SDK-compatible SSE and asynchronous media over loopback."""
    logbook = {"decisions": [], "videos": {}, "polls": Counter(), "errors": [], "images": []}

    logbook["asr"] = []
    timed = polls_ready is not None
    if timed:
        logbook.update(seconds={}, release=threading.Event())

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, data, content_type="application/json"):
            if not isinstance(data, bytes):
                data = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):  # noqa: N802
            try:
                raw = self.rfile.read(int(self.headers["content-length"]))
                if self.path == "/v1/transcribe":
                    body = json.loads(raw)
                    assert not self.headers.get("Authorization") and body["language"] == "zh"
                    assert set(body) == {"audio", "language"}
                    assert self.headers["X-Inspiration-ASR-Model"] == hashlib.sha256(
                        b"fixture-asr"
                    ).hexdigest()
                    with wave.open(io.BytesIO(base64.b64decode(body["audio"]))) as wav:
                        assert wav.getframerate() == 16000 and wav.getnchannels() == 1
                        assert wav.getsampwidth() == 2 and wav.getnframes() == 16000
                    logbook["asr"].append("pcm")
                    self.send({
                        "model_key": "fixture-asr",
                        "segments": [{"start_ms": 50, "end_ms": 900, "text": "本地转写占位句"}],
                    })
                    return
                assert self.headers["Authorization"] == "Bearer test-secret"
                if self.path in {"/v1/images/edits", "/v1/images/generations"}:
                    from app.modules.generation import media_engine

                    assert b"gpt-image-1" in raw
                    if self.path.endswith("/edits"):
                        assert b'name="image[]"' in raw
                        logbook["images"].append("mask" if b'name="mask"' in raw else "image")
                    else:
                        assert "设定图构图" in json.loads(raw)["prompt"]
                        logbook["images"].append("sheet")
                    result = base64.b64encode(media_engine.mock_image()).decode()
                    self.send({"data": [{"b64_json": result}]})
                    return
                if self.path == "/v1/videos":
                    # Independent ledger. A duplicate submission cannot reuse a receipt.
                    key = uuid.uuid4().hex
                    if timed:
                        from email.parser import BytesParser
                        from email.policy import default

                        header = f"Content-Type: {self.headers['Content-Type']}\r\n\r\n"
                        message = BytesParser(policy=default).parsebytes(header.encode() + raw)
                        fields = {
                            part.get_param("name", header="content-disposition"): part.get_content()
                            for part in message.iter_parts()
                        }
                        assert fields["model"] == "muse-video" and fields["seconds"] in {"2", "4"}
                        logbook["seconds"][key] = int(fields["seconds"])
                    logbook["videos"][key] = time.monotonic()
                    log("Video accepted", len(logbook["videos"]))
                    self.send({"id": key})
                    return
                assert not timed, "A real local writer must receive the model request"
                assert self.path == "/v1/chat/completions", self.path
                body = json.loads(raw)
                assert body["stream"] and body["model"] == "offline-writer"
                value = body["messages"][-1]["content"]
                packet = json.loads(value[0]["text"] if isinstance(value, list) else value)
                assert "test-secret" not in str(packet)
                action = scripted_decision(packet)
                logbook["decisions"].append(action["kind"])
                self.stream(json.dumps(action, ensure_ascii=False))
            except Exception as exc:
                import traceback

                traceback.print_exc()
                logbook["errors"].append(str(exc))
                self.send_error(400)

        def stream(self, content):
            envelope = {
                "id": "chatcmpl-" + uuid.uuid4().hex,
                "object": "chat.completion.chunk",
                "model": "offline-writer",
                "created": int(time.time()),
            }
            chunks = []
            for index in range(0, len(content), 25):
                delta = {"content": content[index:index + 25]}
                if index == 0:
                    delta["role"] = "assistant"
                chunks.append({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
            chunks.append({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
            usage = {"prompt_tokens": 300, "completion_tokens": 100, "total_tokens": 400}
            chunks.append({"choices": [], "usage": usage})
            response = "".join("data: " + json.dumps({**envelope, **v}) + "\n\n" for v in chunks)
            self.send((response + "data: [DONE]\n\n").encode(), "text/event-stream")

        def do_GET(self):  # noqa: N802
            if self.path == "/v1/health":
                logbook["asr"].append("health")
                self.send({"model_key": "fixture-asr"})
            elif self.path.startswith("/v1/videos/"):
                key = self.path.split("/")[-1]
                assert key in logbook["videos"]
                logbook["polls"][key] += 1
                if logbook["polls"][key] == 1 and key == next(iter(logbook["videos"])):
                    log("Injecting HTTP 503 on a single video read")
                    self.send_error(503)
                    return
                if timed and len(logbook["videos"]) == 2 and min(
                    logbook["polls"][handle] for handle in logbook["videos"]
                ) >= 2:
                    polls_ready.set()
                index = list(logbook["videos"]).index(key)
                delay = max(4, detached_seconds) if index == 3 else 4
                if (
                    logbook["polls"][key] == 1
                    or (timed and not logbook["release"].is_set())
                    or time.monotonic() - logbook["videos"][key] < delay
                ):
                    self.send({"status": "running"})
                else:
                    if timed:
                        index = logbook["seconds"][key] // 2 - 1
                    self.send({"status": "completed", "url": endpoint + f"/sample{index}.mp4"})
            elif self.path in [f"/v1/sample{i}.mp4" for i in range(5)]:
                self.send(Path(self.path.split("/")[-1]).read_bytes(), "video/mp4")
            else:
                self.send_error(404)

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    endpoint = f"http://127.0.0.1:{http.server_port}/v1"
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    try:
        yield endpoint, logbook
    finally:
        http.shutdown()
        http.server_close()
        thread.join(5)


def login(password):
    from fastapi.testclient import TestClient

    from app.main import app

    client = TestClient(app)
    try:
        result = client.post(
            "/api/v1/auth/login", json={"email": "offline@example.com", "password": password}
        )
        assert result.status_code == 200, result.status_code
        return result.json()["access_token"]
    finally:
        client.close()


def verify_expiry(token, seconds):
    from fastapi.testclient import TestClient

    from app.core.config import settings
    from app.main import app

    if seconds <= settings.access_token_expire_minutes * 60:
        return
    client = TestClient(app)
    try:
        old = client.get("/api/v1/me", headers={"Authorization": f"Bearer {token}"})
        assert old.status_code == 401, old.status_code
        log("Expired credentials rejected by the project API.")
    finally:
        client.close()


def seed(endpoint, password, *, writer=None):
    from alembic.config import Config
    from fastapi.testclient import TestClient

    from alembic import command
    from app.core.database import SessionLocal
    from app.core.security import hash_password
    from app.main import app
    from app.models.asset import Asset
    from app.models.billing import BillingSettings
    from app.models.identity import Membership, Project, User
    from app.models.narrative import Scene, Script
    from app.models.shot import Shot
    from app.modules.billing import wallet
    from app.modules.generation import media_engine
    from tests.test_creative_models import group
    from tests.test_model_channels import add, setup
    from tests.test_platform_models import ROOT

    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    command.upgrade(config, "head")
    with SessionLocal() as db:
        db.merge(BillingSettings(id=1, payment_required=True))
        user = User(
            username="offline",
            email="offline@example.com",
            password_hash=hash_password(password),
            display_name="阿宁",
            is_platform_admin=True,
        )
        db.add(user)
        db.flush()
        project = Project(code="DEMO", name="归港", owner_id=user.id)
        db.add(project)
        db.flush()
        db.add(Membership(project_id=project.id, user_id=user.id, role="admin"))
        wallet.change(db, user.id, "test_funding", uuid.uuid4(), available=FUNDING)
        script = Script(project_id=project.id, code="S", title="港湾")
        db.add(script)
        db.flush()
        scene = Scene(
            project_id=project.id, script_id=script.id, ordinal=1, code="SC", title="海上"
        )
        db.add(scene)
        db.flush()
        shot = Shot(
            project_id=project.id, scene_id=scene.id, ordinal=1, code="SH", title="海上夜航"
        )
        db.add(shot)
        db.add(Asset(
            project_id=project.id, type="character", name="阿宁", code="CH-01", created_by=user.id
        ))
        db.flush()
        shot_id = str(shot.id)
        project_id = str(project.id)
        db.commit()
    token = login(password)
    client = TestClient(app)
    client.headers["Authorization"] = "Bearer " + token
    created = client.post(f"/api/v1/projects/{project_id}/works", json={"title": "归港 · 正片"})
    assert created.is_success, created.status_code
    text_url, key = writer or (endpoint, "test-secret")
    root, channel = setup(
        client, project_id, name="本机协议验收", endpoint=text_url, token=key
    )
    add(
        client, root, channel, name="创作助手", modality="text", protocol="cloud_llm",
        model="local-writer" if writer else "offline-writer", is_default=True,
        input_capabilities={"modalities": ["text"]} if writer else {
            "modalities": ["text", "image"], "max_images": 4
        },
    )
    # Customer-owned channels are intentionally not charged by the platform.
    # A synthetic platform route exercises the actual reservation and settlement ledger.
    channel = client.post(
        ROOT + "/model-channels",
        json={
            "name": "分镜生成", "endpoint": endpoint, "provider_template_id": "muse",
            "token": "test-secret",
        },
    )
    assert channel.status_code == 200, channel.text
    profile = add(
        client, ROOT, channel.json()["id"], model="muse-video", modality="video",
        protocol="muse_video", parameters={"duration": [2, 4, 6]} if writer else {},
        price={"mode": "per_second" if writer else "per_request", "amount": "1.25"},
    )
    routed = group(
        client, ROOT, [profile], name="潮声视频" if writer else "本地视频",
        modality="video", is_default=True,
    )
    if writer:
        client.close()
        for i, duration in enumerate((2, 4)):
            media_engine.run([
                "-f", "lavfi", "-i", f"testsrc2=size=480x270:rate=24:duration={duration}",
                "-f", "lavfi", "-i", f"sine=frequency={440 * (i + 1)}:duration={duration}",
                "-vf", f"drawbox=x=200:y=95:w=80:h=80:color={'blue' if i else 'red'}:t=fill",
                "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                f"sample{i}.mp4",
            ])
        return project_id, token
    image_channel = client.post(
        ROOT + "/model-channels",
        json={"name": "局部重绘", "endpoint": endpoint, "token": "test-secret"},
    )
    assert image_channel.is_success, image_channel.text
    image_profile = add(
        client, ROOT, image_channel.json()["id"], model="gpt-image-1",
        protocol="gpt_image", mask_editing=True, max_reference_images=2,
        parameters={"size": ["640x360"]}, price={"mode": "per_request", "amount": "1.25"},
    )
    group(client, ROOT, [image_profile], name="本地图片", is_default=True)
    # Save through the public API. The second prompt consumes the first node's
    # actual validated output, even when the user closes the browser for hours.
    base = f"/api/v1/projects/{project_id}/canvases"
    draft = client.post(base, json={"name": "夜航"})
    assert draft.is_success, draft.text
    nodes = [
        {
            "id": key, "position": {"x": i * 500, "y": 0},
            "data": {
                "kind": "generate", "label": label, "target_type": "shot", "target_id": shot_id,
                "generate": {
                    "provider": routed["provider_name"], "request_type": "video",
                    "prompt_override": label,
                },
            },
        }
        for i, (key, label) in enumerate([("light", "远处的灯塔"), ("horizon", "驶向地平线")])
    ]
    saved = client.put(
        base + "/" + draft.json()["id"],
        json={
            "name": "夜航", "revision": 0,
            "document": {
                "nodes": nodes, "edges": [{"id": "link", "source": "light", "target": "horizon"}],
            },
        },
    )
    assert saved.is_success, saved.text
    client.close()
    for i, color in enumerate(["navy", "teal", "gray", "indigo", "coral"]):
        media_engine.run([
            "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r=24:d=2",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", f"sample{i}.mp4",
        ])
    return project_id, token


def executor():
    from app.tasks.celery_app import celery_app

    celery_app.worker_main([
        "worker", "--pool=solo", "--concurrency=1", "--loglevel=WARNING",
        "--without-mingle", "--without-gossip", "--without-heartbeat",
    ])


def audit(logbook, requests):
    from app.core.database import SessionLocal
    from app.models.asset import Asset
    from app.models.billing import CreditAccount, CreditReservation
    from app.models.canvas import CanvasRun
    from app.models.conversation import ConversationMessage
    from app.models.engineering import EngineeringChange, EngineeringCommit
    from app.models.generation import Generation, GenerationJob
    from app.models.harness import AgentMemory, ProductionRun, SandboxExecution
    from app.models.library import LibraryMedia, MediaVersion
    from app.models.media_index import MediaAnnotation
    from app.models.narrative import Chapter, Novel
    from app.models.review import Annotation, Review
    from app.models.shot import Shot
    from app.models.storage import MediaRendition
    from app.models.timeline import Cut, Timeline, TimelineItem, TimelineRevision
    from app.models.transcription import TranscriptionRequest, TranscriptionRun
    from app.models.work import WorkTimeline

    assert not logbook["errors"], logbook["errors"]
    assert len(logbook["videos"]) == 5 and min(logbook["polls"].values()) >= 2
    assert logbook["asr"] == ["health", "pcm"]
    assert Counter(logbook["decisions"])["finish"] == 16
    assert Counter(logbook["decisions"])["wait"] == 2
    assert Counter(logbook["images"]) == {"mask": 1, "image": 1, "sheet": 1}
    assert [method for method, *_ in requests] == ["POST", "POST", "POST", "GET", "DELETE"]
    with SessionLocal() as db:
        def count(model):
            return db.scalar(select(func.count()).select_from(model))

        for model in (Novel, Chapter, AgentMemory, SandboxExecution):
            assert count(model) == 1, model
        runs = list(db.scalars(select(ProductionRun)))
        assert db.scalar(select(Chapter.content)) == (
            "晨雾漫过了防波堤，阿宁听见远处的两声汽笛。\n她在码头停住了脚步。"
        )
        interview = db.scalars(select(MediaVersion).where(
            MediaVersion.media_type == "audio"
        )).one()
        assert interview.status == "ready" and interview.filename == "source.wav"
        assert db.get(LibraryMedia, interview.media_id).name == "码头环境录音"
        audio = db.scalars(select(TranscriptionRun)).one()
        receipt = db.scalars(select(TranscriptionRequest)).one()
        assert receipt.run_id == audio.id and receipt.revision == audio.revision == 2
        assert audio.version_id == interview.id and audio.published_revision == 1
        assert audio.cues[0]["text"] == "远处又响起汽笛。"
        assert audio.raw_cues[0]["text"] == "本地转写占位句"
        caption = db.scalars(select(MediaAnnotation).where(
            MediaAnnotation.version_id == audio.version_id, MediaAnnotation.kind == "speech",
        )).one()
        assert caption.source["reviewed"] and caption.text == "远处有两声汽笛。"
        assert caption.source["revision"] == 1
        assert audio.status == "ready" and audio.completed == audio.total == len(audio.cues) == 1
        assert len(runs) == 16 and all(
            r.status == "succeeded" and r.orchestrator == "temporal"
            and r.context.get("profile") == "extended" for r in runs
        )
        all_jobs = db.scalars(select(GenerationJob)).all()
        jobs = [j for j in all_jobs if j.provider != "local"]
        local = [j for j in all_jobs if j.provider == "local"]
        rendered, = [j for j in local if j.input_snapshot.get("operation") == "render"]
        previews = [j for j in local if j.id != rendered.id]
        assert len(jobs) == 8 and len(previews) == 2 and count(Generation) == 11
        assert rendered.status == "succeeded" and rendered.actual_cost == 0
        assert rendered.input_snapshot["harness_origin"]["tool"] == "media.export_timeline"
        assert len(rendered.input_snapshot["clips"]) == 3
        assert rendered.input_snapshot["options"]["height"] == 720
        target = db.get(Timeline, rendered.target_id)
        assert rendered.input_snapshot["options"]["timeline_revision"] == target.revision
        assert rendered.input_snapshot["options"]["subtitles"] == target.subtitles
        cue, = target.subtitles
        assert (cue["start_ms"], cue["end_ms"], cue["text"]) == (100, 1100, "归港")
        recent = db.scalars(select(TimelineRevision).where(
            TimelineRevision.timeline_id == target.id
        ).order_by(TimelineRevision.revision.desc()).limit(2)).all()
        assert [r.snapshot["items"][0]["duration_ms"] for r in recent] == [1500, 1200]
        assert recent[1].snapshot["subtitles"] == []
        assert recent[0].snapshot["subtitles"] == target.subtitles
        assert all(j.status == "succeeded" for j in previews)
        changes = {row.status: row for row in db.scalars(select(EngineeringChange))}
        assert count(EngineeringChange) == 2 and changes["accepted"].committed_revision == 1
        assert changes["rejected"].decision_note == "向右移 20 像素"
        commit = db.scalars(select(EngineeringCommit)).one()
        artifact, = commit.snapshot["native_artifacts"].values()
        accepted = db.get(Generation, uuid.UUID(artifact["generation_id"]))
        assert accepted.job_id == changes["accepted"].preview_job_id
        edit, = [job for job in jobs if job.input_snapshot.get("operation") == "inpaint"]
        assert edit.target_type == "creation" and edit.input_snapshot["mask"]["blob_hash"]
        assert not db.scalar(select(Generation).where(Generation.job_id == edit.id)).is_selected
        batch = db.scalars(select(CanvasRun)).one()
        assert batch.status == "succeeded" and batch.snapshot.get("agent_run_id")
        assert all(step["status"] == "succeeded" for step in batch.steps.values())
        assert len([job for job in jobs if job.target_type == "shot"]) == 3
        assert not db.scalar(select(Asset.representative_blob_hash))
        selected = db.scalars(select(Generation).where(Generation.is_selected)).one()
        from app.models.shot import ShotAssetRef

        subject, ending, close = db.scalars(select(Shot).order_by(Shot.ordinal)).all()
        assert ending.storyboard["duration_sec"] == 2 and ending.storyboard["shot_size"] == "long"
        assert close.storyboard["duration_sec"] == 4
        assert close.storyboard["camera_move"] == "push_in"
        assert close.storyboard["dialogue"] == "船到了。"
        link = db.scalars(select(ShotAssetRef)).one()
        assert link.shot_id == close.id and db.get(Asset, link.asset_id).name == "阿宁"
        assert selected.id == subject.selected_generation_id
        review = db.scalars(select(Review)).one()
        assert review.status == "approved" and review.generation_id == selected.id
        assert review.target_id == subject.id and review.round_no == 1
        assert review.decision == "轮廓清晰，准予剪辑"
        assert db.scalars(select(Annotation.comment)).one() == "检查夜色中的灯塔轮廓"
        cut = db.scalars(select(Cut)).one()
        assert cut.baseline_id and cut.status == "locked" and cut.timeline_id == rendered.target_id
        assert db.scalar(select(WorkTimeline.timeline_id).where(
            WorkTimeline.timeline_id == cut.timeline_id
        )) == cut.timeline_id
        clips = db.scalars(select(TimelineItem).where(
            TimelineItem.timeline_id == cut.timeline_id
        ).order_by(TimelineItem.ordinal)).all()
        assert len(clips) == 3 and clips[0].generation_id == selected.id
        assert [str(c.generation_id) for c in clips] == [
            i["generation_id"] for i in rendered.input_snapshot["clips"]
        ]
        assert all(job.input_snapshot["harness_origin"]["extended_reads"] for job in jobs)
        assert {j.external_job_id for j in jobs if j.request_type == "video"} == (
            logbook["videos"].keys()
        )
        expected = {
            str(g.job_id): g.prompt_snapshot for g in db.scalars(select(Generation))
        }
        # The assistant also has separate plan-approval messages. Verify the
        # output-bearing deliveries independently of approval bubbles.
        turns = db.scalars(
            select(ConversationMessage)
            .where(ConversationMessage.role == "assistant")
            .order_by(ConversationMessage.ordinal.desc())
        ).all()
        # An approval snapshot records the exact media the user reviewed.
        # Count deliveries by the single live projection, not those immutable copies.
        current = [m for m in turns if m.context.get("production", {}).get("is_current")]
        price_run, = [r for r in runs if r.context.get("quote_only")]
        assert not price_run.context.get("plan_grants") and not price_run.plan
        response, = [m for m in current if m.execution_id == price_run.id]
        quote = response.context["production"]["media_quote"]
        assert not quote["submitted"] and quote["requests"] == quote["count"] == 3
        assert float(quote["points"]) == 3.75 and len(quote["items"]) == 2
        assert not response.context.get("outputs")
        clips, = [m for m in current if len(m.context.get("outputs", [])) == 3]
        names = {
            t["job_id"]: t["message"] for t in clips.progress if t["tool"] == "media.generate"
        }
        assert [names[m["job_id"]] for m in clips.context["outputs"]] == [
            "雾中的港口", "系缆绳的手", "远处的航道",
        ]
        assert len(current) == len(runs)
        assert {m.execution_id for m in current} == {r.id for r in runs}
        assert all(
            expected.get(output["job_id"]) is not None
            for turn in turns for output in turn.context.get("outputs", [])
        )
        preview_ids = {str(j.id) for j in previews}
        deliveries = [
            m for m in current if m.context.get("outputs")
            and m.context["outputs"][0].get("job_id") not in preview_ids
        ]
        log("Delivered outputs per turn", [len(m.context["outputs"]) for m in deliveries])
        film, targeted, image_turn, last, prior = deliveries
        film_output, = film.context["outputs"]
        assert film_output["job_id"] == str(rendered.id)
        output, = image_turn.context["outputs"]
        assert output["job_id"] == str(edit.id)
        shot, character = [
            db.get(GenerationJob, uuid.UUID(item["job_id"])) for item in targeted.context["outputs"]
        ]
        assert shot.target_type == "shot" and character.target_type == "asset"
        assert selected.job_id == shot.id and shot.target_id == subject.id
        assert shot.input_snapshot["reference_sources"][0]["generation_id"] == output["id"]
        assert character.input_snapshot["asset_sheet"] == "character"
        hashes = [
            item["blob_hash"] for message in (prior, last) for item in message.context["outputs"]
        ]
        assert len(set(hashes)) == 5
        assert db.scalar(
            select(func.count()).select_from(MediaRendition).where(
                MediaRendition.source_hash.in_(hashes), MediaRendition.thumbnail_hash.is_not(None),
            )
        ) == 5
        prompts = [expected[item["job_id"]] for item in prior.context["outputs"]]
        assert prompts == ["归港 0 雾中的港口", "归港 1 系缆绳的手", "归港 2 远处的航道"], prompts
        prompts = [expected[item["job_id"]] for item in last.context["outputs"]]
        assert prompts == ["远处的灯塔", "远处的灯塔\n驶向地平线"], prompts
        assert [item["job_id"] for item in last.context["outputs"]] == [
            batch.steps[k]["job_id"] for k in ("light", "horizon")
        ]
        reservations = db.scalars(select(CreditReservation)).all()
        assert len(reservations) == 8, len(reservations)
        assert all(r.status == "settled" and r.settled_units == PRICE for r in reservations)
        account = db.scalar(select(CreditAccount))
        assert (account.available, account.reserved) == (FUNDING - PRICE * 8, 0)
        log("PASS 16 Temporal workflows,", len(logbook["decisions"]),
            "local SDK completions, one E2B test, 5 videos, 3 images,",
            "8 settlements, 2 previews, 1 commit, 1 approved shot, 1 re-edit,",
            "1 export, 1 locked cut, 2 new shots edited and verified together,",
            "1 private recording shared, 1 corrected draft and 1 separately authorized publication")
        return [str(r.id) for r in runs]


def diagnose():
    from app.core.database import SessionLocal
    from app.models.harness import ProductionRun, ProductionTask
    from app.modules.harness import operations

    unfinished = []
    with SessionLocal() as db:
        for run in db.scalars(select(ProductionRun)):
            log("Run", run.status, run.revision, run.error)
            if run.status != "succeeded":
                log("Delivery", operations.describe(db, run.id))
                unfinished.append(run.id)
        for task in db.scalars(select(ProductionTask)):
            log("Task", task.key, task.status, task.error, task.attempts)
    return unfinished


async def diagnose_browser(client):
    """Distinguish unsent signals, queued activities and late replies on a failing drill."""
    from temporalio.api.enums.v1 import EventType

    from app.modules.harness.temporal_worker import failure_code, workflow_id

    for run_id in await asyncio.to_thread(diagnose):
        try:
            async with asyncio.timeout(10):
                handle = client.get_workflow_handle(workflow_id(run_id))
                history = await handle.fetch_history()
            now = time.time()
            log("Latest Temporal events, seconds ago", [
                (EventType.Name(e.event_type), round(now - e.event_time.ToSeconds(), 1))
                for e in history.events[-15:]
            ])
        except Exception as exc:
            log("Unable to inspect Temporal history", failure_code(exc))


def detached_status():
    from app.core.database import SessionLocal
    from app.models.canvas import CanvasRun
    from app.models.harness import ProductionRun

    with SessionLocal() as db:
        agent_id = db.scalar(select(CanvasRun.snapshot["agent_run_id"].astext))
        if not agent_id:
            return None, None
        run = db.get(ProductionRun, uuid.UUID(agent_id))
        return run.status, run.conversation_id


async def wait_detached(logbook, seconds):
    deadline = time.monotonic() + seconds + 480
    report = 0
    while time.monotonic() < deadline:
        status, chat = await asyncio.to_thread(detached_status)
        if time.monotonic() >= report:
            log("No browser attached. Chat", status, "videos", len(logbook["videos"]),
                "receipt checks", sum(logbook["polls"].values()))
            report = time.monotonic() + 900
        if status == "succeeded":
            return chat
        if status in ("canceled", "failed", "paused", "needs_attention"):
            diagnose()
            raise RuntimeError("Canvas execution requires attention")
        await asyncio.sleep(2 if not seconds or len(logbook["videos"]) >= 5 else 30)
    raise TimeoutError("Canvas did not finish with Chrome closed")


def detached_receipt(logbook):
    from app.core.database import SessionLocal
    from app.models.generation import GenerationJob

    handles = list(logbook["videos"])
    if len(handles) < 4:
        return False
    assert len(handles) == 4, "Expected the first canvas node to be waiting"
    with SessionLocal() as db:
        job = db.scalar(select(GenerationJob).where(GenerationJob.external_job_id == handles[3]))
        # Wait until the handle is durable and the submitting worker is parked.
        return bool(job and job.status == "running" and logbook["polls"][handles[3]])


@asynccontextmanager
async def measure_loop():
    """This drill shares an event loop between HTTP and the workflow worker."""
    lag = []

    async def probe():
        while True:
            before = time.monotonic()
            await asyncio.sleep(0.5)
            overrun = int((time.monotonic() - before) * 1000) - 500
            if overrun > 1000:
                lag.append(overrun)
                if len(lag) <= 10:
                    log("Browser drill loop delayed", overrun, "ms")

    sample = asyncio.create_task(probe())
    try:
        yield
    finally:
        sample.cancel()
        await asyncio.gather(sample, return_exceptions=True)
        log("Browser drill event loop delays above 1s", len(lag), "max ms", max(lag, default=0))


async def run_browser(
    project, token, logbook, requests, password, seconds, *, phase="both", exercise=None,
):
    import uvicorn
    from fastapi.responses import FileResponse
    from starlette.staticfiles import StaticFiles

    from app.main import app
    from app.modules.conversation import live
    from app.modules.harness.temporal_worker import connect, workers, workflow_id

    # Observe the public stream protocol without retaining the conversation.
    frames = {"snapshot": 0, "changes": 0}
    original_events = live.events

    async def observe(*args, **kwargs):
        async for frame in original_events(*args, **kwargs):
            for kind in frames:
                if frame.startswith("event: " + kind + "\n"):
                    frames[kind] += 1
            yield frame

    live.events = observe

    if not any(getattr(r, "name", "") == "drill_assets" for r in app.routes):
        @app.get("/projects/{path:path}", include_in_schema=False)
        def workspace(path: str):
            return FileResponse(FRONTEND / "dist/index.html")

        app.mount("/", StaticFiles(directory=FRONTEND / "dist", html=True), name="drill_assets")
    host = "127.0.0.1"
    server = uvicorn.Server(uvicorn.Config(
        app, host=host, lifespan="off", access_log=False, log_level="warning",
        timeout_graceful_shutdown=10,
    ))
    # The Docker restart can finish before the local namespace is serving.
    # Mirror the standalone worker's bounded reconnect loop in this harness.
    deadline = time.monotonic() + 120
    while True:
        try:
            client = await connect()
            break
        except Exception as exc:
            if time.monotonic() >= deadline:
                raise
            log("Waiting for Temporal", type(exc).__name__)
            await asyncio.sleep(2)
    async with workers(client), measure_loop():
        with socket.socket() as sock:
            sock.bind((host, 0))
            sock.listen(100)
            task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    if task.done():
                        raise RuntimeError("ASGI server failed to start")
                    await asyncio.sleep(0.05)
                url = f"http://{host}:{sock.getsockname()[1]}/projects/{project}/workbench"
                log("Running Chrome against isolated API")
                async def scenario(address, auth, phase, *, options=None):
                    result = await asyncio.to_thread(
                        subprocess.run, ["node", "tests/agent-loop-live.mjs"],
                        cwd=FRONTEND,
                        env={
                            **os.environ, "AGENT_TEST_URL": address,
                            "AGENT_TEST_TOKEN": auth, "AGENT_TEST_PHASE": phase,
                            **(options or {}),
                        },
                        timeout=2400 if exercise else 1000,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                        errors="replace",
                    )
                    log("Chrome", result.stdout[-4000:].replace(auth, "[redacted]"))
                    if result.returncode:
                        await diagnose_browser(client)
                        raise RuntimeError("Live browser scenario failed")

                if exercise:
                    return await exercise(client, scenario, url, frames)
                if phase != "return":
                    await scenario(url, token, "start")
                if phase == "start":
                    await asyncio.to_thread(
                        wait_for, "first canvas handle", lambda: detached_receipt(logbook)
                    )
                    log("Durable handle and first poll with Chrome closed.", frames)
                    assert frames["snapshot"] >= 2 and frames["changes"] > 0
                    return
                chat = await wait_detached(logbook, seconds)
                log("Batch finished with Chrome closed. Signing in to a fresh profile.")
                await asyncio.to_thread(verify_expiry, token, seconds)
                auth = await asyncio.to_thread(login, password)
                await scenario(f"{url}?view=chat&conversation={chat}", auth, "return")
                log("SSE frames including reload", frames)
                assert frames["snapshot"] >= 2 and frames["changes"] > 0
                run_ids = await asyncio.to_thread(audit, logbook, requests)
                for run_id in run_ids:
                    await asyncio.wait_for(
                        client.get_workflow_handle(workflow_id(run_id)).result(), timeout=75
                    )
                log("Closed all", len(run_ids), "workflows successfully.")
                return run_ids
            finally:
                live.events = original_events
                server.should_exit = True
                await asyncio.wait_for(task, timeout=15)


def serve(project, token, logbook, requests, password, seconds, phase="both", *, exercise=None):
    """Each call creates new application workers and a fresh Temporal client."""
    from app.core.database import engine
    from app.modules.engineering import delivery
    from app.modules.library import worker as library_worker
    from app.modules.media import renditions
    from app.modules.transcription import worker as recognition

    with ExitStack() as services:
        services.callback(engine.dispose)
        services.callback(delivery.start())
        services.callback(renditions.start())
        services.callback(library_worker.start())
        services.callback(recognition.start())
        launch(services, executor)
        launch(services, executor)
        # On Windows a Chrome socket reset can leave the proactor server in
        # wait_closed() indefinitely. This local server uses plain TCP sockets.
        factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        with asyncio.Runner(loop_factory=factory) as runner:
            run_ids = runner.run(
                run_browser(
                    project, token, logbook, requests, password, seconds,
                    phase=phase, exercise=exercise,
                )
            )
    if run_ids:
        asyncio.run(verify_histories(run_ids))


def main():
    from pytest import MonkeyPatch

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--detached-seconds", type=int, default=0)
    parser.add_argument(
        "--postgres-history", action="store_true",
        help="Use Temporal Server and a separate PostgreSQL history volume.",
    )
    parser.add_argument(
        "--restart-after-close", action="store_true",
        help="Replace workers and restart the three local services after the fourth receipt.",
    )
    args = parser.parse_args()
    if not __debug__:
        parser.error("This drill requires Python assertions")
    seconds = args.detached_seconds
    if args.restart_after_close:
        seconds = max(seconds, 30)
    if not 0 <= seconds <= 7 * 86400:
        parser.error("--detached-seconds must be between zero and seven days")
    password = uuid.uuid4().hex
    assert (FRONTEND / "dist/index.html").is_file(), "Build the frontend first"
    with ExitStack() as stack:
        root = stack.enter_context(TemporaryDirectory(prefix="inspiration-local-chat-"))
        stack.enter_context(chdir(root))
        os.environ.update(
            PRODUCTION_HARNESS_ENABLED="true", INSPIRATION_TEST_E2B_DOCKER="1",
            ACCESS_TOKEN_EXPIRE_MINUTES="720",
            E2B_ENABLED="false", E2B_API_KEY="", NO_PROXY="127.0.0.1,localhost",
        )
        _, crash = infrastructure(stack)
        restart = temporal_server(stack, postgres=args.postgres_history)
        endpoint, logbook = stack.enter_context(upstream(seconds))
        os.environ.update(
            TRANSCRIBER_URL=endpoint, TRANSCRIBER_TOKEN="", LIBRARY_WORKER_ENABLED="true",
            TRANSCRIPTION_WORKER_ENABLED="true", HARNESS_TRANSCRIPTION_COST_MODE="self_hosted",
            LIBRARY_INDEXER_URL="", LIBRARY_PROCESSING_ENABLED="false",
        )
        project, token = seed(endpoint, password)
        from tests.e2b_simulator import server

        requests, _ = stack.enter_context(server(MonkeyPatch()))
        scenario = project, token, logbook, requests, password, seconds
        if args.restart_after_close:
            serve(*scenario, phase="start")
            log("Stopped API, workers and browser. Restarting the isolated services.")
            crash(require_queued=False)
            restart()
            serve(*scenario, phase="return")
        else:
            serve(*scenario)


if __name__ == "__main__":
    main()
