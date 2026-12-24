# AgentSwitcher 0.1.11

2026-12-25 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.5` ~ `0.1.10` 的用户可在后台静默拉取约 `600 KB` 同内核增量包并一键重启升级；`0.1.0` ~ `0.1.4` 用户可在「设置 → 应用与更新」下载完整安装包一键升级。[0.1.11 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.11)

## 主要更新

- **接入 Claude Code 纯 API 模式与四槽位模型映射。** 点亮主侧栏、添加弹窗与 macOS 小菜单的 `Claude` 入口，将官方账号登录显式置灰禁用并引导 API 接入或备份导入；支持无损更新 `<CLAUDE_CONFIG_DIR || ~/.claude>/settings.json`（自动区分官方 `ANTHROPIC_API_KEY` 与第三方 `ANTHROPIC_AUTH_TOKEN` 并互清冲突键）、紧凑 `2×2` 四槽位（`主模型 / Haiku / Sonnet / Opus`）映射与一键同步三档、Anthropic 协议测速与 `/anthropic` 路径剥离复用 8 协议余额探测，以及基于脱敏激活时间轴的 `<claudeDir>/projects/**/*.jsonl` 增量吞吐与缓存统计；全平台加密备份同步支持 Claude API 卡并继续拦截官方 OAuth 凭据导入。`AGS-0061`
- **全平台一键备份、免密 `.zip` 与仅导出 Refresh Token（`.txt`）。** 设置页「本机数据」新增「全平台账号备份 · 导出全部」，一次打包所有平台已保存账号（单卡密文损坏时精确指出平台与卡名）；重构导出弹窗支持 `加密`（`.ags`）、`免密完整备份`（`.zip`）与 `仅导出 RT`（`.txt`，选定路径后再锁内采集最新有效令牌），设置页新增「默认导出方式」开关且在导出框悬停或高频切免密时渐进提供「设为默认」引导。`AGS-0058`、`AGS-0060`
- **三平台官方风格微渐变图标、全窗口紧凑弹窗与纯彩标分段。** 升级 Codex、Antigravity、Claude 三平台 Agent 本尊 SVG 与柔光微渐变图标并隔离 `<defs>` 命名空间；统一各弹窗 `13×16×12px` 紧凑内边距、`28px / 30px` 按钮与输入尺度，落地轻薄 `316px` 导出框，将添加框与 macOS 小菜单顶栏平台切换器收敛为纯彩标分段并保留全格悬停即时全名提示，修复三平台分段文字挤压。`AGS-0062`、`AGS-0063`
- **冷启动日志缓存、主窗口尺寸位置记忆与全端体验细节收敛。** 新增脱敏持久化增量日志缓存与首屏异步补扫消除 Codex/Claude API 冷启动阻塞；独立持久化主窗口尺寸与位置并支持多屏断开居中回退；右键详情红字凸显权威受限已暂停刷新态，并支持修改运行中 API 配置后在 Toast 与详情内一键重启客户端；升级 New-API 尾斜杠路由、主号 `user_quota` 余额读取、无限额令牌累计消费展示与同卡已核实 `quota_per_unit` 比例持久化；Codex 瞬时查额失败按权威组件核对 OpenAI 官方状态页波动；详情内单刷失败改为单行短 Toast 避免与正文重复堆叠。`AGS-0054`、`AGS-0057`、`AGS-0058`、`AGS-0059`
- **开源合规与零遥测维护工具。** 仓库切换为 FSF 标准 `GPL-3.0-only` 协议并新增独立 `NOTICE` 著作权 TDM 保留声明与 `site/robots.txt` 域名根规则模板，修复 `out/site` 含 Finder `.DS_Store` 时的安全覆盖重建；新增桌面端零侵入的本地维护命令 `npm run stats` 汇总公开 Release 附件下载次数与仓库流量。`AGS-0055`、`AGS-0056`

## 升级方式

- **从 `0.1.5` ~ `0.1.10` 升级（推荐）**：打开 AgentSwitcher 后会自动在后台静默下载约 `600 KB` 增量更新包，进入「设置 → 应用与更新」点击「立即安装并重启」即可秒级完成升级。
- **从 `0.1.0` ~ `0.1.4` 升级**：打开 AgentSwitcher 前往「设置 → 应用与更新」，检查新版下载 `0.1.11` 完整安装包后点击「立即安装并重启」即可自动替换并重开新版。
- **全新安装或覆盖安装**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.11-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`（与 `0.1.5` ~ `0.1.10` 保持同一 Electron `44.11.1` 基座指纹 `runtimeId`）。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、`npm run verify:release`（`473` 项 Node 单元/集成测试、`466` 通过 / `7` 平台条件跳过 + `14` 组 Electron 界面回归含 `1x`/`2x` DPI 校验 + 官网静态构建）及云端双平台 CI 全部通过，覆盖 Claude Code API 四槽映射/双鉴权分流/时间轴日志统计、三态导出与并发续期锁安全、OpenAI 状态页组件归因、脱敏日志缓存与多屏窗口恢复、New-API 权威比例持久化以及三平台本尊彩标与紧凑弹窗几何断言。
- **待独立补验项**：Windows 真机 Codex / Claude API 实连与商店版冷启动激活、macOS 独立干净用户双真号往返及 Linux Secret Service 桌面环境仍待后续补验。
