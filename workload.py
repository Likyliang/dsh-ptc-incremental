"""Synthetic replay of deepseek-ai/deepseek-harness discussions 16652 and 15489.

The two presets vary only in the availability of one tool. The backend model
stays fixed to isolate the cost of tool updates. History uses scripted answers
so mistakes in one response cannot perturb the next prompt. No tools execute.

append: one full tools:sdk section per change, as in Harness admission.ts.
prune: keep the leading system message and only the newest subsequent update,
       modeling the request projection described in discussion 16652.
delta: 16 stable name buckets inspired by discussion 15489, with an explicit
       withdrawal on B -> A. This models the single-change workload only.

The default places historical updates in tagged user text for chat templates
that reject intermediate system messages. mode="system" emits those updates as
separate system messages. These are synthetic projections of the strategies,
not traffic captured from a live Harness session or a plugin installation.

rich=True uses a larger synthetic developer workspace SDK. Its first 200
tools target the character scale of the 217,814-character A snapshot in
discussion 16652. Actual token counts depend on the serving tokenizer.
"""

STRATEGIES = ("append", "prune", "delta")
PRESETS = ("A", "A", "B", "B", "A", "A")
BUCKETS = 16
EXTRA = "describe_image"
_INSTRUCTIONS = (
    "You are checking a TypeScript tool registry. A registry update replaces "
    "the entire named section. All other sections stay active. Only currently "
    "declared functions are available. Never call a tool. For each question "
    "reply with exactly YES or NO, with no explanation."
)


def expected_answer(turn: int) -> str:
    """Return the fixed availability answer for a zero-based turn."""
    if type(turn) is not int or not 0 <= turn < len(PRESETS):
        raise ValueError("turn must be an integer in 0..5")
    return "YES" if PRESETS[turn] == "B" else "NO"


def _bucket(name: str) -> int:
    # FNV-1a over ASCII names, matching the stable split in discussion 15489.
    value = 0x811C9DC5
    for char in name:
        value = ((value ^ ord(char)) * 0x01000193) & 0xFFFFFFFF
    return value % BUCKETS


def _declaration(name: str) -> str:
    if name == EXTRA:
        return (
            "/** Describe a selected image using the requested language. */\n"
            "declare function describe_image(args: { image: string; language?: "
            "string }): Promise<{ description: string }>;"
        )
    return (
        "/** Look up a workspace record and optionally include its history. */\n"
        f"declare function {name}(args: {{ key: string; history?: boolean }}): "
        "Promise<{ value: string }>;"
    )


_RESOURCES = (
    # object, lookup key, typical key, returned field, scope of the result
    ("pull request", "number", "418", "baseBranch", "the branch that receives the proposed changes"),
    ("build", "buildId", "build-403", "artifactPath", "the location of the compiled archive"),
    ("test suite", "suite", "unit", "testCommand", "the test runner and its selected arguments"),
    ("package", "packageName", "core", "version", "the semantic version published to the registry"),
    ("release", "tag", "v3.2.1", "commit", "the commit selected for this release"),
    ("deployment", "deploymentId", "deploy-8", "region", "the region selected by the deployment plan"),
    ("pipeline", "workflow", "nightly", "trigger", "the event that starts a workflow run"),
    ("incident", "ticket", "INC-19", "severity", "the impact assigned by the on-call engineer"),
    ("milestone", "label", "preview", "dueDate", "the expected delivery date in UTC"),
    ("branch", "ref", "main", "head", "the commit currently at the tip of the branch"),
    ("repository", "slug", "sdk", "defaultBranch", "the branch shown when opening the repository"),
    ("workspace", "workspaceId", "lab", "rootPath", "the path relative to the project mount"),
    ("task", "taskId", "TASK-24", "owner", "the developer responsible for completion"),
    ("review", "reviewId", "review-9", "decision", "the decision submitted by the reviewer"),
    ("document", "path", "spec.md", "title", "the first heading in the selected revision"),
    ("dependency", "module", "parser", "constraint", "the accepted range of dependency versions"),
    ("alert", "rule", "latency", "threshold", "the value that activates the alert"),
    ("service", "serviceName", "api", "endpoint", "the relative path of the service health check"),
    ("experiment", "experimentId", "exp-6", "metric", "the main measurement used to compare variants"),
    ("benchmark", "caseName", "prefill", "unit", "the measurement unit used by this benchmark"),
)

_VIEWS = (
    # action, purpose, optional selector, type, selector meaning
    ("history", "List committed revisions", "since", "string", "an inclusive start time in UTC"),
    ("diff", "Compare changes with a saved revision", "base", "string", "the revision to compare against"),
    ("notes", "Read reviewer comments", "unresolved", "boolean", "whether to include only open discussions"),
    ("checks", "Inspect validation results", "failedOnly", "boolean", "whether to return only failed checks"),
    ("owners", "Find the responsible maintainers", "team", "string", "a team name to narrow the result"),
    ("events", "Trace recent activity", "eventType", "string", "an event category to include"),
    ("links", "Resolve related records", "maxDepth", "number", "the maximum number of links to follow"),
    ("search", "Search indexed attributes", "query", "string", "a case insensitive phrase to look for"),
    ("snapshots", "Read archived versions", "before", "string", "an exclusive cut off time in UTC"),
    ("metrics", "Summarize recorded measurements", "interval", "number", "the sampling interval in seconds"),
)


def _rich_tool(i: int) -> tuple[str, str]:
    view, resource = divmod(i, len(_RESOURCES))
    shard, view = divmod(view, len(_VIEWS))
    obj, key, example, field, meaning = _RESOURCES[resource]
    action, purpose, option, kind, description = _VIEWS[view]
    name = obj.replace(" ", "_") + "_" + action
    if shard:
        name += f"_archive_{shard}"
    code = f"""/**
 * {purpose} for a {obj} in the current project.
 * The {field} field identifies {meaning}. Records are ordered by the
 * time of their last change, with the record identifier breaking ties.
 * Snapshots are read only.
 * Follow the returned cursor to continue reading from that snapshot.
 * Keep all filters unchanged between pages. Start a new query if the
 * cursor has expired or the project has changed since the first page.
 *
 * @param args.{key} Identifier of the {obj}, for example "{example}".
 * @param args.{option} Select {description}.
 * @param args.limit Maximum number of records per page, from 1 to 100.
 * @param args.cursor Continuation token returned by the previous call.
 * @returns Matching records and a cursor when more records are available.
 */
declare function {name}(args: {{
  {key}: string; {option}?: {kind}; limit?: number; cursor?: string;
}}): Promise<{{
  items: Array<{{ id: string; {field}: string; summary: string; updatedAt: string }}>;
  nextCursor?: string;
}}>;"""
    return name, code


_RICH_EXTRA = """/**
 * Describe an image attached to the current conversation. Use this tool to
 * understand a screenshot, read a chart or extract text from a diagram. The
 * attachment must already exist in the conversation. Provide its identifier,
 * never the image bytes. The service reads the selected image without editing
 * the original file or adding anything to the project.
 *
 * Use a focused question when the user needs a particular label, value or
 * visual relationship. Without a question the response gives an overview of
 * the whole image. A region can narrow the analysis to a single panel. Region
 * coordinates use pixels of the original image with the origin at the upper
 * left corner. Width and height must be positive and the entire rectangle must
 * lie inside the image. Omit the region to use the full attachment.
 *
 * When reading diagrams, request the visible text and describe how nearby
 * labels relate to each other. Report uncertainty if the resolution is too
 * low to distinguish characters. Do not infer values that are hidden behind
 * other windows. A cropped region may exclude legends and axis labels. Ask
 * about the full image first when context is essential to interpreting a crop.
 *
 * For tables, preserve the row and column headings when reading a value.
 * For charts, describe the units and direction of each axis. Identify any
 * legend entries used to support the response.
 *
 * The returned description is intended for a reader who cannot see the image.
 * The optional text blocks are in reading order. Their coordinates refer to the
 * original image even if the request selected a region. Missing text blocks
 * mean no readable text was identified. If the attachment cannot be decoded,
 * request a replacement from the user before retrying the same identifier.
 *
 * @param args.image Attachment identifier from the active conversation.
 * @param args.question Optional question about the image contents.
 * @param args.language Preferred language for the description.
 * @param args.region Optional rectangular region in original image pixels.
 * @param args.includeText Request an ordered list of text blocks.
 * @returns A description with optional visible text and any quality warnings.
 */
declare function describe_image(args: {
  image: string;
  question?: string;
  language?: string;
  region?: { x: number; y: number; width: number; height: number };
  includeText?: boolean;
}): Promise<{
  description: string;
  blocks?: Array<{ text: string; x: number; y: number; width: number; height: number }>;
  warnings: string[];
}>;"""


def _section(name: str, tools: dict[str, str]) -> str:
    content = "\n".join(tools[tool] for tool in sorted(tools))
    return f'<section name="{name}">\n{content}\n</section>'


def _update(name: str, tools: dict[str, str], withdraw: bool = False) -> str:
    notice = f"The following replaces the earlier instructions from {name}."
    if withdraw:
        notice += f" Tool {EXTRA} is no longer available."
    return f"<registry-update>\n{notice}\n{_section(name, tools)}\n</registry-update>"


def _registry(strategy: str, count: int, rich: bool) -> tuple[str, dict[int, str]]:
    if rich:
        tools = dict(_rich_tool(i) for i in range(count))
        extra = _RICH_EXTRA
    else:
        names = (f"lookup_record_{i:04d}" for i in range(count))
        tools = {name: _declaration(name) for name in names}
        extra = _declaration(EXTRA)
    if strategy != "delta":
        return _section("tools:sdk", tools), {
            2: _update("tools:sdk", {**tools, EXTRA: extra}),
            4: _update("tools:sdk", tools),
        }

    buckets = [{} for _ in range(BUCKETS)]
    for tool, text in tools.items():
        buckets[_bucket(tool)][tool] = text
    initial = "\n".join(_section(f"tools:sdk:b{i:02d}", group) for i, group in enumerate(buckets) if group)
    changed = _bucket(EXTRA)
    name = f"tools:sdk:b{changed:02d}"
    group = buckets[changed]
    return initial, {
        2: _update(name, {**group, EXTRA: extra}),
        4: _update(name, group, withdraw=True),
    }


def build_messages(
    strategy: str,
    turn: int,
    n_tools: int,
    nonce: str,
    *,
    mode: str = "user",
    rich: bool = False,
) -> list[dict[str, str]]:
    """Build one OpenAI chat request. Use a fixed nonce with per-sequence cache salts, or vary the nonce for isolation."""
    expected_answer(turn)  # validates the turn index before slicing history
    if strategy not in STRATEGIES:
        raise ValueError(f"strategy must be one of {STRATEGIES}")
    if type(n_tools) is not int or n_tools < 1:
        raise ValueError("n_tools must be a positive integer")
    if mode not in ("user", "system"):
        raise ValueError("mode must be 'user' or 'system'")
    if not isinstance(nonce, str) or not nonce or not nonce.isascii() or not nonce.isprintable():
        raise ValueError("nonce must be a nonempty printable ASCII string")

    initial, updates = _registry(strategy, n_tools, rich)
    messages = [{"role": "system", "content": f"{nonce}\n{_INSTRUCTIONS}\n{initial}"}]
    active = [i for i in updates if i <= turn]
    if strategy == "prune":
        active = active[-1:]
    for i in range(turn + 1):
        query = f"Turn {i + 1}. Is the function {EXTRA} currently available?"
        if i in active:
            if mode == "system":
                messages.append({"role": "system", "content": updates[i]})
            else:
                query = updates[i] + "\n" + query
        messages.append({"role": "user", "content": query})
        if i < turn:
            messages.append({"role": "assistant", "content": expected_answer(i)})
    return messages
