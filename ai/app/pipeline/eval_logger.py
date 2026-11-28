import json
import os
import threading
from datetime import datetime
from typing import Any, Dict

# Lock to ensure thread-safe file appends
_log_lock = threading.Lock()

# Target root log file: d:\Projects-D\NI\evaluation_results.log
EVAL_LOG_PATH = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "../../../evaluation_results.log")
)

def log_eval_metric(event_name: str, data: Dict[str, Any] = None) -> None:
    """
    Logs structured evaluation telemetry to both stdout and evaluation_results.log.
    
    :param event_name: Category or metric identifier (e.g., 'PIPELINE_BATCH_STAGE_LATENCY', 'CLUSTERING_QUALITY')
    :param data: Dictionary containing metrics and telemetry values
    """
    if data is None:
        data = {}

    timestamp = datetime.utcnow().isoformat() + "Z"
    payload = {
        "timestamp": timestamp,
        "event": event_name,
        **data
    }

    log_line = f"[EVAL_TELEMETRY] [{timestamp}] [{event_name}] {json.dumps(payload)}\n"

    # Print to console
    print(f"\033[36m[EVAL_TELEMETRY]\033[0m \033[33m[{event_name}]\033[0m {json.dumps(data, default=str)}")

    # Thread-safe append to consolidated file
    try:
        with _log_lock:
            with open(EVAL_LOG_PATH, "a", encoding="utf-8") as f:
                f.write(log_line)
    except Exception as e:
        print(f"[eval_logger] Failed to write evaluation metric: {e}")

