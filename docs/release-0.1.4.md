# AgentSwitcher 0.1.4

2026-12-09 发布。支持 macOS 13+（Apple Silicon / Intel）与 Windows x64。已安装 `0.1.0` ~ `0.1.3` 的用户可直接在「设置 → 应用与更新」点击「检查更新 → 立即安装并重启」一键完成升级。[0.1.4 下载与更新说明](https://github.com/xjzc-mt/agent-switcher/releases/tag/v0.1.4)

## 主要更新

- **添加账号极简双页合流、文件拖拽与官方 Refresh Token 一步入池。** 添加账号弹窗合并为清爽的「本地登录 / 导入」两页，当前客户端账号已保存时首屏优先突出「登录新账号」；导入页统一支持直接拖入 `.ags` 加密备份、`.zip` 归档或 `.json` 凭据文件并自动识别分流，同时支持粘贴一行或多行 Codex（`rt_...`）与 Antigravity（`1//...`）官方 Refresh Token，由本机隔离官方 CLI 一步补齐完整凭据并自动去重或原位更新保存。`AGS-0032`
- **Antigravity CLI 系统级安装指令复制与后台自更新防锁死。** 未安装或版本过旧时，按当前系统（macOS / Windows）直接提供单行官方安装或更新命令，支持一键「复制命令」与高鲁棒性「复制 Agent 指令」（可直接交由 AI 助手自动完成安装校验而不触碰现有登录）；同时放宽大体积单文件 `agy` 自更新后首次系统公证/安全扫描的探测超时，并将瞬态未确认结果改为短冷却自动重测自愈与手动重测提示。`AGS-0029` · `AGS-0034`
- **Windows 应用内更新与隔离暂存目录权限兼容加固。** 在 `%LOCALAPPDATA%\AGS-Temp` 自管根目录主动开启 ACL 继承保护并解析合法 NTFS Junction 目录迁移，消除用户目录搬家、非系统盘默认继承权限或外部沙箱组权限导致点击「立即安装并重启」弹出子进程路径报错的问题，并将异常统一包装为清晰中文排障指引。`AGS-0033`
- **解除删除账号、退出客户端与客户端自更新重开的四处误拦。** 忽略访达与资源管理器自动生成的 `.DS_Store` / `Thumbs.db` / `desktop.ini` 目录元数据文件，不再误阻断账号删除；改用标准 TOML 解析兼容 Codex 默认缺省文件存储与多行配置下的客户端退出；支持 macOS Antigravity 超 4KB 长钥匙串条目的显式退出；Windows 切换账号关闭桌面端期间若官方客户端刚好完成自更新，重新核对官方发布者签名后仍可正常自动重开。`AGS-0031`
- **Antigravity `Starter` 免费档简称与套餐默认分组对齐。** 窄卡片将 `Antigravity Starter Quota` 简称为 `Starter` 防止挤压短账号昵称，识别为免费档免除订阅到期提醒，并将 Antigravity 默认套餐组序对齐为 `Ultra 20× → Ultra 5× → Ultra → Pro → Plus → Starter / Free`。`AGS-0030`

## 升级方式

- **从 `0.1.0` ~ `0.1.3` 升级（推荐）**：打开 AgentSwitcher 前往「设置 → 应用与更新」，点击「检查更新」下载 `0.1.4` 后点击「立即安装并重启」，应用会自动安全收尾、完成替换并重开新版。
- **全新安装或从早期 `1.0.x` 测试包切换**：在 macOS 终端运行 `curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash`，或在 Windows PowerShell 运行 `irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex`（也可直接下载 Release 附件覆盖安装），已有账号池与偏好设置完整保留。

## 验证范围

- **三平台构建与签名**：Apple Silicon DMG、Intel DMG 与 Windows x64 Setup EXE 均经 GitHub Actions 原生打包与安装自检，并通过离线 Ed25519 私钥签发 `.signed.json` 清单与 `SHA256SUMS`。Mac 应用采用 ad-hoc 签名（尚未接入 Apple 公证），Windows 安装程序未进行 Authenticode 签名。
- **自动化回归与专项验证**：`npm run lint`、全套 Node 单元与集成测试（含 Windows 原生 NTFS 继承权限与目录联接隔离测试、标准用户受限令牌沙箱测试）、13 组 Electron 界面回归及官网静态构建全部通过。
- **待独立补验项**：macOS 独立干净用户下两个真实账号往返核验及 Linux Secret Service 桌面环境仍待后续独立补验。
