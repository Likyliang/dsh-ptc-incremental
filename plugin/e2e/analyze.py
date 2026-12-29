"""Audit the live AgentLoop -> pi-ai -> vLLM trace, then summarize by session."""
import csv
import json
import statistics
import sys
from pathlib import Path

GROUPS = (0, 8, 16, 32)
CHANGES = {0: (201, 200), 8: (24, 23), 16: (12, 11), 32: (10, 9)}
FIELDS = ("input", "cached", "uncached", "output_tokens", "client_ttft_ms", "ttft_ms")
COUNTERS = ("hits", "queries", "device", "prompt", "completion", "computed", "count", "success", "preemptions")


def check(value, message):
    if not value:
        raise ValueError(message)


def read_and_verify(path):
    meta = json.loads(Path(str(path) + ".meta.json").read_text())
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    scope = meta["scope"]
    repeats = meta["repeats"]
    pilot = scope == "pilot"
    check(scope in ("pilot", "shared", "split", "gateway"), "unsupported cache scope")
    gateway = scope == "gateway"
    adaptive = meta.get("adaptive", False)
    check(isinstance(adaptive, bool) and (gateway or not adaptive), "adaptive mode requires gateway")
    groups = (0, 16) if gateway else GROUPS
    scenario = meta.get("scenario", "AABBAA")
    check(scenario == "AABBAA" or (gateway and scenario == "AAAAAA"), "unknown scenario")
    tools = meta["tools"]
    changes = CHANGES
    if gateway and "affected" in meta:
        affected = meta["affected"]
        check(0 <= affected <= tools, "invalid changed group size")
        changes = {0: (tools + 1, tools), 16: (affected + 1, affected)}
    else:
        check(tools == 200, "expected the standard fixture")
    if not gateway:
        check(meta["before"]["geometry"] == meta["after"]["geometry"], "cache configuration changed")
        before, after = [meta[x]["metrics"] for x in ("before", "after")]
        for snapshot in [before, after]:
            check(not snapshot["running"] and not snapshot["waiting"], "incomplete boundary")
        for key in COUNTERS:
            total = sum(r["metrics"][key] for r in rows)
            check(total == after[key] - before[key], f"Unattributed {key} delta")
    salts = set()
    index = 0
    for run in range(repeats):
        unchanged = {}
        offset = run % len(groups)
        order = [16] if pilot else groups[offset:] + groups[:offset]
        for position, group in enumerate(order):
            local = {}
            for turn, preset in enumerate(scenario, 1):
                r = rows[index]
                index += 1
                loc = (scope, run, position, group, turn, preset)
                check((r["scope"], r["run"], r["position"], r["groups"], r["turn"], r["preset"]) == loc, loc)
                active = adaptive and group != 0
                check(r.get("adaptive", False) is active, f"adaptive flag mismatch {loc}")
                if adaptive and (turn <= 2 or scenario == "AAAAAA"):
                    wire = (r["prompt_sha256"], r["input"])
                    check(unchanged.setdefault(turn, wire) == wire, f"adaptive prompt mismatch {loc}")
                key = preset if scope == "split" else "A"
                if key not in local:
                    check(r["salt_id"] not in salts and r["cached"] == 0, f"not cold {loc}")
                    local[key] = r["salt_id"]
                    salts.add(r["salt_id"])
                check(local[key] == r["salt_id"], f"salt changed {loc}")
                expected = "YES" if preset == "B" else "NO"
                check(r["answer"] == r["output"].strip() and r["expected"] == expected, loc)
                check(r["correct"] == (r["answer"] == expected and r["finish"] == "stop"), loc)
                check(r["roles"].count("assistant") == turn - 1 and r["roles"][0] == "system", loc)
                switch = scenario == "AABBAA" and turn in (3, 5)
                declarations = changes[group][0 if turn == 3 else 1] if switch else (tools if turn == 1 else 0)
                check(r["wireDeclarations"] == declarations == r["declarationsSent"], f"wire mismatch {loc}")
                name = "tools:sdk" if not group or turn == 1 else f"tools:sdk:inc:g{fnv('describe_image') % group:02d}"
                if active:
                    # Extra marker sections are allowed only if they contain no tool definitions.
                    check(r["declarationSections"] == ({name: declarations} if declarations else {}),
                          f"unexpected declaration source {loc}")
                if switch:
                    check(r["changed"].count(name) == 1 if active else r["changed"] == [name], loc)
                if turn > 1 and not switch:
                    check(not r["changed"] and r["chars"] == 0, loc)
                check(r["input"] == r["cached"] + r["uncached"] and 0 <= r["cached"] < r["input"], loc)
                check(0 < r["ttft_ms"] <= r["total_ms"] and r["client_ttft_ms"] >= r["ttft_ms"], loc)
                if gateway:
                    check("metrics" not in r and r["output_tokens"] > 0, loc)
                else:
                    m = r["metrics"]
                    check(m["queries"] == m["prompt"] == r["input"], loc)
                    check(m["hits"] == m["device"] == r["cached"], loc)
                    check(m["completion"] == r["output_tokens"] and m["computed"] == r["uncached"], loc)
                    check(m["success"] == m["count"] == 1 and m["preemptions"] == 0, loc)
    check(len(rows) == index, "extra rows")
    check(len({r["tools_sha256"] for r in rows}) == 1, "different tool schemas")
    for turn in range(1, 7):
        check(len({r["question_sha256"] for r in rows if r["turn"] == turn}) == 1, "different questions")
    return meta, rows


def fnv(name):
    value = 0x811C9DC5
    for c in name:
        value = ((value ^ ord(c)) * 0x01000193) & 0xFFFFFFFF
    return value


def stats(rows, repeats):
    total = lambda field: sum(r[field] for r in rows)
    timing = [r for r in rows if r["turn"] in (3, 5)] if len(rows) > repeats else rows
    data = {k: total(k) / repeats for k in FIELDS[:4]}
    data["hit_pct"] = 100 * total("cached") / total("input")
    data["total_tokens"] = data["input"] + data["output_tokens"]
    data["correct"] = sum(r["correct"] for r in rows)
    data["observations"] = len(rows)
    data["ttft_observations"] = len(timing)
    for field in FIELDS[4:]:
        values = [r[field] for r in timing]
        data[field] = statistics.median(values)
        data[field + "_range"] = [min(values), max(values)]
    return data


def summarize(path):
    meta, rows = read_and_verify(path)
    repeats = meta["repeats"]
    result = {
        "scope": meta["scope"], "repeats": repeats, "requests": len(rows),
        "units": "Token counts averaged per six-turn session. Hit rate is pooled. Latency is median ms for turns 3+5 or the indicated turn. client_ttft_ms measures follow-up to first Harness text delta. ttft_ms uses host HTTP.",
        "strategies": [],
    }
    if meta["scope"] == "gateway":
        result["units"] = result["units"].replace("host HTTP", "local gateway HTTP including transport to the model")
        result["meter"] = meta["meter"]
        result["harness"] = meta["harness"]
        result["tools"] = meta["tools"]
        result["scenario"] = meta.get("scenario", "AABBAA")
        if meta.get("adaptive"):
            result["adaptive"] = True
    for group in GROUPS:
        subset = [row for row in rows if row["groups"] == group]
        if not subset:
            continue
        info = stats(subset, repeats)
        info["groups"] = group
        if meta.get("adaptive"):
            info["adaptive"] = group != 0
        info["turns"] = []
        for turn in range(1, 7):
            selected = [row for row in subset if row["turn"] == turn]
            info["turns"].append(dict(stats(selected, repeats), turn=turn,
                                      distinct_prompts=len({r["prompt_sha256"] for r in selected})))
        info["session_input"] = [sum(row["input"] for row in subset if row["run"] == i) for i in range(repeats)]
        result["strategies"].append(info)
        print(meta["scope"], group, *(f"{info[k]:,.2f}" for k in (
            "input", "cached", "hit_pct", "uncached", "output_tokens", "client_ttft_ms", "ttft_ms"
        )), f'{info["correct"]}/{len(subset)}')
    path.with_suffix(".summary.json").write_text(json.dumps(result, indent=2) + "\n")
    with path.with_suffix(".csv").open("w", encoding="utf-8-sig", newline="") as output:
        fields = ["scope", "groups", "run", "position", "turn", "preset", "declarationsSent", "chars", *FIELDS,
                  "expected", "answer", "correct", "finish", "salt_id", "prompt_sha256"]
        if meta.get("adaptive"):
            fields.insert(2, "adaptive")
        writer = csv.DictWriter(output, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    return result


if __name__ == "__main__":
    for source in sys.argv[1:]:
        summarize(Path(source))
