"""Adapt the previous synthetic workload to the official defineTool DSL."""
import json
import runpy
from pathlib import Path

source = runpy.run_path(str(Path(__file__).resolve().parents[2] / "workload.py"))


def doc(code):
    lines = code.split("*/", 1)[0].splitlines()[1:]
    return " ".join(line.lstrip(" *") for line in lines)


def obj(properties):
    return {"type": "object", "properties": properties, "additionalProperties": False}


def required(spec):
    return {**spec, "required": True}


def array(items):
    return {"type": "array", "items": items}


string = {"type": "string"}
number = {"type": "number"}
coords = {key: required(number) for key in ("x", "y", "width", "height")}


def record(index):
    resources = source["_RESOURCES"]
    view, resource = divmod(index, len(resources))
    _, key, _, field, _ = resources[resource]
    _, _, option, kind, _ = source["_VIEWS"][view]
    name, code = source["_rich_tool"](index)
    item = obj({k: required(string) for k in ("id", field, "summary", "updatedAt")})
    return [
        name,
        doc(code),
        {key: required(string), option: {"type": kind}, "limit": number, "cursor": string},
        obj({"items": required(array(item)), "nextCursor": string}),
    ]


extra = [
    source["EXTRA"],
    doc(source["_RICH_EXTRA"]),
    {
        "image": required(string),
        "question": string,
        "language": string,
        "region": obj(coords),
        "includeText": {"type": "boolean"},
    },
    obj({
        "description": required(string),
        "blocks": array(obj({"text": required(string), **coords})),
        "warnings": required(array(string)),
    }),
]
print(json.dumps({"base": [record(i) for i in range(200)], "extra": extra}))
