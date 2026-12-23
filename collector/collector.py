
#!/usr/bin/env python3
# Autoflame Final3 Collector for GL-X3000 / OpenWrt
# Version: 1.0.0
#
# Safe initial mode:
# - Sends heartbeat to Render even when DTI is disconnected.
# - Modbus reading is disabled until FC/address/scale are verified.
# - Never maps unknown raw registers to engineering telemetry.
# - Supports JSONL offline queue for future validated telemetry points.

import os
import sys
import json
import time
import signal
import socket
import logging
import urllib.request
import urllib.error
from pathlib import Path
from datetime import datetime, timezone

VERSION = "final3-python-1.0.0"

def env_bool(name, default=False):
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")

def env_int(name, default, minimum=None, maximum=None):
    try:
        value = int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        value = default
    if minimum is not None:
        value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value

BOILER_ID = os.getenv("BOILER_ID", "").strip()
INGEST_API_KEY = os.getenv("INGEST_API_KEY", "").strip()
HEARTBEAT_URL = os.getenv(
    "HEARTBEAT_URL", ""
).strip()

DTI_HOST = os.getenv("DTI_HOST", "192.168.10.21").strip()
DTI_PORT = env_int("DTI_PORT", 502, 1, 65535)
DTI_TIMEOUT = env_int("DTI_TIMEOUT_SEC", 3, 1, 30)

POLL_INTERVAL = env_int("POLL_INTERVAL_SEC", 10, 5, 3600)
HEARTBEAT_INTERVAL = env_int("HEARTBEAT_INTERVAL_SEC", 30, 10, 3600)
HTTP_TIMEOUT = env_int("HTTP_TIMEOUT_SEC", 10, 3, 120)

# Must remain false until DTI documentation is verified.
MODBUS_ENABLED = env_bool("MODBUS_ENABLED", False)

# Optional externally measured cellular signal, if supplied by a
# separately verified router integration.
RSSI_DBM = os.getenv("RSSI_DBM", "").strip()

BASE_DIR = Path(os.getenv("COLLECTOR_DIR", "/opt/autoflame"))
QUEUE_DIR = BASE_DIR / "queue"
LOG_DIR = BASE_DIR / "logs"
QUEUE_FILE = QUEUE_DIR / "telemetry.jsonl"

RUNNING = True
LAST_HEARTBEAT = 0.0
LAST_DTI_STATUS = False

def utc_now():
    return datetime.now(timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")

def setup():
    if not BOILER_ID:
        raise RuntimeError("BOILER_ID is required")
    if not INGEST_API_KEY:
        raise RuntimeError("INGEST_API_KEY is required")
    if not HEARTBEAT_URL.startswith("https://"):
        raise RuntimeError(
            "HEARTBEAT_URL must be an HTTPS URL"
        )

    QUEUE_DIR.mkdir(parents=True, exist_ok=True)
    LOG_DIR.mkdir(parents=True, exist_ok=True)

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=[
            logging.FileHandler(
                LOG_DIR / "collector.log"
            ),
            logging.StreamHandler(sys.stdout),
        ],
    )

def post_json(url, payload):
    body = json.dumps(payload).encode("utf-8")

    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + INGEST_API_KEY,
            "User-Agent": "Final3-Collector/" + VERSION,
        },
        method="POST",
    )

    # Default TLS certificate validation remains enabled.
    with urllib.request.urlopen(
        request, timeout=HTTP_TIMEOUT
    ) as response:
        raw = response.read().decode("utf-8")
        if response.status < 200 or response.status >= 300:
            raise RuntimeError(
                "HTTP status {}".format(response.status)
            )
        return json.loads(raw) if raw else {}

def check_dti_tcp():
    """Connectivity check only. This does not read Modbus registers."""
    try:
        with socket.create_connection(
            (DTI_HOST, DTI_PORT),
            timeout=DTI_TIMEOUT
        ):
            return True, None
    except OSError as exc:
        return False, str(exc)

def build_heartbeat(dti_connected):
    payload = {
        "boilerId": BOILER_ID,
        "dtiConnected": bool(dti_connected),
        "analyserConnected": bool(dti_connected),
        "collectorVersion": VERSION,
    }

    if RSSI_DBM:
        try:
            rssi = float(RSSI_DBM)
            if -140 <= rssi <= 0:
                payload["rssiDbm"] = rssi
        except ValueError:
            logging.warning("Ignoring invalid RSSI_DBM")

    return payload

def send_heartbeat(dti_connected):
    global LAST_HEARTBEAT

    payload = build_heartbeat(dti_connected)
    result = post_json(HEARTBEAT_URL, payload)
    LAST_HEARTBEAT = time.monotonic()

    logging.info(
        "Heartbeat sent: DTI=%s server=%s",
        dti_connected,
        result.get("ok", False),
    )

def append_telemetry_queue(point):
    """Only validated API-compatible telemetry may be queued."""
    QUEUE_DIR.mkdir(parents=True, exist_ok=True)
    with QUEUE_FILE.open("a", encoding="utf-8") as file:
        file.write(json.dumps(point, separators=(",", ":")) + "\n")
        file.flush()
        os.fsync(file.fileno())

def read_queue():
    if not QUEUE_FILE.exists():
        return []

    records = []
    with QUEUE_FILE.open("r", encoding="utf-8") as file:
        for line in file:
            try:
                item = json.loads(line)
                if isinstance(item, dict):
                    records.append(item)
            except json.JSONDecodeError:
                logging.error("Invalid JSONL queue line ignored")

    return records

def rewrite_queue(records):
    temp_file = QUEUE_FILE.with_suffix(".tmp")

    with temp_file.open("w", encoding="utf-8") as file:
        for record in records:
            file.write(
                json.dumps(record, separators=(",", ":")) + "\n"
            )
        file.flush()
        os.fsync(file.fileno())

    os.replace(str(temp_file), str(QUEUE_FILE))

def flush_queue():
    records = read_queue()
    if not records:
        return

    # Existing server supports {points:[...]} up to 500 points.
    batch_size = 100

    while records:
        batch = records[:batch_size]

        result = post_json(
            os.getenv("INGEST_URL", "").strip(),
            {"points": batch},
        )

        if result.get("ok") is not True:
            raise RuntimeError("Server did not confirm queue batch")

        accepted = int(result.get("accepted", 0))
        duplicates = int(result.get("duplicates", 0))
        rejected = int(result.get("rejected", 0))

        # Do not discard a batch if the server rejected any records.
        if rejected > 0 or accepted + duplicates != len(batch):
            raise RuntimeError(
                "Queue batch not fully accepted; "
                "accepted={}, duplicates={}, rejected={}".format(
                    accepted, duplicates, rejected
                )
            )

        records = records[len(batch):]
        rewrite_queue(records)

        logging.info(
            "Queue batch synchronized: %d records",
            len(batch),
        )

def run_cycle():
    global LAST_DTI_STATUS

    # TCP connection status only; no register decoding yet.
    dti_connected, error = check_dti_tcp()

    if dti_connected != LAST_DTI_STATUS:
        logging.info(
            "DTI connection state changed: %s",
            "CONNECTED" if dti_connected else "DISCONNECTED",
        )
        LAST_DTI_STATUS = dti_connected

    if error:
        logging.warning("DTI TCP check failed: %s", error)

    # Send heartbeat regardless of DTI connection state.
    try:
        send_heartbeat(dti_connected)
    except Exception as exc:
        logging.warning("Heartbeat delivery failed: %s", exc)

    # Retry previously queued, validated telemetry.
    # No telemetry is generated while register mapping is unknown.
    ingest_url = os.getenv("INGEST_URL", "").strip()
    if QUEUE_FILE.exists() and ingest_url.startswith("https://"):
        try:
            flush_queue()
        except Exception as exc:
            logging.warning("Queue sync failed: %s", exc)

    if MODBUS_ENABLED:
        logging.error(
            "MODBUS_ENABLED=true but no verified register decoder "
            "is installed. Refusing to interpret raw registers."
        )

def stop_handler(signum, frame):
    global RUNNING
    RUNNING = False
    logging.info("Shutdown requested")

def main():
    setup()

    signal.signal(signal.SIGTERM, stop_handler)
    signal.signal(signal.SIGINT, stop_handler)

    logging.info(
        "Final3 Collector started: boiler=%s version=%s",
        BOILER_ID,
        VERSION,
    )
    logging.info(
        "DTI=%s:%s Modbus decoding enabled=%s",
        DTI_HOST,
        DTI_PORT,
        MODBUS_ENABLED,
    )

    while RUNNING:
        started = time.monotonic()

        try:
            run_cycle()
        except Exception:
            logging.exception("Unexpected collector cycle error")

        elapsed = time.monotonic() - started
        sleep_for = max(1, POLL_INTERVAL - elapsed)

        for _ in range(int(sleep_for)):
            if not RUNNING:
                break
            time.sleep(1)

    logging.info("Final3 Collector stopped")

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("Collector startup failed: {}".format(exc), file=sys.stderr)
        sys.exit(1)
