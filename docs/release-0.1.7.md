# AgentSwitcher 0.1.7

2026-12-14 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.5` ~ `0.1.6` 的用户可在后台静默拉取约 `560 KB` 同内核增量包并一键重启升级；`0.1.0` ~ `0.1.4` 用户可在「设置 → 应用与更新」下载完整安装包一键升级。[0.1.7 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.7)

## 主要更新

- **应用内更新彻底迁离 GitHub REST API 并补齐静默自愈。** 改为请求 GitHub Web `releases/latest` 结合确定性资产名直接拉取并 Ed25519 验签 `.signed.json`（缺失时通过 `HEAD` 区分无当前系统安装包与缺少发布者签名），从 `releases.atom` 提取纯文本更新说明，解决共享出口或代理 IP 触发 GitHub 未认证 API 频率限制的问题；后台静默查更遇到网络或签名异常时保持静默（不再误报红字或误判为已是最新版），仅延后 1 小时后自动重试而不再锁死 24 小时。`AGS-0043`
- **Windows 顶栏 44px 紧凑布局与透明窗口控制区。** Windows 顶栏收紧至 `44px` 适配原生三键比例，窗口控制区采用透明 `titleBarOverlay` 使弹窗遮罩自然压暗右上角按钮，左侧自然衔接侧栏底色并展示 `AGS` 标识，「刷新全部」紧邻标题右侧留出更宽拖拽区，并同步修正 Windows 下顶部通知条偏移。`3de884c` · `AGS-0043`
- **Windows 开机冷启动防白屏与首屏加载恢复。** 主窗口等待首帧就绪（含 `1.2s` 兜底）后再显示，并增加渲染进程异常退出与加载失败的限频自动重载；推迟 Antigravity 构造期同步环境探测，改为双平台并行异步预热 CLI 版本与系统凭据不阻塞主线程；首屏同步渲染侧栏图标与「正在读取账号状态…」占位，首次加载失败时提供「账号状态暂未加载」与「重新加载」入口并在 5 秒后自动补试 1 次。`AGS-0043`

## 升级方式

- **从 `0.1.5` ~ `0.1.6` 升级（推荐）**：打开 AgentSwitcher 后会自动在后台静默下载约 `560 KB` 增量更新包，进入「设置 → 应用与更新」点击「立即安装并重启」即可秒级完成升级。（若旧客户端当前出口 IP 恰好遇到原 GitHub API 限流，可待整点重置、切换节点或使用下方一行命令覆盖安装，升至 `0.1.7` 后即彻底免疫限流。）
- **从 `0.1.0` ~ `0.1.4` 升级**：打开 AgentSwitcher 前往「设置 → 应用与更新」，检查新版下载 `0.1.7` 完整安装包后点击「立即安装并重启」即可自动替换并重开新版。
- **全新安装或覆盖安装**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.7-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`（与 `0.1.5` / `0.1.6` 保持同一 Electron `44.11.1` 基座指纹 `runtimeId`）。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、`npm run verify:release`（`401` 项 Node 单元/集成测试 + `13` 组 Electron 界面回归 + 官网静态构建）及云端双平台 CI（含 Windows 实机增量更新、异步预热与标准用户沙箱测试）全部通过。
- **待独立补验项**：macOS 独立干净用户下两个真实账号往返核验及 Linux Secret Service 桌面环境仍待后续独立补验。
