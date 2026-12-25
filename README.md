<div align="center">
  <img src="packaging/app-icon.png" width="128" alt="AgentSwitcher · AGI 之门与五个 Agent 搭档" />
  <h1>AgentSwitcher · AGS</h1>
  <p><strong>中文</strong> · <a href="README.en.md">English</a> · <a href="https://xjzc-mt.github.io/agent-switcher/">产品主页</a></p>
  <p><strong>与 Agent 并肩，与伙伴同行，携手走向 AGI 之门。</strong></p>
  <p>
    不管你手头同时打理多个个人号、团队号与自备 API，还是冲刺关头伙伴临时授权支援一个 <strong>Codex</strong>、<strong>Antigravity</strong> 环境救急——<br />
    放进同一个桌面窗口：谁还有余量一眼看清，点一下顺手切换，既不打断心流，也不误覆盖原有主号。
  </p>
  <p>
    <a href="docs/release-0.1.12.md"><img src="https://img.shields.io/badge/release-0.1.12-4F46E5?style=flat-square" alt="0.1.12 release" /></a>
    <img src="https://img.shields.io/badge/desktop-macOS_%C2%B7_Windows_x64-172033?style=flat-square" alt="macOS Apple Silicon, macOS Intel, Windows x64" />
    <img src="https://img.shields.io/badge/agents-Codex_%C2%B7_Antigravity_%C2%B7_Claude_API-6366F1?style=flat-square" alt="Codex, Antigravity, and Claude Code API" />
    <img src="https://img.shields.io/badge/privacy-%E9%9B%B6%E8%87%AA%E5%BB%BA%E5%90%8E%E7%AB%AF_%C2%B7_AES--256--GCM-0D9488?style=flat-square" alt="零自建后端 · AES-256-GCM" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-64748B?style=flat-square" alt="GPL-3.0 License" /></a>
  </p>
  <p>
    <a href="https://github.com/xjzc-mt/agent-switcher/releases">查看发布记录</a> ·
    <a href="#界面速览">界面速览</a> ·
    <a href="#安全与支持范围">安全与支持范围</a> ·
    <a href="#快速安装">快速安装</a> ·
    <a href="docs/release-0.1.12.md">0.1.12 版本说明</a> ·
    <a href="#门后的彩蛋">✦ 门后彩蛋</a>
  </p>
</div>

![Codex 账号总览：当前账号、套餐分组和备用额度](docs/images/01-codex-cards.png)

<p align="center"><sub>真实桌面界面演示截图（使用虚构账号与模拟额度，不含真实凭据）</sub></p>

---

## 界面速览

### 1. 看余量，不盲猜

当前使用置顶，其他备用按套餐归组、按可用余量排好序，支持**卡片**与**单行**两种视图，可直接拖拽分组标题调整顺序、按套餐与类型（如 `Pro100` / `API`）快速筛选，并从右上角气泡按分钟自定义自动刷新间隔（新装默认手动）或一键启动/重启客户端。Codex 分列 `5h / 7d` 与 Credits，并支持将官方直连与中转 **Codex / Claude Code API** 纳入同一加密池——手动刷新可查主流平台剩余余额或无限额累计消费，按本机记录统计输出吞吐速率、缓存命中与参考价值，退出应用后依然直连可用；Antigravity 以 `Gemini` 为主并独立展示 `Claude / GPT` 等模型组，缺失值如实显示 `—`，不混算总比例。

在 macOS 上，点右上角菜单栏的 AGS 图标即可直接查看当前额度与备用账号双列胶囊列表，点击即可切换。切换平台时，菜单留在打开它的那块屏幕上。

| Codex 单行视图 · 密集对齐比对 | Antigravity · 模型组主次分层 |
| --- | --- |
| ![单行视图：按套餐比较多个账号的额度](docs/images/02-codex-rows.png) | ![Antigravity：当前与备用账号的模型组额度](docs/images/03-antigravity.png) |

### 2. 添账号，不掉线

在浏览器中完成官方授权，可连续添加，**当前客户端保持登录**。在 Windows 选择无痕登录时，AGS 会复制链接，供你粘贴到无痕窗口。Codex 与 Claude Code 还支持在「API」标签填写接口地址与密钥加密托管，按需勾选可见模型或映射 `Haiku / Sonnet / Opus` 四档模型并手动测速查余额。主窗口全页支持直接拖入 `.ags` 备份、`.zip` / `.json` 文件，或粘贴官方 Refresh Token，先预览、改名、按身份去重再导入；同一账号的较新或过期凭据经核对后可直接原位更新，保留本机昵称与订阅到期日（详见 [导入格式](docs/session-import.md)）。

| 独立浏览器授权 · 支持无痕与连续添加 | 批量导入预览 · 改名、去重与过期替换 |
| --- | --- |
| ![添加账号：官方浏览器登录与连续添加](docs/images/04-add-account.png) | ![批量导入：选择、命名与身份去重](docs/images/05-import-preview.png) |

### 3. 留备份，不伤现场

在工作区按住拉框多选、点击「管理」勾选条目，或在设置页一键导出全部平台账号；默认设置至少 6 位独立密码加密导出 `.ags` 备份，也可按需切换免密 `.zip` 或仅导出官方 Refresh Token（`.txt`）以便跨机恢复。移除前先摊开确认范围，**默认只删 AGS 内的备份**，完整保留官方客户端登录、聊天历史与项目文件。

| 加密导出 · 独立密码保护 `.ags` 备份 | 移除确认 · 默认保留客户端现场 |
| --- | --- |
| ![加密备份：选择账号并设置独立密码](docs/images/06-encrypted-backup.png) | ![移除确认：展示范围，退出客户端由用户选择](docs/images/07-remove-confirmation.png) |

---

## 安全与支持范围

- **零自建后端，透明可审**：无自建服务器、桌面端无统计 SDK 与遥测上报；官方登录仅放行 OpenAI 与 Google 官方域名，用户手动添加的 Codex / Claude Code API 零本地代理直写原生配置且仅在手动点击刷新/测速时验活查额，绝不后台轮询，也可直接从源码启动。
- **本机强加密**：账号凭据使用 `AES-256-GCM` 加密。macOS 钥匙串或 Windows 当前用户的 DPAPI 保护主密钥，导出的 `.ags` 备份使用独立密码。
- **不丢号、不越界**：未保存的当前登录在切换前会先弹窗提醒保护；只替换登录凭据，不动聊天记录与项目配置，也不会在后台自动切号。
- **边界清楚**：放入协作凭据须事先获持有人授权并遵守对应平台服务条款（避免多人共用单人订阅或高频轮换规避限额）；本版仅限本机使用。详细机制见 [账号管理流程](docs/account-management.md) 与 [额度刷新](docs/refresh-behavior.md)。

| 平台 | 状态 | 支持能力与使用条件 |
| --- | :---: | --- |
| **Codex** (`codex`) | ✅ 已支持 | 独立登录、`auth.json` 切换、`5h / 7d` 额度与 Credits，以及 **Codex API 直连管理**（原生配置零代理切换、主流官方与中转余额查询、本机吞吐/缓存/参考价值统计、可见模型勾选、手动验活与配置异常一键恢复；官方账号需 Codex CLI，Keychain-only 未适配） |
| **Antigravity** (`agy`) | ✅ 已支持 | 仅装 Antigravity 2.x 桌面即可保存、导入和手动切换个人 Google 账号；查看模型组额度与独立浏览器登录需安装官方 `agy` 1.5.9+ CLI（企业认证暂未验证） |
| **Claude Code** (`claude`) | ✅ API 模式 | 支持 **Claude Code API 直连管理**（无损写 `~/.claude/settings.json`、主模型与 `Haiku / Sonnet / Opus` 四槽位显式映射、主流平台手动查余额及时间段本机吞吐/缓存统计；不支持官方 OAuth 账号登录） |

**0.1.12 跨平台状态**：macOS（Apple Silicon / Intel）与 Windows x64 均已通过安装、启动与自动化回归验证，覆盖非阻塞启动首绘与 macOS 升级防白屏自愈、冷瓷侧栏纯白胶囊与主卡模型/API 图标、以及 Claude Code API 四槽位与全平台灵活导出；Windows 真机 API 实连与商店版冷启动、Mac 独立干净用户双真号往返待后续补验。

---

## 快速安装

已安装 `0.1.0` ~ `0.1.11` 的用户可直接在应用内 **「设置 → 应用与更新 → 立即安装并重启」** 一键升级（`0.1.5` 起自动拉取约 `640 KB` 增量包）。首次安装（或从早期 `1.0.x` 测试包无损切换至 `0.1.12`）推荐使用一行命令自动识别架构、核对签名清单并完成安装：

```bash
# macOS（需 macOS 13+，自动识别 Apple Silicon / Intel 并安装至 /Applications）
curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash
```

```powershell
# Windows x64（PowerShell）
irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex
```

也可直接下载 `0.1.12` 安装包：
[macOS · Apple Silicon（DMG）](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-0.1.12-arm64.dmg) · [macOS · Intel（DMG）](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-0.1.12-x64.dmg) · [Windows · x64（EXE）](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-Setup-0.1.12-x64.exe)

- **macOS** 打开 DMG，将 AGS 拖入「应用程序」。切换前先结束官方客户端中的任务，确认后 AGS 会退出并重开原先运行的桌面客户端。使用 Antigravity 时，请先关闭共用登录的 `agy` 或 IDE 会话。
- **Windows** 运行 EXE 安装。切换前请先结束共用登录的 CLI 或 IDE 会话；若 Codex 或 Antigravity 桌面正在运行，确认后 AGS 会关闭并在切换完成后按原方式重开。

```bash
shasum -a 256 AgentSwitcher-*.dmg   # macOS。将结果与同版 SHA256SUMS 对照。
# Windows PowerShell: Get-FileHash .\AgentSwitcher-Setup-0.1.12-x64.exe
```

> [!IMPORTANT]
> macOS 安装包采用 **ad-hoc 签名**（尚未接入 Apple 公证）。使用上方 `install.sh` 命令安装会自动核对签名清单；若手动下载拖入 DMG 后首次打开提示无法验证开发者，核对 `SHA256SUMS` 后前往 **「系统设置 → 隐私与安全性」滑至底部点击「仍要打开」** 即可。

遇到问题时，在「设置 → 应用与更新 → 导出故障报告」保存近期操作的脱敏记录，可自行决定是否私下转交维护者。也可前往 [GitHub Issues](https://github.com/xjzc-mt/agent-switcher/issues) 反馈。**切勿上传真实凭据 JSON、Token 或备份密码**。

<details>
<summary><strong>偏好设置与应用内更新</strong></summary>

可在工作台右上角刷新气泡按分钟自定义「当前使用」与「其他备用」自动刷新间隔（默认仅手动，按需开启），并在设置中切换重置时间格式（倒计时 / 日期时间）、调整无痕登录行为或复制 Codex 历史数据排查指令。

macOS 与 Windows x64 版默认在后台静默下载匹配架构的更新包（同内核常规更新优先拉取约 `1 MB` 增量包，跨内核自动回退完整安装包）。AGS 使用内置 Ed25519 公钥验证发布清单并核对 SHA-256，校验通过后点击「立即安装并重启」即可安全退出、替换并重开新版。[应用内下载更新](docs/app-updates.md) · [GitHub Releases](https://github.com/xjzc-mt/agent-switcher/releases)

![设置：紧凑的偏好、清理辅助与应用更新](docs/images/08-settings.png)

</details>

<details>
<summary><strong>源码运行、<code>ags</code> CLI 与开发者文档</strong></summary>

需要 **Node.js 22.12+**、npm 与图形桌面环境（DMG 不自动安装终端命令，需 `ags` 可在构建后执行 `npm link`）：

```bash
git clone https://github.com/xjzc-mt/agent-switcher.git && cd agent-switcher
npm ci && npm run build && npm run gui

# 常用 CLI（切换前请先手动关闭对应桌面客户端；未保存的当前账号需加 --save-current 或 --discard-current）
ags save codex work      # 保存当前登录
ags add-relay team --url https://your-relay.example/v1 --key-stdin  # 加密添加 Codex 中转站
ags list                 # 查看已保存账号
ags status               # 查看当前激活状态
ags use codex work       # 切换至指定账号
ags use agy work --allow-file-storage  # 同意将长凭据保存到桌面与 CLI 各自的私有登录文件
ags rm codex work        # 预览移除范围（加 --yes 执行，加 --logout 同步登出）

# 回归使用演示凭据，真实钥匙串集成测试默认跳过
npm run lint && npm test && npm run test:ui
npm run screenshots      # 重新生成演示截图
npm run site:build       # 生成 GitHub Pages 静态站点到 out/site
npm run dist             # 本地构建 DMG
```

文档索引：[账号管理流程](docs/account-management.md) · [额度刷新](docs/refresh-behavior.md) · [Session 导入](docs/session-import.md) · [界面设计约定](docs/ui-design.md) · [应用内更新](docs/app-updates.md) · [构建与发布](docs/releasing.md) · [打包与体积](docs/package-size.md) · [截图说明](docs/images/README.md) · [GPL-3.0 License](LICENSE) · [AI 与数据挖掘限制声明](NOTICE)

</details>

---

## 门后的彩蛋

<p>
  <img src="assets/gate-mark.png" width="24" align="absmiddle" alt="AGS 门标" />
  <strong>顶部那扇「AGI 之门」下，人与众 Agent 并肩、人与人彼此托举——AgentSwitcher 只是序章。</strong>
</p>

一款围绕 **私密信任圈 · 额度零浪费 · 彼此互助** 打造的**划时代个人微中转产品**已进入发布倒计时，即将揭晓。

<details>
<summary><strong>🔮 点击推开高门 · 解锁「终局形态」预言</strong></summary>

今天朋友借号还得导凭据，深夜里大量订阅窗口又在倒计时中白白清零。而在终局形态里，**每个人都可以是一座自主受控的「个人小中转」**（并非公共商业号池或账号倒卖，而是熟人与小团队的私密互助工具）：

- **借力免交凭据**：账号空闲时，本机即可化作轻量微中转节点，搭档按需借力，无需交出密码或明文 JSON。
- **信任圈私密默认，开关全权在己**：默认仅对认可的熟人与小团队开放；谁能连、用多少、外部限制开关均由你本机实时掌控、随时撤回。
- **闲置余量零浪费**：队友赶工借你空闲窗口顶上，你冲刺时也有伙伴余量接力，让每一份订阅物尽其用。

> 先点亮右上角 **`Star`** 并在 **`Watch → Custom → Releases`** 订阅通知——当那扇门真正敞开时，第一时间见。

</details>

<sub>注：彩蛋为下一代独立产品预言（将本机化作对外共享节点）；当前 AgentSwitcher 仅提供本机账号管理与客户端直连已有 API 切换，不含对外共享或多人联机服务。</sub>
