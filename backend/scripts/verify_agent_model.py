"""Exercise the creative chat loop using a local CPU-only GGUF and isolated services."""
import argparse
import os
import sys
from contextlib import ExitStack, chdir
from pathlib import Path
from tempfile import TemporaryDirectory

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from scripts.verify_workflow_recovery import infrastructure, log  # noqa: E402

CASES = {
    "lookup": "project_lookup",
    "reading": "middle_chapter_and_unpinned_followup",
    "edit": "selected_shot_review",
    "storyboard": "storyboard_batch_from",
    "memory": "memory_proposal",
    "authoring": "authoring_respects",
    "price": "read_only_quote",
    "video": "video_batch",
    "journey": "connected_project_journey",
    "chain": "single_goal_creation",
}


def local_file(path):
    resolved = Path(path).expanduser().resolve()
    if not resolved.is_file():
        raise argparse.ArgumentTypeError(f"Missing local file {resolved}")
    return str(resolved)


def configure_writer(args):
    # A developer's .env and test flags must not pick a real datasource or
    # route calls through an HTTP proxy. The local server has its own token.
    for key in list(os.environ):
        if key.upper() in {
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "PYTEST_ADDOPTS",
            "CREDENTIALS_FERNET_KEY",
            "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
        }:
            os.environ.pop(key, None)
    os.environ.update(
        HARNESS_LLAMA_SERVER=args.llama_server, HARNESS_GGUF=args.gguf,
        ACCESS_TOKEN_EXPIRE_MINUTES="720", PRODUCTION_HARNESS_ENABLED="true",
        PRODUCTION_ORCHESTRATOR="local", TEMPORAL_API_KEY="",
        LLM_BASE_URL="http://127.0.0.1:1/v1", OPENAI_BASE_URL="http://127.0.0.1:1/v1",
        LLM_API_KEY="", E2B_ENABLED="false", E2B_API_KEY="", NO_PROXY="127.0.0.1,localhost",
    )


class Results:
    """A deselected or skipped exercise is not evidence of a completed workflow."""

    def __init__(self):
        self.completed = []

    def pytest_runtest_logreport(self, report):
        if report.when == "call" and report.passed:
            self.completed.append(report.nodeid)


def main():
    import pytest

    parser = argparse.ArgumentParser(description=__doc__)
    for flag, key in (
        ("llama-server", "HARNESS_LLAMA_SERVER"),
        ("gguf", "HARNESS_GGUF"),
        ("temporal-cli", "TEMPORAL_TEST_CLI"),
    ):
        value = os.getenv(key)
        parser.add_argument("--" + flag, type=local_file, default=value, required=not value)
    parser.add_argument("--case", choices=["all", *CASES], default="all")
    for stage in ("approval", "accepted"):
        parser.add_argument(
            f"--{stage}-seconds", type=int, default=0,
            help="Offline wait in seconds. With --case all, only the connected journey waits.",
        )
    args = parser.parse_args()
    if not __debug__:
        parser.error("This drill requires Python assertions")
    if not args.gguf.lower().endswith(".gguf"):
        parser.error("--gguf must be a local GGUF model")
    if args.case not in {"video", "journey", "chain", "all"} and (
        args.approval_seconds or args.accepted_seconds
    ):
        parser.error("Offline waits require --case video, journey, chain or all")
    if any(not 0 <= seconds <= 7 * 86400 for seconds in (
        args.approval_seconds, args.accepted_seconds,
    )):
        parser.error("Each offline wait must be between zero and seven days")
    with ExitStack() as stack:
        root = stack.enter_context(TemporaryDirectory(prefix="inspiration-agent-model-"))
        stack.enter_context(chdir(root))
        configure_writer(args)
        os.environ.update(
            TEMPORAL_TEST_CLI=args.temporal_cli,
            HARNESS_WAIT_CASE="journey" if args.case == "all" else args.case,
            HARNESS_APPROVAL_SECONDS=str(args.approval_seconds),
            HARNESS_ACCEPTED_SECONDS=str(args.accepted_seconds),
        )
        infrastructure(stack)
        os.environ["TEST_DATABASE_URL"] = os.environ["DATABASE_URL"]
        log("Local chat", args.case, Path(args.gguf).name)
        results = Results()
        selection = [] if args.case == "all" else ["-k", CASES[args.case]]
        status = pytest.main([
            "-s", "--tb=short", "-p", "no:cacheprovider",
            "--basetemp", str(Path(root) / "sessions"),
            *selection, str(BACKEND / "tests/test_harness_local_model.py"),
        ], plugins=[results])
        if status:
            return int(status)
        if len(results.completed) != (len(CASES) if args.case == "all" else 1):
            log("Incomplete model drill", results.completed)
            return 1
        log("PASS local inference exercises", len(results.completed))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
