<div align="center">
  <img src="packaging/app-icon.png" width="128" alt="AgentSwitcher · The AGI Gate and Five Agent Companions" />
  <h1>AgentSwitcher · AGS</h1>
  <p><a href="README.md">中文</a> · <strong>English</strong> · <a href="https://xjzc-mt.github.io/agent-switcher/?lang=en">Product website</a></p>
  <p><strong>Side by side with your agents, walking together toward the AGI gate.</strong></p>
  <p>
    Whether you juggle multiple personal accounts, team seats, and your own API keys, or a teammate authorizes a standby <strong>Codex</strong> or <strong>Antigravity</strong> environment in a crunch —<br />
    put them in one desktop window: see who still has quota left at a glance, switch in one click without breaking flow or overwriting your unsaved primary login.
  </p>
  <p>
    <a href="docs/release-0.1.12.md"><img src="https://img.shields.io/badge/release-0.1.12-4F46E5?style=flat-square" alt="0.1.12 release" /></a>
    <img src="https://img.shields.io/badge/desktop-macOS_%C2%B7_Windows_x64-172033?style=flat-square" alt="macOS Apple Silicon, macOS Intel, Windows x64" />
    <img src="https://img.shields.io/badge/agents-Codex_%C2%B7_Antigravity_%C2%B7_Claude_API-6366F1?style=flat-square" alt="Codex, Antigravity, and Claude Code API" />
    <img src="https://img.shields.io/badge/privacy-Zero_Backend_%C2%B7_AES--256--GCM-0D9488?style=flat-square" alt="Zero Backend · AES-256-GCM" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-64748B?style=flat-square" alt="GPL-3.0 License" /></a>
  </p>
  <p>
    <a href="https://github.com/xjzc-mt/agent-switcher/releases">Release history</a> ·
    <a href="#visual-tour">Visual Tour</a> ·
    <a href="#security--platform-support">Security &amp; Support</a> ·
    <a href="#quick-install">Quick Install</a> ·
    <a href="docs/release-0.1.12.md">0.1.12 Release Notes</a> ·
    <a href="#beyond-the-gate">✦ Beyond the Gate</a>
  </p>
</div>

![Codex account overview: active account, plan groups, and backup quotas](docs/images/01-codex-cards.png)

<p align="center"><sub>Real desktop screenshots using mock accounts and simulated quotas (no real credentials included)</sub></p>

---

## Visual Tour

### 1. Check quota without guessing

Your active item stays pinned at the top while standby entries are grouped by plan and sorted by remaining availability in **Card** or **Row** view. Drag group headers to reorder plans, filter by tier or type (`Pro100` / `API`), set custom minute auto-refresh intervals from the top-right popover (manual by default), or launch/restart the official desktop client in one click. Codex separates `5h / 7d` windows and Credits and manages official & third-party **Codex / Claude Code API** endpoints in the same encrypted pool — checking remaining balance or unlimited-token spend on manual refresh across major gateways while tracking local throughput, cache hit rate, and reference value with zero background proxy; Antigravity leads with `Gemini` and shows `Claude / GPT` model groups independently, rendering missing values honestly as `—`.

On macOS, click the AGS menu bar icon to immediately see your active quota and backup accounts in aligned two-column pills. Switching platforms keeps the menu on the same display.

| Codex Row View · Compact aligned comparison | Antigravity · Primary & secondary model groups |
| --- | --- |
| ![Row view: compare multiple accounts across plans](docs/images/02-codex-rows.png) | ![Antigravity: active and backup model group quotas](docs/images/03-antigravity.png) |

### 2. Add accounts without signing out

Sign in through the official website to add accounts one after another **while your desktop client stays signed in**. On Windows, choosing private sign-in copies the link so you can paste it into a private browser window. For Codex and Claude Code, you can also add encrypted API endpoints in the API tab, pick visible models or map the 4 `Main / Haiku / Sonnet / Opus` slots, and manually check connectivity and balance. Drop `.ags` backups or `.zip` / `.json` files anywhere in the main window, or paste official Refresh Tokens to preview, rename, and deduplicate by identity; newer or expired credentials for an existing account update in place while keeping your nickname and subscription date (see [Import Format](docs/session-import.md)).

| Isolated Browser Login · Incognito & continuous add | Batch Import Preview · Rename, dedup & in-place update |
| --- | --- |
| ![Add account: official browser sign-in and continuous adding](docs/images/04-add-account.png) | ![Batch import: select, rename, and deduplicate by identity](docs/images/05-import-preview.png) |

### 3. Back up and remove without collateral damage

Marquee-select cards, click Manage to pick entries, or export every platform at once from Settings — defaulting to password-protected `.ags` encrypted backups (at least 6 characters), with optional passwordless `.zip` archives or Refresh Token-only `.txt` exports for clean migration. Before removal, AGS lays out the exact matching scope — **by default only AGS backups are deleted**, leaving your official client login, chat history, and project files untouched.

| Encrypted Export · Password-protected `.ags` archive | Safe Removal · Keeps client state by default |
| --- | --- |
| ![Encrypted backup: select accounts and set a dedicated password](docs/images/06-encrypted-backup.png) | ![Remove confirmation: review scope with opt-in client sign-out](docs/images/07-remove-confirmation.png) |

---

## Security & Platform Support

- **Zero custom backend, open to audit**: No proprietary servers, no desktop analytics SDKs, and no telemetry. Official sign-in only allows OpenAI and Google auth domains; user-added Codex / Claude Code API endpoints write native client config with zero local proxy and are only probed on explicit manual refresh. You can also run straight from source.
- **Strong local encryption**: AGS encrypts stored credentials with `AES-256-GCM`. macOS Keychain or Windows DPAPI protects the master key for the current user. Exported `.ags` backups use a separate password.
- **No silent overwrites or side effects**: Switching away from an unsaved active login triggers a protection prompt first. AGS only swaps login credentials — never touching chat history or project configs, and never auto-switching in the background.
- **Clear boundaries**: Only add shared credentials with explicit holder authorization and in compliance with each platform’s Terms of Service (avoid sharing single-user subscriptions or high-frequency cycling to bypass limits); this release is strictly local to your machine. See [Account Management Flow](docs/account-management.md) and [Quota Refresh](docs/refresh-behavior.md) for details (docs in Chinese).

| Platform | Status | Capabilities & Requirements |
| --- | :---: | --- |
| **Codex** (`codex`) | ✅ Supported | Isolated sign-in, `auth.json` switching, `5h / 7d` quota & Credits, plus **direct Codex API management** (native config switching with zero local proxy, manual balance checks across major providers/gateways, local throughput / cache / estimated value stats, visible model selection, and one-click recovery from broken user configs; official accounts use bundled or standalone Codex CLI; Keychain-only storage unsupported) |
| **Antigravity** (`agy`) | ✅ Supported | Save, import, and manually switch personal Google accounts on macOS and Windows with just the Antigravity 2.x desktop app; model-group quotas and isolated browser sign-in require official `agy` 1.5.9+ CLI (enterprise auth is unverified) |
| **Claude Code** (`claude`) | ✅ API Mode | **Direct Claude Code API management** (lossless `~/.claude/settings.json` env sync, explicit 4-slot `Main + Haiku / Sonnet / Opus` model mapping, manual balance checks across major gateways, and time-windowed local throughput / cache stats; official OAuth account sign-in unsupported) |

**0.1.12 Cross-Platform Status**: Verified installation, launch, and automated regression checks across macOS (Apple Silicon / Intel) and Windows x64, covering non-blocking startup first paint and macOS upgrade white-screen recovery, the refined sidebar capsule & model/API hero card icons, plus Claude Code API 4-slot management and flexible exports. Real-device Windows API checks, Store cold launch, and two-account round trips under a clean macOS test user still await independent sign-off.

---

## Quick Install

Existing `0.1.0` ~ `0.1.11` users can upgrade in one click inside **Settings → App & Updates → Install & Restart** (`0.1.5+` uses ~640 KB incremental patches automatically). For fresh installs (or replacing an early `1.0.x` test build cleanly at `0.1.12` while keeping all saved accounts), run the one-line installer:

```bash
# macOS (requires macOS 13+, auto-detects Apple Silicon / Intel and installs into /Applications)
curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash
```

```powershell
# Windows x64 (PowerShell)
irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex
```

Or download a `0.1.12` installer directly:
[macOS · Apple Silicon (DMG)](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-0.1.12-arm64.dmg) · [macOS · Intel (DMG)](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-0.1.12-x64.dmg) · [Windows · x64 (EXE)](https://github.com/xjzc-mt/agent-switcher/releases/download/v0.1.12/AgentSwitcher-Setup-0.1.12-x64.exe)

- **macOS** — Open the DMG and drag AGS into **Applications**. Finish active tasks in the official client before switching. With your confirmation, AGS quits and reopens the desktop client if it was running. For Antigravity, first close any `agy` or IDE sessions that share the login.
- **Windows** — Run the EXE installer. Finish any CLI or IDE sessions that share the login before switching; if the Codex or Antigravity desktop app is running, AGS can close and reopen it after your confirmation.

```bash
shasum -a 256 AgentSwitcher-*.dmg   # macOS. Compare the result with SHA256SUMS from the same release.
# Windows PowerShell: Get-FileHash .\AgentSwitcher-Setup-0.1.12-x64.exe
```

> [!IMPORTANT]
> macOS builds use **ad-hoc signing** (not yet Apple notarized). Installing via `install.sh` above verifies the signed manifest automatically; if you drag a DMG manually and macOS says the developer cannot be verified on first launch, check `SHA256SUMS`, then open **System Settings → Privacy & Security** and click **Open Anyway**.

If something goes wrong, open **Settings → App & Updates → Export diagnostic report** to save a redacted record of recent operations. You can share it privately with a maintainer. You can also file a report on [GitHub Issues](https://github.com/xjzc-mt/agent-switcher/issues). **Never upload real credential JSON, tokens, or backup passwords.**

<details>
<summary><strong>Preferences & In-App Updates</strong></summary>

Use the refresh popover at the top right of the workbench to set custom minute auto-refresh intervals for active and standby items (manual by default); in Settings, switch the quota reset display (countdown or date and time), choose how private sign-in works, and copy the Codex cleanup helper prompt.

Both macOS and Windows x64 download updates silently in the background by default (using ~1 MB incremental patches for same-runtime updates and falling back to full installers automatically). The app verifies each signed manifest with its bundled Ed25519 public key and checks SHA-256, then offers one-click **Install & Restart** to safely exit, update, and relaunch. [In-App Updates](docs/app-updates.md) · [GitHub Releases](https://github.com/xjzc-mt/agent-switcher/releases)

![Settings: compact preferences, cleanup helper, and app updates](docs/images/08-settings.png)

</details>

<details>
<summary><strong>Run from Source, <code>ags</code> CLI &amp; Developer Docs</strong></summary>

Requires **Node.js 22.12+**, npm, and a graphical desktop session (the DMG does not install the terminal command automatically; run `npm link` after building if you want `ags`):

```bash
git clone https://github.com/xjzc-mt/agent-switcher.git && cd agent-switcher
npm ci && npm run build && npm run gui

# Common CLI commands (close the desktop client before switching; unsaved active accounts require --save-current or --discard-current)
ags save codex work      # Save the current login
ags add-relay team --url https://your-relay.example/v1 --key-stdin  # Add an encrypted Codex relay station
ags list                 # List saved accounts
ags status               # Inspect active status
ags use codex work       # Switch to a saved account
ags use agy work --allow-file-storage  # Opt in to storing long credentials in desktop & CLI private login files
ags rm codex work        # Preview removal scope (add --yes to apply, --logout to also sign out)

# Regression suite uses mock credentials; real Keychain integration tests are skipped by default
npm run lint && npm test && npm run test:ui
npm run screenshots      # Regenerate demo screenshots
npm run site:build       # Assemble GitHub Pages static bundle in out/site
npm run dist             # Build local DMG
```

Documentation index (Chinese): [Account Management](docs/account-management.md) · [Quota Refresh](docs/refresh-behavior.md) · [Session Import](docs/session-import.md) · [UI Design](docs/ui-design.md) · [In-App Updates](docs/app-updates.md) · [Releasing](docs/releasing.md) · [Package Size](docs/package-size.md) · [Screenshots](docs/images/README.md) · [GPL-3.0 License](LICENSE) · [AI & TDM Notice](NOTICE)

</details>

---

## Beyond the Gate

<p>
  <img src="assets/gate-mark.png" width="24" align="absmiddle" alt="AGS Gate Mark" />
  <strong>Beneath that "AGI Gate", humans walk with agents and lift each other up — AgentSwitcher is only the prologue.</strong>
</p>

A **next-generation personal micro-relay** built around **private trust circles · zero wasted quota · mutual help** is counting down to launch.

<details>
<summary><strong>🔮 Open the Gate · Read the Endgame Teaser</strong></summary>

Today, lending an account to a friend still means exporting credentials, while idle subscription windows quietly expire overnight. In the endgame vision, **anyone can run a self-controlled personal micro-relay** (not a public commercial pool or account reseller, just private mutual aid among close friends and small teams):

- **Share capacity, never credentials**: When your account sits idle, your machine becomes a lightweight micro-relay node so teammates can draw on spare capacity without ever receiving passwords or raw JSON.
- **Private trust circle by default, switches in your hands**: Open only to friends and small teams you approve; who connects, how much they can use, and external shutoff switches stay on your machine and revocable at any time.
- **Zero wasted quota**: Teammates can lean on your spare window when rushing a deadline, and you can borrow theirs when you sprint — getting full value out of every subscription.

> Click **`Star`** at the top right and subscribe via **`Watch → Custom → Releases`** so you’ll see the gate open first.

</details>

<sub>Note: This teaser previews an upcoming standalone product for sharing your own machine's spare quota. AgentSwitcher manages local accounts and direct client switching to your existing Codex API endpoints, with no outbound sharing service.</sub>
