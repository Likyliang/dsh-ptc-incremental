# dsh-ptc-incremental

**按需更新 DeepSeek Harness 的工具声明。** 首轮沿用原版提示，工具不变时零额外输入。工具变化后，默认只更新受影响的 16 组中的一组或多组。

An independent MIT-licensed plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Stable PTC sessions keep the original SDK prompt. When a declaration changes, the plugin sends the affected groups, including explicit withdrawals. The host retains responsibility for tool visibility, approvals, execution and session history.

## Install

Tested with Harness **0.4.0-rc.2** and **0.4.1-alpha.1**. Build the local tarball with npm. The plugin has no additional runtime dependencies.

```sh
git clone https://github.com/Likyliang/dsh-ptc-incremental.git
cd dsh-ptc-incremental/plugin
npm pack
```

In Desktop, select the local `.tgz` in the plugin manager, enable the plugin and choose the PTC preset. Keep the tarball in a stable directory. For a headless profile, run the following command from the package directory.

```sh
dsh plugin --profile headless add "$PWD/dsh-ptc-incremental-0.2.0.tgz"
```

[安装、配置与回退](plugin/README.md) · [Benchmark method](plugin/e2e/README.md)

## Results on Ascend

DeepSeek Harness 0.4.0-rc.2, plugin 0.2.0, DeepSeek V4.1 Flash on vLLM. Each cell shows stock PTC → adaptive 16 groups. Prompt counts include cached tokens and the cold start.

| Six-turn scenario | Input tokens | Saved | Cache hit rate | Median time to first text |
|---|---:|---:|---:|---:|
| 33 tools, unchanged | 84,351 → 84,351 | 0.00% | 82.85% → 82.85% | 0.687 → 0.689 s |
| 33 tools, one addition and withdrawal | 167,355 → 90,177 | 46.12% | 75.03% → 82.04% | 1.981 → 0.839 s |
| 200 tools, one addition and withdrawal | 605,691 → 322,245 | 46.80% | 74.98% → 82.30% | 7.249 → 1.017 s |

The 33-tool runs replayed rendered Desktop declarations in isolated sessions. The 200-tool runs used the bundled synthetic fixture. The production AgentLoop and provider carried actual responses into subsequent prompts. In the fixed condition all six serialized message arrays and token counts matched the baseline on both repeats. In the changing condition the tool was added on turn 3 and removed on turn 5. With 33 tools, affected turns wrote 3 and 2 declarations instead of 34 and 33.

Input is the mean per six-turn session across two runs per arm. Latency covers turns 3 and 5, with four observations per cell. It includes network travel. All 72 visibility probes answered correctly. Output was 12 tokens per session. The tests measure one specific pattern of tool changes. Savings will depend on the workload. No user prompts, captured SDKs, raw traces or service credentials are included.

[Aggregate data and package SHA-256](benchmark.json) · [Test design](plugin/e2e/README.md)

## How it works

1. Leave the original SDK intact. Read the committed section projection before each step.
2. Compare the projected declarations with the original SDK. Partition by a stable hash of the tool name. Send only changed groups and identify withdrawn names explicitly.
3. Retire an update when its group returns to the original state. Rebuild from a current SDK after compaction. Unsupported formats fall back to the host SDK.

Already committed messages still occupy context. This optimization helps when a small subset of a large tool registry changes. Extensive changes and small registries can offset the savings. It does not reduce generated output.

## Verify

From the plugin directory, use Node 24.22.3 and Python 3.9 or later. The main lock targets the alpha version. The release candidate uses a second lock in an isolated directory. Model calls are simulated in these tests.

```sh
npm ci --ignore-scripts
npm run check
sh scripts/rc2.sh
npm pack --pack-destination ..
npm run smoke
```

The last command requires the matching dsh CLI and uses a disposable profile.

## Provenance

[Discussion #16652](https://github.com/deepseek-ai/deepseek-harness/discussions/16652) describes the cost of repeated SDK updates. [Discussion #15489](https://github.com/deepseek-ai/deepseek-harness/discussions/15489) inspired the grouping approach. This repository contributes the Cordis implementation, adaptive transition from an unchanged initial SDK, lifecycle handling, and a paired inference harness. It is maintained independently of the upstream project.

[MIT license](LICENSE)
