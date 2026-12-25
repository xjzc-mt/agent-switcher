# AgentSwitcher 0.1.12

2026-12-25 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.5` ~ `0.1.11` 的用户可在后台静默拉取约 `640 KB` 同内核增量包并一键重启升级；`0.1.0` ~ `0.1.4` 用户可在「设置 → 应用与更新」下载完整安装包一键升级。[0.1.12 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.12)

## 主要更新

- **根治 macOS 升级自动重开白屏并打通非阻塞启动首绘。** 移除 macOS / Linux 启动时对用户 `~/Downloads` 的历史目录扫描，彻底消除增量升级重签后触发系统目录权限拦截挂起主线程的根因；Windows 旧下载目录清理首次扫净后持久化标记 `legacyDownloadsPruned` 免重复扫盘，且将更新目录与快捷方式维护严格延后至窗口 `ready-to-show` 首绘之后分段执行（支持退出即取消并同步保护活动下载目录与已下载成品）；启动顺序改为先建窗首绘、后后台维护凭据池（macOS 钥匙串预读走后台工作线程），通过 `createStorageGate` 门控账号池读写并打通「重新加载」显式重试与并发合并，同时以 `ready-to-show` 为权威信号提供未首绘超时与首绘前 GPU 异常退出的限频重载自愈。`AGS-0064`
- **侧栏同色相冷瓷、纯白选中胶囊与「当前使用」主卡模型/API 图标升级。** 保持纯白顶栏与主画布骨架，将侧栏底色校准至同 `216°` 色相 `#eff3f8`，导航选中态改用单层 `#ffffff` 柔光浮雕胶囊并移除切页背景/滤镜过渡残影，校准折叠侧栏顶距、间距与 `55px` 净宽水平居中；全站收口 `10 / 8 / 6 / 4px` 四档同心圆角并修复单行列表末行悬停直角穿帮；右侧「当前使用」主卡改为展示模型/服务来源标（Codex 官方用 OpenAI 结、Antigravity 官方用 Gemini 四芒星、Codex/Claude API 统一用 API 路由枢纽标），避免与侧栏平台图标重复；全站提示气泡升级为带指向小三角的紧凑样式并优化折叠侧栏右侧居中定位与顶栏安全底线。`AGS-0064`

## 升级方式

- **从 `0.1.5` ~ `0.1.11` 升级（推荐）**：打开 AgentSwitcher 后会自动在后台静默下载约 `640 KB` 增量更新包，进入「设置 → 应用与更新」点击「立即安装并重启」即可秒级完成升级。
- **从 `0.1.0` ~ `0.1.4` 升级**：打开 AgentSwitcher 前往「设置 → 应用与更新」，检查新版下载 `0.1.12` 完整安装包后点击「立即安装并重启」即可自动替换并重开新版。
- **全新安装或覆盖安装**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.12-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`（与 `0.1.5` ~ `0.1.11` 保持同一 Electron `44.11.1` 基座指纹 `runtimeId`）。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、`npm run verify:release`（`478` 项 Node 单元/集成测试、`471` 通过 / `7` 平台条件跳过 + `14` 组 Electron 界面回归含 `1x`/`2x` DPI 校验 + 官网静态构建）及云端双平台 CI 全部通过，覆盖首绘超时与 GPU 异常恢复、首绘后分段清理与活动下载目录重叠保护、`createStorageGate` 失败阻断与「重新加载」并发重试、Windows 旧下载目录免重扫以及侧栏/主卡图标与气泡几何断言。
- **待独立补验项**：macOS 线上升级实机重开验证、Windows 真机 API 实连与商店版冷启动激活、macOS 独立干净用户双真号往返及 Linux Secret Service 桌面环境仍待后续补验。
