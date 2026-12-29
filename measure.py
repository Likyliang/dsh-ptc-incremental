"""Serial, salt-isolated chat replay on a dedicated loopback vLLM instance."""

import argparse
import hashlib
import http.client
import json
import re
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path

from workload import PRESETS, STRATEGIES, build_messages, expected_answer

COUNTERS = {
    "prefix_cache_hits_total": "hits",
    "prefix_cache_queries_total": "queries",
    "request_prefill_kv_computed_tokens_count": "count",
    "request_prefill_kv_computed_tokens_sum": "computed",
    "request_success_total": "success",
    "num_preemptions_total": "preemptions",
    "prompt_tokens_total": "prompt",
    "generation_tokens_total": "completion",
    "num_requests_running": "running",
    "num_requests_waiting": "waiting",
}
TEMPLATE = {"enable_thinking": False, "thinking": False}
MODEL = "dsv41"
NONCE = "Workspace 16652. Review the active registry only."


def to_bytes(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode()


def sha(block):
    return hashlib.sha256(block).hexdigest()


def read_response(path, obj=None, stream=False):
    wire = None if obj is None else to_bytes(obj)
    con = http.client.HTTPConnection("127.0.0.1", 18819, timeout=240)
    try:
        start = time.perf_counter()
        con.request("GET" if obj is None else "POST", path, wire, {"Content-Type": "application/json"})
        resp = con.getresponse()
        if resp.status != 200:
            raise RuntimeError(f"{path} HTTP {resp.status} {resp.read(350)!r}")
        if stream:
            return parse_sse(resp, start)
        data = resp.read().decode()
        return data if path == "/metrics" else json.loads(data)
    finally:
        con.close()


def parse_sse(resp, start):
    usage = first = stop = None
    visible, reasoning, done = [], [], False
    for line in resp:
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            done = True
            break
        obj = json.loads(data)
        if "error" in obj:
            raise RuntimeError(str(obj["error"])[:250])
        usage = obj.get("usage") or usage
        for choice in obj.get("choices") or []:
            delta = choice.get("delta") or {}
            reason = delta.get("reasoning") or delta.get("reasoning_content")
            if reason:
                reasoning.append(reason)
            if delta.get("content"):
                if first is None:
                    first = time.perf_counter()
                visible.append(delta["content"])
            stop = choice.get("finish_reason") or stop
    if not done or not usage or not stop or first is None or reasoning:
        raise RuntimeError(
            f"Invalid stream: done={done} usage={usage}, stop={stop}, visible={len(visible)}, reasoning={len(reasoning)}"
        )
    details = usage.get("prompt_tokens_details") or {}
    return {
        "ttft_ms": round((first - start) * 1000, 3),
        "total_ms": round((time.perf_counter() - start) * 1000, 3),
        "output": "".join(visible),
        "finish": stop,
        "input": usage["prompt_tokens"],
        "cached": details.get("cached_tokens"),
        "output_tokens": usage["completion_tokens"],
    }


def parse_metrics(data):
    d, geometry = {}, {}
    for line in data.splitlines():
        m = re.match(r"^vllm:(\w+)(?:\{(.*)\})?\s+([-+.0-9Ee]+)", line)
        if not m:
            continue
        name, labels, value = m.groups()
        if name == "cache_config_info":
            for k, v in re.findall(r'(\w+)="([^"]*)"', labels or ""):
                if k in (
                    "block_size",
                    "effective_attention_block_size",
                    "prefix_match_unit",
                    "enable_prefix_caching",
                    "swa_bounded_replay",
                    "cache_dtype",
                    "gpu_memory_utilization",
                ):
                    geometry[k] = v
        if name == "prompt_tokens_cached_by_source_total" and 'source="device"' in (labels or ""):
            d["device"] = d.get("device", 0) + int(float(value))
        if name in COUNTERS:
            k = COUNTERS[name]
            d[k] = d.get(k, 0) + int(float(value))
    return d, geometry


def get_metrics():
    return parse_metrics(read_response("/metrics"))


def snapshot():
    d, _ = get_metrics()
    if d.get("running", 0) or d.get("waiting", 0):
        raise RuntimeError("Not an idle dedicated instance")
    return d


def metric_delta(before):
    watch = "count" if "count" in before else "success"
    deadline = time.monotonic() + 10
    while True:
        after, _ = get_metrics()
        if after.get(watch, 0) > before.get(watch, 0):
            break
        if time.monotonic() >= deadline:
            raise ValueError(f"No {watch} increment: {before}, {after}")
        time.sleep(0.08)
    diff = {k: after[k] - v for k, v in before.items() if k in after and k not in ("running", "waiting")}
    if (
        diff.get(watch) != 1
        or diff.get("success", 1) != 1
        or diff.get("preemptions", 0)
        or any(v < 0 for v in diff.values())
    ):
        raise ValueError(f"Mixed or interrupted request {diff}")
    return diff


def validate(row):
    raw = row["metrics"]
    if row["cached"] is None:
        if "hits" not in raw or raw.get("queries") != row["input"]:
            raise ValueError("No attributable cached token count")
        row["cached"] = raw["hits"]
        row["cached_source"] = "metrics"
    else:
        row["cached_source"] = "usage"
    p, h = row["input"], row["cached"]
    if not 0 <= h <= p or p <= 0:
        raise ValueError("Out of range usage")
    row["uncached"] = p - h
    row["checks"] = {
        k: raw[k] == v
        for k, v in [
            ("hits", h),
            ("device", h),
            ("queries", p),
            ("computed", p - h),
            ("count", 1),
            ("success", 1),
            ("prompt", p),
            ("completion", row["output_tokens"]),
        ]
        if k in raw
    }
    return row


def infer(messages, salt):
    request = {
        "model": MODEL,
        "messages": messages,
        "temperature": 0,
        "seed": 16652,
        "max_tokens": 12,
        "chat_template_kwargs": TEMPLATE,
        "cache_salt": salt,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    before = snapshot()
    row = read_response("/v1/chat/completions", request, stream=True)
    row["metrics"] = metric_delta(before)
    row["messages_sha256"] = sha(to_bytes(messages))
    row["time_utc"] = datetime.now(timezone.utc).isoformat()
    return validate(row)


def tokenize(messages):
    data = read_response(
        "/tokenize",
        {
            "model": MODEL,
            "messages": messages,
            "chat_template_kwargs": TEMPLATE,
            "add_generation_prompt": True,
        },
    )
    return data["count"]


def check_environment():
    counts, geo = get_metrics()
    print("geometry", geo, "counters", counts, flush=True)
    if geo.get("enable_prefix_caching", "").lower() == "false":
        raise ValueError("Prefix caching disabled")
    if "count" not in counts and "success" not in counts:
        raise ValueError("No per-request metric")
    return geo


def case_messages(s, t, n, rich, mode):
    return build_messages(s, t, n, NONCE, mode=mode, rich=rich)


def inspect_lengths(n, rich, mode):
    return {s: [tokenize(case_messages(s, t, n, rich, mode)) for t in (0, 2, 3, 5)] for s in STRATEGIES}


def run(a):
    geo = check_environment()
    if a.action == "lengths":
        for n in a.tools:
            print(n, inspect_lengths(n, a.rich, a.mode), flush=True)
        return
    if len(a.tools) != 1:
        raise ValueError("Use one scale per measured output file")
    if not a.out:
        raise ValueError("Specify a new --out path")
    plan = []
    if a.action == "probe":
        plan = [(0, a.tools[0], "probe")]
    else:
        for n in a.tools:
            for r in range(a.rounds):
                order = STRATEGIES[r % 3 :] + STRATEGIES[: r % 3]
                plan.extend((r, n, s) for s in order)
    with a.out.open("x", encoding="utf8") as f:
        for r, n, s in plan:
            salt = secrets.token_hex(24)
            split = a.separate and s != "probe"
            salts = {"A": salt, "B": secrets.token_hex(24) if split else salt}
            for turn in range(3 if s == "probe" else len(PRESETS)):
                t = 0 if s == "probe" else turn
                messages = case_messages("append" if s == "probe" else s, t, n, a.rich, a.mode)
                salt = salts[PRESETS[t]]
                if s == "probe" and turn == 2:
                    salt = secrets.token_hex(24)
                row = infer(messages, salt)
                answer = expected_answer(t)
                row.update(
                    round=r,
                    turn=turn + 1,
                    strategy=s,
                    preset=PRESETS[t],
                    tools=n,
                    rich=a.rich,
                    mode=a.mode,
                    cache_scope="per-preset" if split else "shared",
                    cache_geometry=geo,
                    salt_id=sha(salt.encode())[:12],
                    expected=answer,
                    correct=(row["output"].strip().upper() == answer and row["finish"] == "stop"),
                )
                line = json.dumps(row, ensure_ascii=False)
                print(line, file=f, flush=True)
                print(
                    r,
                    n,
                    s,
                    turn + 1,
                    row["input"],
                    row["cached"],
                    row["uncached"],
                    row["ttft_ms"],
                    repr(row["output"]),
                    row["correct"],
                    [k for k, v in row["checks"].items() if not v],
                    flush=True,
                )
                if (not turn or ((s == "probe" or split) and turn == 2)) and row["cached"] != 0:
                    raise ValueError("Unexpected warm start")
                if s == "probe" and turn == 1 and not row["cached"]:
                    raise ValueError("No hit on identical prompt, check prefix match unit")
    print("COMPLETE", a.out, flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["lengths", "probe", "replay"])
    p.add_argument("--mode", choices=["system", "user"], default="system")
    p.add_argument("--tools", type=int, nargs="+", default=[200])
    p.add_argument("--rich", action="store_true")
    p.add_argument(
        "--separate",
        action="store_true",
        help="Use a distinct salt for B and return to A’s original salt at turn 5",
    )
    p.add_argument("--rounds", type=int, default=3, choices=range(1, 11))
    p.add_argument("--out", type=Path)
    args = p.parse_args()
    if not all(1 <= n <= 512 for n in args.tools):
        p.error("Use 1 to 512 tools")
    run(args)
