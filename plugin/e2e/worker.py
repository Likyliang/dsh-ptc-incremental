"""Host-side SSE meter. Run over a private stdio transport next to the dedicated vLLM."""
import argparse
import base64
import http.client
import json
import sys
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path

# Also allow a flat deployment with measure.py and workload.py beside this file.
if (Path(__file__).resolve().parents[2] / "measure.py").is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from measure import (
    TEMPLATE,
    get_metrics,
    metric_delta,
    parse_sse,
    sha,
    snapshot,
    to_bytes,
    validate,
)


def emit(data):
    print(json.dumps(data, ensure_ascii=True, separators=(",", ":")), flush=True)


def forward(resp):
    for line in resp:
        if line.startswith(b"data:"):
            emit({"sse": line[5:].strip().decode("utf8")})
        yield line


def request(data, gateway_key=None):
    assert data["model"] == "dsv41"
    assert [t["function"]["name"] for t in data["tools"]] == ["run_code"]
    assert data["messages"] and data["stream"]
    assert len(data["cache_salt"]) >= 32
    assert data["chat_template_kwargs"] == TEMPLATE
    assert data["tool_choice"] == "none" and data["temperature"] == 0
    assert data["max_tokens"] == 12 and data["seed"] == 16652
    wire = to_bytes(data)
    con = http.client.HTTPConnection("127.0.0.1", 18819, timeout=240)
    headers = {"Content-Type": "application/json"}
    if gateway_key is None:
        before = snapshot()
    else:
        headers["Authorization"] = "Bearer " + gateway_key
    try:
        start = time.perf_counter()
        con.request("POST", "/v1/chat/completions", wire, headers)
        resp = con.getresponse()
        if resp.status != 200:
            raise RuntimeError(f"vLLM HTTP {resp.status}")
        row = parse_sse(forward(resp), start)
    finally:
        con.close()
    if gateway_key is None:
        row["metrics"] = metric_delta(before)
        validate(row)
        required = {"hits", "device", "queries", "computed", "count", "success", "prompt", "completion"}
        if set(row["checks"]) != required or not all(row["checks"].values()):
            raise ValueError(f"Inconsistent counters: {row}")
    else:
        if not isinstance(row["cached"], int) or not 0 <= row["cached"] < row["input"]:
            raise ValueError("Gateway must report prompt_tokens_details.cached_tokens")
        row["uncached"] = row["input"] - row["cached"]
    row["time_utc"] = datetime.now(timezone.utc).isoformat()
    row["payload_hash"] = sha(wire)
    row["salt_id"] = sha(data["cache_salt"].encode())[:16]
    emit({"row": row})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--gateway-key-file", type=Path)
    key_file = parser.parse_args().gateway_key_file
    key = None
    if key_file is not None:
        if not key_file.is_file() or key_file.stat().st_mode & 0o077:
            raise SystemExit("Expected a private gateway key file")
        key = key_file.read_text().strip()
        if not key or not key.isascii() or any(not 33 <= ord(c) <= 126 for c in key):
            raise SystemExit("Invalid gateway key format")
    for line in sys.stdin.buffer:
        try:
            payload = json.loads(zlib.decompress(base64.b64decode(line)))
            if payload.get("op") == "status":
                if key is not None:
                    raise ValueError("Host metrics unavailable in gateway mode")
                metrics, geometry = get_metrics()
                emit({"status": {"metrics": metrics, "geometry": geometry}})
            else:
                request(payload, key)
        except (AssertionError, KeyError, TypeError, ValueError, OSError, RuntimeError, http.client.HTTPException, zlib.error) as error:
            emit({"error": str(error)[:700] if key is None else f"Gateway request failed ({type(error).__name__})"})
            break
