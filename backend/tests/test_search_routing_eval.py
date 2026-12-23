import json
from dataclasses import replace

import pytest

from app.adapters.assist import cloud_llm
from app.modules.harness import kernel, search_contract
from scripts import evaluate_search_routing as evaluation


def test_dry_run_does_not_send_any_data(monkeypatch, capsys):
    monkeypatch.setattr(cloud_llm, "_chat", lambda *a, **k: pytest.fail("should stay offline"))
    assert not evaluation.main([])
    assert "no calls made" in capsys.readouterr().out
    monkeypatch.delenv("SEARCH_EVAL_API_KEY", raising=False)
    with pytest.raises(SystemExit):
        evaluation.main(["--execute"])


def test_synthetic_model_packets_use_the_real_parser_and_never_reveal_grading_keys(monkeypatch):
    cases = evaluation.CASES
    assert len({c.key for c in cases}) == len(cases)
    for case in cases:
        other = replace(case, targets={"web": 8}, generation="audio")
        assert evaluation.packet(case) == evaluation.packet(other)
    decisions = iter(
        [
            {"kind": "finish", "intent": "answer", "message": "Bad", "search": {}},
            {"kind": "tool", "tool": "web.search", "search": {"video": 1}},
            {"kind": "tool", "tool": "web.video_search", "search": {"video": 1}},
            {"kind": "finish", "intent": "answer", "message": "Bad", "search": {"video": 1}},
            {"kind": "tool", "tool": "media.plan", "intent": "video", "search": {"video": 1}},
        ]
    )

    def mock_chat(system, content, *args, **kwargs):
        assert search_contract.INSTRUCTIONS in system
        packet = json.loads(content[0]["text"])
        assert packet["task"]["goal"] == cases[0].request
        assert packet["public_search"]["decide"]
        return json.dumps(next(decisions)), None

    monkeypatch.setattr(cloud_llm, "_chat", mock_chat)
    result = evaluation.run(
        {"base_url": "mock", "model": "test", "api_key": "not-a-real-key"}, cases[:1], 5
    )
    assert [row["outcome"] for row in result["rows"]] == [
        "wrong_targets",
        "wrong_tool",
        "pass",
        "premature_stop",
        "wrong_generation",
    ]
    assert result["passed"] == 1 and result["total"] == 5
    assert "not-a-real-key" not in str(result)
    assert "Bad" not in str(result)


def test_eval_distinguishes_creation_from_retrieval():
    combined = next(c for c in evaluation.CASES if c.key == "video_after_lookup")
    action = kernel.ACTION.validate_python(
        {
            "kind": "tool",
            "tool": "capabilities.discover",
            "arguments": {"names": ["web.image_search"]},
            "goals": [
                {"outcome": "查图", "proof": "source"},
                {"outcome": "生成", "proof": "video"},
            ],
            "search": {"image": 1},
        }
    )
    assert evaluation.grade(combined, action) == "pass"
    assert evaluation.grade(combined, action.model_copy(update={"goals": []})) == "wrong_generation"
