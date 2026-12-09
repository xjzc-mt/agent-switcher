# AgentSwitcher 0.1.5

2026-12-09 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.0` ~ `0.1.4` 的用户可在「设置 → 应用与更新」点击「检查新版 → 立即安装并重启」完成升级；升至 `0.1.5` 后默认启用后台静默下载与同内核轻量增量更新。[0.1.5 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.5)

## 主要更新

- **默认后台静默下载更新、旧包清理与下载异常提醒。** 检测到已签名可用更新后默认在后台静默完成下载及 SHA-256 / Ed25519 校验（后台静默下载期间退出应用不弹拦截确认框，版本升级或换版后自动精准回收受管旧安装包及空目录），进入设置即可点击「立即安装并重启」并仍可展开查看更新说明；下载阶段发生网络中断时在侧栏「设置」入口显示「下载失败」提示，设置页提供「自动下载更新」开关。`AGS-0035`
- **同内核约 `1 MB` 签名增量更新包与自动整包回退。** 在保留三端完整安装包与原有 `release/v1` 签名清单（兼容 `0.1.0` ~ `0.1.4` 客户端升级）的基础上，新增绑定 Electron 基座指纹 `runtimeId` 的 `AgentSwitcher-Patch-<version>-{arm64,x64,win-x64}.zip`（`release/patch-v1`）。自 `0.1.5` 起，后续同内核常规更新自动优先拉取约 `1 MB` 增量包完成原子替换（macOS 经 `codesign --verify --deep --strict` 校验与 `renamex_np` 交换，Windows 校验辅助程序摘要并支持回滚）；跨内核升级、只读目录或增量校验不满足时自动回退至完整安装包。`AGS-0035`
- **查额断网防误锁、切换恢复精简与系统密钥作用域复用。** Antigravity 查额遇断网、超时或进程异常退出且临时凭据未变化时直接清理受管临时目录并返回普通可重试错误，不再误锁正常账号；保持查额子进程对账号池根目录的严格沙箱隔离；切换中断恢复移除孤儿恢复文件并尊重官方客户端侧的换号或退出状态；同锁多副本同步共用单次已核验系统密钥，减少重复钥匙串与 DPAPI 调用。`AGS-0028`

## 升级方式

- **从 `0.1.0` ~ `0.1.4` 升级（推荐）**：打开 AgentSwitcher 前往「设置 → 应用与更新」，点击「检查新版」下载 `0.1.5` 后点击「立即安装并重启」，应用会自动安全退出、完成替换并重开新版。
- **全新安装或从早期 `1.0.x` 测试包切换**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.5-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、全套 Node 单元与集成测试（含 macOS 真实 ASAR + `codesign --verify --deep --strict` 增量替换与回滚、Windows 辅助程序校验与 Job 排空密封、断网无回包防误锁及沙箱隔离测试）、13 组 Electron 界面回归及官网静态构建全部通过。
- **待独立补验项**：macOS 独立干净用户下两个真实账号往返核验及 Linux Secret Service 桌面环境仍待后续独立补验。
