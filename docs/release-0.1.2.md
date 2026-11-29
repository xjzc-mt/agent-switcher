# AgentSwitcher 0.1.2

2026-11-29 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.0` 或 `0.1.1` 的用户可直接在「设置 → 应用与更新」点击「检查更新 → 立即安装并重启」一键完成升级。[0.1.2 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.2)

## 主要更新

- **Windows 商店版 Codex 全闭环适配。** 直接识别 Microsoft Store 版 Codex（`OpenAI.Codex`）包内 `app/resources/codex.exe` 与用户缓存组件，兼容不同盘符安装路径别名；切换账号时支持最小化至托盘状态下的温和退出与商店入口自动重开，无需额外安装独立 CLI。`AGS-0009`
- **Windows Antigravity 实机打通与无窗口后台过滤。** 隔离临时目录与更新暂存目录迁至 `%LOCALAPPDATA%\AGS-Temp` 避开第三方沙箱组权限污染並严守 `MAX_PATH` 上限，复用 `%LOCALAPPDATA%\AgentSwitcher-QuotaCLI` 只读缓存并支持本机 `127.0.0.1` 回环代理在线续期查额；按顶层窗口归属过滤 `ELECTRON_RUN_AS_NODE` 无窗口驻留插件进程，消除误报桌面客户端未退出问题。`AGS-0008`
- **Windows Codex 查询进程树回收与挂起自愈。** 后台临时凭据查询接入原生 Job Object（`KILL_ON_JOB_CLOSE` + 退出回执）并连带排除子进程树，查询结束即刻清理临时目录，不阻断并发账号切换，且对历史未决查询自动对账分流失效与未写回轮换凭据。`AGS-0008`
- **Windows 一体化窗口顶栏与四列收起布局。** 启用原生单层 `titleBarOverlay` 顶栏与左上角品牌标识，移除默认英文菜单栏，按高分屏工作区自适应初始窗口尺寸（`858 × 640` 居中）并收窄滚动条，收起侧边栏后稳定排满四列卡片。[界面设计约定](ui-design.md) · `AGS-0008`

## 升级方式

- **从 `0.1.0` / `0.1.1` 升级（推荐）**：打开 AgentSwitcher 前往「设置 → 应用与更新」，点击「检查更新」下载 `0.1.2` 后点击「立即安装并重启」，应用会自动安全收尾、完成替换并重开新版。
- **全新安装或从早期 `1.0.x` 测试包切换**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台构建与签名**：Apple Silicon DMG、Intel DMG 与 Windows x64 Setup EXE 均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 `.signed.json` 清单与 `SHA256SUMS`。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与 Windows 11 真机验收**：全套静态检查、Node 单元与集成测试、Electron 界面回归及官网构建全部通过；已在 Windows 11 26H2（200% DPI + 本机回环代理）真机完成商店版 Codex 与 Antigravity 2.x（含官方 `agy` CLI）多账号切换、自动关停重开及在线额度续期验收。
- **待独立补验项**：macOS 独立干净用户下两个测试账号往返核验及 Linux Secret Service 桌面环境仍待后续独立补验。
