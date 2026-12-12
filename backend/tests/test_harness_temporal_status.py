"""Read-only queue diagnosis must also work with a missing action worker."""

import json
import uuid
from types import SimpleNamespace

import pytest
from temporalio.api.enums.v1 import PendingActivityState, PendingWorkflowTaskState
from temporalio.api.workflowservice.v1 import DescribeWorkflowExecutionResponse

from app.core.config import settings
from app.modules.harness import temporal_status
from app.modules.harness.replay import ReplayError
from app.modules.harness.temporal_worker import workflow_id


@pytest.mark.asyncio
async def test_pending_activities_report_timing_without_payloads(monkeypatch):
    run = uuid.uuid4()
    response = DescribeWorkflowExecutionResponse()
    pending = response.pending_workflow_task
    pending.state = PendingWorkflowTaskState.PENDING_WORKFLOW_TASK_STATE_SCHEDULED
    pending.scheduled_time.FromSeconds(80)
    first = response.pending_activities.add()
    first.activity_type.name = "production.dispatch.v1"
    first.attempt = 1
    first.state = PendingActivityState.PENDING_ACTIVITY_STATE_STARTED
    first.scheduled_time.FromSeconds(70)
    first.last_started_time.FromSeconds(85)
    first.last_heartbeat_time.FromSeconds(94)
    first.heartbeat_details.payloads.add().data = b"private-data"
    first.last_failure.message = "sensitive-provider-response"
    second = response.pending_activities.add()
    second.activity_type.name = "production.inspect.v1"
    second.attempt = 2
    second.state = PendingActivityState.PENDING_ACTIVITY_STATE_SCHEDULED
    second.scheduled_time.FromSeconds(90)
    second.last_started_time.FromSeconds(45)
    row = SimpleNamespace(
        id=workflow_id(run),
        run_id="current-segment",
        history_length=41,
        task_queue=settings.temporal_task_queue,
        workflow_type="InspirationProductionV1",
        namespace=settings.temporal_namespace,
        status=SimpleNamespace(name="RUNNING"),
        raw_description=response,
    )
    calls = []

    class Handle:
        async def describe(self, *, rpc_timeout):
            calls.append(rpc_timeout.total_seconds())
            return row

    class Client:
        def get_workflow_handle(self, name):
            assert name == workflow_id(run)
            return Handle()

    monkeypatch.setattr(temporal_status, "time", SimpleNamespace(time=lambda: 100))
    data = await temporal_status.inspect_pending(run, client=Client())
    assert calls == [settings.temporal_rpc_timeout_seconds]
    assert data["status"] == "running" and data["history_events"] == 41
    assert data["workflow_task"]["scheduled_ago_ms"] == 20_000
    assert data["workflow_task"]["state"] == "scheduled"
    active, queued = data["activities"]
    assert active["started_ago_ms"] == 15_000 and active["last_heartbeat_ago_ms"] == 6000
    assert active["schedule_to_start_ms"] == 15_000
    assert queued["activity"] == "inspect" and queued["attempt"] == 2
    assert queued["started_ago_ms"] is None and queued["schedule_to_start_ms"] is None
    encoded = json.dumps(data)
    assert "sensitive-provider" not in encoded and "private-data" not in encoded
    row.task_queue += "-wrong"
    with pytest.raises(ReplayError, match="identity"):
        await temporal_status.inspect_pending(run, client=Client())


@pytest.mark.asyncio
async def test_missing_workflow_or_cluster_does_not_expose_connection_details():
    class Broken:
        def get_workflow_handle(self, name):
            raise OSError("private endpoint")

    data = await temporal_status.inspect_pending(uuid.uuid4(), client=Broken())
    assert data == {"status": "unavailable", "error": "OSError"}
