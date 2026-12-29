# Measuring PTC updates

## Scope

Each session runs a production DeepSeek Harness AgentLoop and pi-ai provider on an in-memory session supplied by the official testkit. Only `run_code` is exposed directly. To isolate prompt cost, each question asks whether a single optional tool is available. Actual model replies carry forward. Tool calls are disabled for the experiment. The tool execution test exercises dispatch independently.

The default fixture registers 200 synthetic tools through Harness and adds `describe_image` on turn 3, then withdraws it on turn 5. Use `--stable` to keep the registry fixed. The alternative `--sdk-stdin` accepts one ungrouped, rendered SDK with a supported preamble, sorted TypeScript declarations and no `describe_image` entry. It registers inert tools by name and restores the supplied text before grouping. Use only declarations you are authorized to transmit to your inference endpoint. Never pipe in chats or credentials.

## Reproduce the paired test

Use a dedicated OpenAI-compatible loopback gateway listening on port 18819 and serving model alias `dsv41`. It must support streaming Chat Completions, vLLM prefix caching, cache salts and explicit `usage.prompt_tokens_details.cached_tokens`. Set `KEY_FILE` to an absolute path to its private bearer-key file with permission 0600. The following commands send real requests. Run them from the plugin directory with Node 24.22.3 and Python 3.9+.

```sh
out=$(mktemp -d)
sh scripts/rc2.sh node e2e/run.js "$out/stable.jsonl" 2 gateway --adaptive --stable -- python3 -B -u e2e/worker.py --gateway-key-file "$KEY_FILE"
sh scripts/rc2.sh node e2e/run.js "$out/switch.jsonl" 2 gateway --adaptive -- python3 -B -u e2e/worker.py --gateway-key-file "$KEY_FILE"
python3 e2e/analyze.py "$out/stable.jsonl" "$out/switch.jsonl"
```

The commands use the bundled 200-tool fixture. For your own registry, add `--sdk-stdin` after `--adaptive` and redirect standard input from your rendered SDK file. The private 33-tool snapshot is omitted from this repository. Omitting `--adaptive` measures the earlier eager grouping behavior. The runner also retains the dedicated-host `pilot`, `shared` and `split` modes for experiments that have access to vLLM host counters.

## Measurement

- Stock PTC and 16 groups alternate order across two paired runs. Each session has an independent random cache salt. Requests include a fixed seed and temperature zero.
- Input includes cached tokens. Cache hit rate is summed cached tokens divided by summed input. Uncached input is the difference. Gateway mode uses response usage without accessing administrative metrics.
- Client time to first text starts at the Harness follow-up and ends at the first nonempty text delta. It includes assembly, the adapter, gateway, transport, queuing and inference. The reported median covers turns 3 and 5 across both repeats.
- The runner compares serialized message hashes and token counts through the unchanged prefix. The analyzer checks declaration counts, update sources, answer visibility, request order, cold starts, salts and tool schemas. The companion test rejects corrupted prompts and group attribution.
- The local output contains timings, counts, YES/NO replies and hashes. It omits raw prompts, keys and cache salts. Publish only reviewed aggregates.
