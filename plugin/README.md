# dsh-ptc-incremental

让 DeepSeek Harness 的 `run_code` SDK 按组更新。新工具出现、工具消失或签名变化时，只有受影响的组需要追加到会话。插件使用官方 `system-prompt/assemble` 事件，保留原有 PTC 根、工具可见范围、审批和调度。它不改写历史消息，也不直接操作推理服务器的 KV 缓存。

## 安装

本版支持 **DeepSeek Harness 0.4.0-rc.2 和 0.4.1-alpha.1**。需要兼容该版 CLI 的 Node.js（^24.22.3 或 >=26.13.1）和可用的 `dsh`。插件包已包含运行代码，无需编译。建议从解压后的项目根目录，在独立的测试环境先核对配置。

```sh
(
  export DSH_HOME="$(mktemp -d)"
  dsh plugin --profile headless add "$PWD/dsh-ptc-incremental-0.1.1.tgz"
  dsh --profile headless --dump-config | grep -F dsh-ptc-incremental
)
```

上面的临时目录不会改变现有配置。`--dump-config` 只检查配置合并结果。在需要启用的 PTC profile 上安装并重启该 profile。以下命令以 `headless` 为例。

```sh
dsh plugin --profile headless add ./dsh-ptc-incremental-0.1.1.tgz
```

桌面版 0.4.0-rc.2 可用插件管理器安装本地包并启用。若使用桌面版附带的 CLI，请先正常退出应用，再运行以下命令。将本地包放在长期保留的目录中。

```sh
dsh plugin --profile desktop add "$PWD/dsh-ptc-incremental-0.1.1.tgz"
```

重新启动后，打开代码工作工具，在新会话中使用 PTC 预设。桌面版保存的默认预设由 `agent-preset-registry` 的 `selectedDefault` 控制。只有使用 PTC 工具注册表的会话才会分组。16 是可用组数，空组不会发送。

官方 headless 默认启用 PTC。自建的基础 profile 默认使用原生工具，若需要切换到 PTC，可参考源码中 `scripts/cli-smoke.sh` 的临时覆盖项。不要把探针本身装进常用 profile，它会在完成检查后退出。

如已在代码中构建 Cordis 应用，保留现有的系统提示服务和 PTC 注册表，直接加载模块即可。文件路径从解压后的项目根目录算起。两种加载方式任选一种。

```js
import * as incremental from './plugin/index.js'
const config = { groups: 16 }
if (typeof ctx.use === 'function') {
  (await ctx.use(incremental, config)).assertLive()
} else {
  (await ctx.plugin(incremental, config)).assertActive()
}
```

## 配置与回退

包里的 `cordis.patch.yml` 注册 `ptc-incremental`，默认 16 组。要覆盖它，在目标 profile 的 `cordis.patch.yml` 加入一条 `set` 规则，重启该 profile。`groups` 可取 8、16 或 32。0 表示回到原版，同时撤销已经提交的分组。

```yaml
- set:
    - id: ptc-incremental
      config:
        groups: 0
```

**卸载前先让旧会话完成一次回退。** 保持插件已加载，设为 0，让需要继续使用的每个旧会话完成一次提示提交。确认新的系统更新包含 `tools:sdk` 和旧组的撤销记录。随后删除上述覆盖项，再运行 `dsh plugin --profile headless remove dsh-ptc-incremental`。进程内热卸载会触发已登记分组的撤销。若在冷启动前直接删包，宿主不再持有插件注册信息，未回退的老会话可能保留过时声明。可重新加载插件并设为 0，或开始新会话。

## 实现边界

- 插件在普通提示中间件返回后读取本步骤已投影的 `tools:sdk`。它不会二次枚举工具。每个绑定从 TypeScript 签名读取名称，核对标题与顺序，按 JS UTF-16 码元做 FNV-1a 分组。无进程级会话缓存。
- `tools:sdk:inc:base` 保存程序说明、共享类型和可选的 bash 示例。示例变化时该节也会更新。`tools:sdk:inc:g00` 至 `g31` 是保留组名。模型能看见组名和替换指令，组内只保留最新一份列表，删掉最后一项会明确撤销整组。请勿让其他插件占用这些名字。
- 插件每次提交完整的当前分组视图。Harness 对照已提交的会话投影，仅追加变化。首次从旧版切换时会撤销整段旧 SDK 并写一次分组快照。缩小组数、切到原生工具、重启恢复和压缩重建均由相同投影处理。完整自定义提示优先。
- 宿主目前公开的是整段 Markdown。插件按已验证的六种前导文本和声明边界识别该版渲染结果。遇到未知前导、非标准分隔符、重复名称或自定义替换通知，会保留原文并撤销旧组。此检查不验证任意 TypeScript 的语义。升级前需要重跑格式测试。若上游提供结构化声明，可移除文本适配层。
- 普通中间件清空文本会撤销旧组，省略整个来源则按宿主规则保持旧贡献。若其他中间件同样使用 `prepend` 或另行裁剪历史，请在组合环境中验证其顺序。不要假设“只保留最后一次系统更新”能保留全部分组。
- 此插件降低发送给模型的重复文本量。宿主仍每步渲染完整 SDK，插件再线性扫描。工具很少、从不变更或大量工具同时变更时，额外标头和通知可能使开销更高。

## 从源码验证

以下命令在插件源码目录执行。`npm run check` 核对上游渲染格式、静态类型、官方内存会话提交和工具调度。测试运行时仅通过内存回调模拟程序，不执行模型生成的代码。`npm run --silent replay` 另需 Python 3.9+ 和源码包上级目录的 `workload.py`。`npm pack` 只打包运行所需的代码、清单和文档。

```sh
npm ci --ignore-scripts
npm run check
npm run --silent replay
npm pack --pack-destination ..
npm run smoke
```

`npm run smoke` 需要本机有对应版本的 `dsh` CLI。它使用临时 DSH_HOME 安装上级目录的包，将临时 profile 切换到 PTC，读取宿主提供的工具并构造一个轻量步骤执行一次提示组装。它会核对直接入口、分组和原始整段是否仍然存在，随后退出并清理临时 profile。不会请求模型。

六轮对照使用原版加三种组数，每轮从已提交的消息还原工具并与原版逐项比较。原版两次切换写入 450,691 个字符，默认方案写入 27,203 个，首轮多写 472 个。这里按系统消息正文的 JS 字符串长度统计，包含通知，不代表输入 Token 或延迟。

[安装机制](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/user/develop/basic/publish.md) · [提示组装](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/system-prompt/src/index.ts) · [原版渲染器](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/core/tool-registry-ptc/src/ts-types.ts) · [#16652](https://github.com/deepseek-ai/deepseek-harness/discussions/16652) · [#15489](https://github.com/deepseek-ai/deepseek-harness/discussions/15489)

## English quick start

This is an opt-in Cordis plugin for DeepSeek Harness 0.4.0-rc.2 and 0.4.1-alpha.1. Install the local tarball with `dsh plugin --profile headless add ./dsh-ptc-incremental-0.1.1.tgz` and restart the selected PTC profile. It splits the existing rendered SDK into a guide and stable named groups. Harness admits only changed groups. Unsupported formats fall back to the original SDK. No model calls, tool permissions or history are modified by the plugin.

To remove it, set `groups: 0` using the profile patch above, admit one update in each session you plan to reuse, remove the patch and then uninstall. A cold restart without the plugin cannot retire its earlier registrations. The measured 93.96% reduction applies only to **text written at the two switch steps** of the bundled fixture. The separate hardware replay uses synthetic prompts.
