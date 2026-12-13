"""A per-container mark on private tmpfs. The API tracks the whole target separately."""

import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

TEMPORAL_HEARTBEAT_TTL = timedelta(seconds=45)


@dataclass(frozen=True)
class ContainerHeartbeat:
    # The directory is mounted separately in each worker and is empty after restart.
    path: Path = Path("/run/inspiration-worker/heartbeat")

    def clear(self):
        self.path.unlink(missing_ok=True)

    def publish(self, sweep: datetime):
        pending = self.path.with_suffix(".new")
        pending.write_text(str(sweep.timestamp()), encoding="ascii")
        pending.replace(self.path)

    def healthy(self):
        try:
            seen = float(self.path.read_text(encoding="ascii"))
        except (OSError, ValueError):
            return False
        return 0 <= time.time() - seen < TEMPORAL_HEARTBEAT_TTL.total_seconds()


if __name__ == "__main__":
    raise SystemExit(0 if ContainerHeartbeat().healthy() else 1)
