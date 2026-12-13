# AgentSwitcher 0.1.6

2026-12-13 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.5` 的用户将在后台静默拉取约 `560 KB` 同内核增量包并一键重启升级；`0.1.0` ~ `0.1.4` 用户可在「设置 → 应用与更新」下载完整安装包一键升级。[0.1.6 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.6)

## 主要更新

- **桌面界面与 macOS 菜单栏小菜单升级。** 主窗口与小菜单额度进度条换用清透同色相微渐变色板，消除添加账号弹窗输入框双层紫框与按钮叠紫；macOS 小菜单拓宽至 `272px`，多档位自动展示 `19px` 套餐微分组条（单档位合入表头）并去除免费档额度底框，修复长名单键盘返回首行时组头遮挡；新增平台首次启用空页面，提供官方登录、直达导入与本机未保存登录一键速存入口。`AGS-0042`
- **凭据与 Token 导入全链路生态兼容。** 重构续期 Token 词法切分与语法校验分层，完整支持 Codex `rt_` / `rt.<ver>.` / `rt-` 与 Antigravity `1//` / `1/`（修复首尾连字符与内部 `---` 误截断）；兼容多行 `go-keyring-base64:` 与 Base64 JSON 逐行解码防吞号、OpenAI `v1.eyJ...` 4 段 JWT 及主流周边工具（OpenCode、CLIProxyAPI、CC Switch、Antigravity Manager/Cockpit、Codex2API、Gemini CLI）导出格式，避免结构键抢占账号昵称。`AGS-0040` · `AGS-0041`
- **额度查询异常清晰提示与快速手动重刷。** 补齐 Codex 与 Antigravity 网络传输及非零退出错误归类，主卡片、备用卡、详情与小菜单统一标注 4 字定性并支持即时悬停查看具体原因，手动批量刷新失败 Toast 附带归并原因；非 `429` 限流的临时失败态改为 `2 秒` 防抖，网络恢复后可立即手动重刷。`AGS-0036`
- **Antigravity 详情单刷同步套餐档位与登录异常体验加固。** 在账号详情弹窗单刷时并行只读核对官方最新套餐档位（`Starter / Pro / Ultra 5× / Ultra 20×`）并持久化当前登录快照，防止令牌轮换或重启后套餐回跳；细化 macOS 钥匙串锁定、重复项与非官方权限提示，新增首屏「重新核对」按钮、报错路径可复制与脱敏故障步骤；桌面与 CLI 登录文件分属不同个人账号时支持直接通过切换弹窗保存或丢弃并统一登录。`AGS-0038` · `AGS-0039`
- **更新缓存迁移、孤儿目录回收与 Windows 桌面快捷方式补齐。** 应用内更新改存至应用数据目录 `updates/` 脱离系统「下载」目录与 Windows 搜索索引，启动时自动清扫新旧下载与暂存孤儿目录并保留用户文件；Windows 打包版首次升级启动时若桌面缺少快捷方式自动原生补建 1 次（此后若用户主动删除不再强建），同时固化 NSIS 快捷方式配置。`AGS-0037`

## 升级方式

- **从 `0.1.5` 升级（推荐）**：打开 AgentSwitcher 后会自动在后台静默下载约 `560 KB` 增量更新包，进入「设置 → 应用与更新」点击「立即安装并重启」即可秒级完成升级。
- **从 `0.1.0` ~ `0.1.4` 升级**：打开 AgentSwitcher 前往「设置 → 应用与更新」，检查新版下载 `0.1.6` 完整安装包后点击「立即安装并重启」即可自动替换并重开新版。
- **全新安装或从早期 `1.0.x` 测试包切换**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台完整包与增量包构建签名**：Apple Silicon DMG、Intel DMG、Windows x64 Setup EXE 及对应三端 `AgentSwitcher-Patch-0.1.6-*.zip` 增量包均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 6 份 `.signed.json` 清单与 `SHA256SUMS`（与 `0.1.5` 保持同一 Electron `44.11.1` 基座指纹 `runtimeId`）。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、`npm run verify:release`（`398` 项 Node 单元/集成测试 + `13` 组 Electron 界面回归 + 官网静态构建）及云端双平台 CI（含 Windows 实机增量更新、快捷方式配置与标准用户沙箱测试）全部通过。
- **待独立补验项**：macOS 独立干净用户下两个真实账号往返核验及 Linux Secret Service 桌面环境仍待后续独立补验。
