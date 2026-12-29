# dsh-ptc-incremental

DeepSeek Harness 的 PTC 工具声明增量插件。支持 `0.4.0-rc.2` 和 `0.4.1-alpha.1`，默认开启自适应模式，使用 16 组。插件依赖宿主提供的服务，不添加模型请求或工具权限。

## 如何工作

首次提交使用原版 `tools:sdk`，不附加分组标记。会话里的工具名称、说明和类型都保持不变时，发送给模型的提示与原版相同。第一次发生局部变化时，插件仅追加受影响的组及必要的撤销提示。后续沿用已提交的 SDK，Harness 只记录本轮变动。工具还原时，插件撤销该组更新并恢复原有声明。

每次组装都读取当前会话已提交的 `systemSections` 投影，核对第 4 版结构。取消的尝试不会推进状态。原始 SDK 和仍然有效的更新可供同一轮重试时重建提示。压缩后重新组装会建立新基线。旧固定分组会话继续沿用已有组，直至重建或开始新会话。

可识别的 PTC 声明按工具名称的 JS UTF-16 码元计算 FNV-1a。解析器核对官方渲染器的前导、标题、签名、顺序和代码块分隔符。只有已通过工具可见性筛选的声明会参与分组。遇到未知格式、程序说明变化或不兼容的投影时，插件保留当前整段 SDK 并撤销旧更新。原生工具和完整自定义提示不走分组。外部历史裁剪工具必须保留原始 SDK 和所有仍有效的分组更新。

## 安装

从仓库的 `plugin` 目录运行 `npm pack`，或使用已构建的 `dsh-ptc-incremental-0.2.0.tgz`。把本地包放在长期保留的位置。桌面版可在插件管理器添加本地包并启用，选择 PTC 模式。升级本地包时先正常退出 Desktop，使用桌面应用附带的 CLI 同名安装新版本，再打开应用。独立安装的 CLI 可能不允许修改 desktop 配置。

```sh
dsh plugin --profile desktop add "$PWD/dsh-ptc-incremental-0.2.0.tgz"
```

无界面模式可改用 `--profile headless`。用户配置中的 `agent-preset-registry.config.selectedDefault` 控制新会话预设。插件本身不修改用户预设、模型或网络设置。

## 配置与回退

插件的 `cordis.patch.yml` 已设置下列默认值。可在目标 profile 的 `cordis.patch.yml` 覆盖。

```yaml
- set:
    - id: ptc-incremental
      config:
        groups: 16
        adaptive: true
```

- `groups` 支持 8、16 和 32。`adaptive: false` 可从第一轮起使用固定分组。
- `groups: 0` 会回到原版并撤销已提交的更新。需要继续使用旧会话时，先设置为 0，让每个旧会话完成一次提示提交，再移除覆盖项和插件。直接冷卸载可能在旧会话中留下无效声明。
- 已写入会话历史的更新仍占用上下文，直至压缩。首次变更后保持稳定只会停止追加，无法消除先前消息。频繁的大范围变更可能让通知成本超过收益。此插件不压缩模型输出。

## 源码验证

使用 Node.js `^24.22.3 || >=26.13.1`、npm 和 Python 3.9+。以下命令从完整源码仓库的 `plugin` 目录执行。首次安装依赖需要 npm 注册表。

```sh
npm ci --ignore-scripts
npm run check
sh scripts/rc2.sh
npm pack --pack-destination ..
npm run smoke
```

`npm run check` 验证 alpha 版，`scripts/rc2.sh` 用另一份锁文件在临时目录验证 rc.2。`npm run smoke` 要求有对应的 dsh CLI，使用临时配置安装上级目录中的 tarball，核对初始提示保留原版。`npm run --silent replay` 保留旧版固定 8、16、32 组离线对照。真实推理测试见仓库中的 `plugin/e2e/README.md`。

## English

Adaptive incremental SDK updates for DeepSeek Harness PTC. The initial prompt is unchanged. On a tool change, only affected groups override the original SDK. Defaults are `adaptive: true` and `groups: 16`. Versions 0.4.0-rc.2 and 0.4.1-alpha.1 are tested. In Desktop, install the local tarball via the plugin manager, enable it and choose the PTC preset. For removal, first set `groups: 0` and admit one turn in each session you intend to reuse. Upgrading a previously grouped session keeps its existing layout until a rebuild.

[Source](https://github.com/Likyliang/dsh-ptc-incremental) · [Discussion #16652](https://github.com/deepseek-ai/deepseek-harness/discussions/16652) · [Grouping proposal #15489](https://github.com/deepseek-ai/deepseek-harness/discussions/15489) · MIT
