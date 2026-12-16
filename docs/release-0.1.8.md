# AgentSwitcher 0.1.8

2026-12-16 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.5` ~ `0.1.7` 的用户可在后台静默拉取约 `560 KB` 同内核增量包并一键重启升级；`0.1.0` ~ `0.1.4` 用户可在「设置 → 应用与更新」下载完整安装包一键升级。[0.1.8 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.8)

## 主要更新

- **Codex 中转站账号化直连管理与原生配置切换。** 将 Codex 中转站纳入加密账号池（`AES-256-GCM`、`auth_mode: "ags_relay"`），完整复用改名、身份去重、`.ags` 加密备份导入导出及 CLI（新增 `ags add-relay`）；切换时采用零本地代理直写原生配置与 `LiveMutationJournal` 三文件原子回滚，退出 AGS 后 `codex` CLI 与桌面客户端依然直连可用，同时保留用户原有注释、MCP 与项目配置；自动识别外部手动配置的自定义 `model_provider` 并支持一键保存入池，不再阻断切换。`AGS-0044`
- **本机日志增量统计与性能优先多端展示。** 基于本机 Codex 会话日志增量归因每个中转站的输出吞吐速率（自动剥离本地工具执行耗时）、缓存命中率、按主流官方 API 牌价折算的参考价值及已用 Token（输入/输出），按「吞吐 → 缓存 → 价值 → 已用」方案 A 顺序接入当前大卡、备用小卡、单行视图、macOS `272pt` 菜单栏小菜单与 CLI；中转站分组默认排在 `Go` 之后、`Free` 之前。`AGS-0044`
- **可见模型按需勾选、手动验活与细节修复。** 添加账号（Codex 专属「中转站」标签）与右键详情支持手动拉取并勾选客户端可见模型（亦支持离线回车添加自定义模型），当前激活中转修改配置后即时生效并提示重启；自动定时刷新绝不向第三方中转站发网，仅用户显式手动刷新/测速时验活并拒绝重定向、校验 JSON 响应，异常直接在卡面与菜单红字标出；修复 macOS 切换 Codex 退出客户端时被独立 CLI 进程拖慢等待的问题。`AGS-0044`
- **官网改版升级与下载直链免限流兜底。** 同步上线全新官网落地页，首屏提供自动识别系统的 macOS / Windows 一键安装坞、静态版本直链兜底（彻底避免 GitHub API 限流导致下载按钮空白）、折叠开发者 CLI、高频问答及无 Cookie 匿名访问监控（桌面端仍保持 100% 零遥测）。`f1a33d7`

## 升级方式

- **从 `0.1.5` ~ `0.1.7` 升级（推荐）**：打开 AgentSwitcher 后会自动在后台静默下载约 `560 KB` 增量更新包，进入「设置 → 应用与更新」点击「立即安装并重启」即可秒级完成升级。
- **从 `0.1.0` ~ `0.1.4` 升级**：打开 AgentSwitcher 前往「设置 → 应用与更新」，检查新版下载 `0.1.8` 完整安装包后点击「立即安装并重启」即可自动替换并重开新版。
- **全新安装或覆盖安装**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.8-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`（与 `0.1.5` ~ `0.1.7` 保持同一 Electron `44.11.1` 基座指纹 `runtimeId`）。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、`npm run verify:release`（`430` 项 Node 单元/集成测试 + `14` 组 Electron 界面回归含 `ui-relay` + 官网静态构建）及云端双平台 CI 全部通过，并覆盖隔离 `codex exec --strict-config` 端到端校验、三文件故障注入回滚与零后台轮询断言。
- **待独立补验项**：Windows 真机 Codex 中转站实连切换（`config.toml` CRLF 与托管模型目录路径）、macOS 独立干净用户双真号往返及 Linux Secret Service 桌面环境仍待后续补验。
