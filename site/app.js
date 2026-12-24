(() => {
  const STORAGE_KEY = 'ags-site-lang';
  const REPO_API_LATEST = 'https://api.github.com/repos/xjzc-mt/agent-switcher/releases/latest';
  const RELEASES_URL = 'https://github.com/xjzc-mt/agent-switcher/releases';

  const OS_COMMANDS = {
    mac: {
      prompt: '$',
      cmd: 'curl -fsSL https://xjzc-mt.github.io/agent-switcher/install.sh | bash',
      hintKey: 'hero.dockHintMac',
    },
    win: {
      prompt: 'PS>',
      cmd: 'irm https://xjzc-mt.github.io/agent-switcher/install.ps1 | iex',
      hintKey: 'hero.dockHintWin',
    },
  };

  const STAGE_VIEWS = {
    cards: {
      file: '01-codex-cards.png',
      captionKey: 'stage.capCards',
      altKey: 'stage.altCards',
    },
    agy: {
      file: '03-antigravity.png',
      captionKey: 'stage.capAgy',
      altKey: 'stage.altAgy',
    },
    add: {
      file: '04-add-account.png',
      captionKey: 'stage.capAdd',
      altKey: 'stage.altAdd',
    },
    settings: {
      file: '08-settings.png',
      captionKey: 'stage.capSettings',
      altKey: 'stage.altSettings',
    },
  };

  // Captions and feedback first shown after interaction. Static Chinese copy lives in the HTML.
  const chinese = {
    'common.copied': '已复制',
    'hero.dockHintWin': '自动校验签名清单并静默安装，安装后可后台静默更新',
    'stage.capAgy': '以 Gemini 为主额度并独立展示 Claude / GPT 模型组，缺失值如实显示「—」。',
    'stage.capAdd': '通过官方浏览器独立授权或直接拖入备份、粘贴 Refresh Token，不挤掉当前主号。',
    'stage.capSettings': '切换重置时间格式与无痕登录偏好、导出脱敏故障报告，或在后台静默下载增量更新。',
    'stage.altAgy': 'Antigravity：当前与备用账号的模型组额度',
    'stage.altAdd': '添加账号：官方浏览器独立登录与多格式导入',
    'stage.altSettings': '设置：紧凑的偏好、清理辅助与应用更新',
    'w1.cap2': 'Gemini 与 Claude / GPT 模型组独立分列；刷新遇到限流或断网时直出原因并保留上次额度。',
    'w2.cap2': '独立无痕授权不打断当前客户端登录；Windows 会自动复制登录链接供你粘贴到无痕窗口。',
    'w3.cap2': '移除前先摊开核对账号目录，退出客户端登录默认不勾选，由你主动决定。',
    'install.choose': '请选择与系统和处理器匹配的安装包。',
    'meta.title': document.title,
    'meta.desc': document.querySelector('meta[name="description"]')?.content,
    'stage.altCards': document.getElementById('stageImage')?.alt,
  };
  for (const element of document.querySelectorAll('[data-i18n]')) {
    chinese[element.dataset.i18n] = [...element.childNodes].map(node => {
      if (node.nodeName === 'STRONG') return '**' + node.textContent + '**';
      if (node.nodeName === 'CODE') return '`' + node.textContent + '`';
      return node.textContent;
    }).join('').trim();
  }
  const english = {
    'meta.title': 'AgentSwitcher · AGS — Multi-Account & Quota Manager for AI Coding Agents',
    'meta.desc':
      'Manage personal accounts, team seats, Codex API keys, and teammate-authorized standby Codex & Antigravity environments in one desktop window on macOS and Windows. Compare quotas, balances, and throughput at a glance and switch safely — zero backend, local AES-256-GCM encryption.',
    'nav.workflows': 'Workflows',
    'nav.security': 'Security & Support',
    'nav.install': 'Install',
    'nav.faq': 'FAQ',
    'nav.gate': 'Beyond the Gate',
    'common.zoom': 'Zoom image',
    'common.copy': 'Copy',
    'common.copied': 'Copied',
    'hero.motto': 'Side by side with your agents, walking together toward the AGI gate.',
    'hero.compat': 'macOS 13+ & Windows x64 · Codex · Antigravity · Claude API',
    'hero.title': 'See remaining AI agent quotas at a glance, switch in one click',
    'hero.lead':
      'Stop logging in and out to guess which account still has room. Keep personal accounts, team seats, Codex API keys, and teammate-authorized standby Codex and Antigravity environments in one desktop window — compare quotas, balances, and throughput clearly, marquee-select or drag to reorder groups, and switch without losing chat history or overwriting an unsaved login.',
    'hero.dockHintMac': 'Auto-detects Apple Silicon / Intel, verifies the signed manifest, and enables silent updates',
    'hero.dockHintWin': 'Verifies the signed manifest, installs silently, and enables silent background updates',
    'hero.copyCmd': 'Copy install command',
    'hero.directLabel': 'Or download directly:',
    'hero.dlMacArm': 'Apple Silicon (.dmg)',
    'hero.dlMacIntel': 'Intel (.dmg)',
    'hero.dlWin': 'Windows x64 (.exe)',
    'hero.download': 'More install & verify options',
    'hero.fact1': 'Zero desktop telemetry · No backend',
    'hero.fact2': 'Local AES-256-GCM encryption',
    'hero.fact3': 'GPL-3.0 open source',
    'stage.tabCards': 'Codex Cards',
    'stage.tabAgy': 'Antigravity Groups',
    'stage.tabAdd': 'Add & Import',
    'stage.tabSettings': 'Settings & Updates',
    'stage.capCards':
      'Active item pinned on top, standby items grouped by plan and sorted by usable quota — drag groups to reorder, filter by type, or launch the client in one click.',
    'stage.capAgy':
      'Gemini leads as primary quota alongside independent Claude / GPT model groups; missing values stay "—".',
    'stage.capAdd':
      'Sign in through an isolated browser flow or drop backups / paste Refresh Tokens without signing out your active client.',
    'stage.capSettings':
      'Switch reset time format and private sign-in preferences, export redacted fault reports, or apply silent incremental updates.',
    'stage.altCards': 'Codex overview: active account, plan groups, and backup quotas',
    'stage.altAgy': 'Antigravity active and backup accounts with model group quotas',
    'stage.altAdd': 'Add account: isolated official browser sign-in and multi-format import',
    'stage.altSettings': 'Settings: compact preferences, cleanup helper, and app updates',
    'stage.demoNote': 'Real desktop captures using mock data (no real credentials)',
    'workflows.title': 'Built to remove the three biggest multi-account headaches',
    'workflows.subtitle':
      'From checking quotas and importing tokens to migrating machines — every step keeps your coding flow intact.',
    'w1.pain': '"Hit a rate limit mid-task and had to log in and out just to see which account still had quota?"',
    'w1.title': 'Check quotas without guessing — see exact error causes',
    'w1.desc':
      'Keep your active item pinned on top and sort standby entries by plan and usable quota with drag-to-reorder groups, custom minute auto-refresh, and compact Row view. Codex separates 5h / 7d windows and Credits and manages official & third-party Codex and Claude Code API endpoints natively with zero local proxy — checking balance or unlimited-token spend on manual refresh alongside local throughput and cache stats; Antigravity leads with Gemini while keeping Claude / GPT groups independent. Errors show clear reasons including official outages; on macOS, switch straight from the menu bar popover.',
    'w1.tab1': 'Compact Row View',
    'w1.tab2': 'Antigravity Hierarchy',
    'w1.cap1': 'Tightly aligned single-row table built for comparing many accounts across 5h / 7d windows and reset timers.',
    'w1.cap2': 'Gemini and Claude / GPT quotas stay independent; rate limits or network blips show clear reasons and keep last values.',
    'w2.pain': '"Adding a work account or importing an authorized backup — worried about knocking out your main session?"',
    'w2.title': 'Add accounts without signing out, or drop files & tokens right in',
    'w2.desc':
      'Add accounts back-to-back via isolated official browser authorization while your current client stays logged in; for Codex and Claude Code, you can also store encrypted API endpoints in the API tab, pick visible models or map 4 model slots, and manually check connectivity and balance. Drop `.ags` backups or `.zip` / `.json` files anywhere in the main window, or paste one or many official Refresh Tokens to preview, rename, and deduplicate by identity.',
    'w2.tab1': 'Batch Import Preview',
    'w2.tab2': 'Isolated Browser Login',
    'w2.cap1': 'Review every entry before import: select, rename, spot duplicates, and refresh newer credentials in place.',
    'w2.cap2': 'Private sign-in keeps your current client intact; Windows copies the sign-in link for your private browser window.',
    'w3.pain': '"Switching machines without missing accounts — or removing one without wiping chat history?"',
    'w3.title': 'Encrypted migration and explicit removal scope',
    'w3.desc':
      'Marquee-select cards, click Manage to pick entries, or export all platforms at once from Settings — defaulting to password-protected `.ags` encrypted backups with optional passwordless `.zip` or Refresh Token-only `.txt` exports for clean macOS ↔ Windows migration. Removing an entry always previews the exact scope first — by default, your official client login, chat history, and project configs remain untouched.',
    'w3.tab1': 'Encrypted .ags Backup',
    'w3.tab2': 'Safe Removal Scope',
    'w3.cap1': 'Password-derived encryption protects exported `.ags` backups during local archival or machine migration.',
    'w3.cap2': 'Inspect the target account before deletion; signing out of the official client is opt-in and off by default.',
    'security.title': 'Clear security boundaries before you trust any credential tool',
    'security.subtitle':
      'No custom cloud backend and no black boxes — every credential operation and network boundary is open to audit on GitHub.',
    'security.pillarsTitle': 'Desktop security facts',
    'security.p1Title': 'Zero backend, zero desktop telemetry',
    'security.p1Desc':
      'The desktop app contains no analytics SDK or telemetry reporting. Official sign-in only allows OpenAI and Google domains; user-added Codex / Claude Code API endpoints are probed for connectivity and balance only on explicit manual refresh with zero background polling, and updates verify Ed25519 signatures directly against GitHub Releases.',
    'security.p2Title': 'Local AES-256-GCM encryption',
    'security.p2Desc':
      'Stored credentials are encrypted with `AES-256-GCM`, with master keys protected by macOS Keychain or Windows DPAPI for the current user. Exported `.ags` backups use a separate password.',
    'security.p3Title': 'No silent overwrites or workspace side effects',
    'security.p3Desc':
      'Unsaved active logins trigger a protection prompt before switching. Switching swaps login credentials only — never touching chat history, project settings, or switching accounts behind your back.',
    'security.p4Title': 'GPL-3.0 open source & redacted diagnostics',
    'security.p4Desc':
      'Only store credentials you own or have authorization to use under each platform’s Terms of Service. Export redacted diagnostic reports from Settings when troubleshooting, or run straight from source to audit every line.',
    'support.title': 'Supported platforms & requirements',
    'support.colPlatform': 'Platform',
    'support.colStatus': 'OS Support',
    'support.colDetail': 'Capabilities & requirements',
    'support.bothOs': 'macOS · Win',
    'support.codexDesc':
      'Supports isolated sign-in, `auth.json` switching, 5h / 7d quotas, Credits, and **direct Codex API management** (native config switching with zero local proxy, manual balance checks across major providers, local throughput / cache stats, visible model selection, and one-click recovery from broken user configs; official accounts require Codex CLI; Keychain-only logins unsupported).',
    'support.agyDesc':
      'Save, import, and switch personal Google accounts on macOS and Windows with just the Antigravity 2.x desktop app; model-group quotas and isolated browser sign-in require official `agy` 1.5.9+ (enterprise auth unverified).',
    'support.claudeDesc':
      'Supports **direct Claude Code API management**: lossless `~/.claude/settings.json` sync, explicit 4-slot Main + Haiku / Sonnet / Opus model mapping, manual balance checks across major providers, and local throughput / cache stats (official OAuth sign-in unsupported).',
    'support.updateTitle': 'Silent incremental in-app updates',
    'support.updateDesc':
      'Once installed on macOS or Windows x64, routine releases download silently in the background as compact sub-1 MB signed patches — one click in Settings restarts into the latest version.',
    'install.title': 'Install in 30 seconds',
    'install.subtitle':
      'Run the one-line command to auto-verify signatures and install, or grab a direct installer below — future updates happen silently inside the app.',
    'install.tabMac': 'macOS (13+)',
    'install.tabWin': 'Windows (x64)',
    'install.macOneLineTitle': 'Option 1: One-line Terminal install (Recommended)',
    'install.macOneLineSub': 'Auto-detects Apple Silicon / Intel, verifies the signed manifest, and installs to /Applications',
    'install.winOneLineTitle': 'Option 1: PowerShell one-line install (Recommended)',
    'install.winOneLineSub': 'Verifies the signed manifest, installs silently, and creates Start Menu & Desktop shortcuts',
    'install.manualTitle': 'Option 2: Direct installer download',
    'install.macManualSub': 'Open the DMG and drag AgentSwitcher into Applications',
    'install.winManualSub': 'Download and run the Windows 10 / 11 (x64) setup executable',
    'install.choose': 'Choose the installer matching your operating system and processor.',
    'install.btnMacArm': 'macOS · Apple Silicon',
    'install.btnMacIntel': 'macOS · Intel',
    'install.btnWin': 'Download Windows x64 Installer (.exe)',
    'install.gatekeeperTitle': 'Manual DMG says the developer cannot be verified?',
    'install.gatekeeperDesc':
      'Mac builds use ad-hoc signing (not yet Apple notarized). The terminal command above verifies the signed manifest automatically; if dragging a DMG manually, check SHA-256 below and click Open Anyway in System Settings → Privacy & Security.',
    'install.verifyMacLabel': 'Verify download against release SHA256SUMS',
    'install.winNoticeTitle': 'Windows SmartScreen says it protected your PC?',
    'install.winNoticeDesc':
      'Open-source releases do not yet carry a paid Authenticode certificate. The PowerShell command verifies the official Ed25519 manifest automatically; when running the EXE manually, check SHA-256 below and choose More info → Run anyway.',
    'install.verifyWinLabel': 'Verify download against release SHA256SUMS',
    'install.upgradeTip': 'Already installed? Open Settings → App & Updates for one-click upgrades while keeping all accounts.',
    'install.allReleases': 'All releases & release notes',
    'install.cliSummary': 'Developers: Run from source & `ags` CLI',
    'install.cliSummaryHint': 'Requires Node.js 22.12+ · Expand',
    'install.sourceLabel': 'Clone and launch the desktop app',
    'install.cliLabel': 'Common `ags` commands (run `npm link` after build)',
    'faq.title': 'Quick answers before you install',
    'faq.subtitle': 'Straight answers to the most common questions from first-time users.',
    'faq.q1': 'Will switching accounts erase my chat history or project settings?',
    'faq.a1':
      'No. AGS only swaps the official client login credentials and never touches chat history, workspace settings, or project files. If your current login is unsaved, AGS prompts you before switching so nothing is overwritten silently.',
    'faq.q2': 'Can I use Antigravity with only the desktop app installed (no agy CLI)?',
    'faq.a2':
      'Yes. With just the Antigravity 2.x desktop app on macOS or Windows, you can save, import, and switch personal Google accounts. To view live Gemini / Claude / GPT model-group quotas or use isolated browser login, install official `agy` 1.5.9+ via the in-app guide.',
    'faq.q3': 'How do I move my saved accounts to a new computer?',
    'faq.a3':
      'Marquee-select cards, click Manage in the toolbar, or export all platforms at once from Settings — defaulting to a password-protected `.ags` backup, with optional passwordless `.zip` or Refresh Token-only `.txt` export. Drop the archive anywhere in the main window on your new machine to preview and restore seamlessly across macOS and Windows.',
    'faq.q4': 'Do the desktop app or this website collect any of my data?',
    'faq.a4':
      'The desktop app has **zero telemetry and no custom backend** — it only talks to official auth endpoints and GitHub Releases. This static landing page uses cookie-free, open-source Umami analytics solely to count anonymous page views and installer clicks, with zero personal or account data collected.',
    'gate.title': 'Beyond the Gate',
    'gate.lead':
      'Beneath the AGI Gate, humans and agents walk together — AgentSwitcher is only the prologue.',
    'gate.teaser':
      'A next-generation personal micro-relay built around private trust circles, zero wasted quota, and mutual help is counting down to launch.',
    'gate.summary': 'Open the gate · Read the endgame teaser',
    'gate.story':
      'Today, lending an account to a teammate still means exporting credentials while idle subscription windows quietly expire overnight. In the next chapter, anyone can run a self-controlled personal micro-relay — never a commercial pool or reseller, just private mutual aid for close friends and small teams:',
    'gate.b1':
      '**Share capacity, never credentials**: When your quota sits idle, your machine acts as a lightweight relay so trusted teammates can borrow capacity without receiving passwords or raw JSON tokens.',
    'gate.b2':
      '**Private by default, fully under your switch**: Open only to your chosen circle; who connects, how much they can use, and external kill switches stay on your machine and revocable anytime.',
    'gate.b3':
      '**Zero wasted subscription windows**: Teammates lean on your spare window when sprinting, and you can draw on theirs when you need a boost.',
    'gate.cta': 'Star on GitHub & Watch Releases',
    'gate.footnote':
      'This teaser previews an upcoming standalone product for sharing spare machine capacity. AgentSwitcher manages accounts and direct client switching to existing API endpoints locally.',
    'footer.license': 'GPL-3.0 License',
    'footer.privacy': 'Zero desktop telemetry · Cookie-free anonymous website analytics (Umami)',
    'footer.docs': 'Account Management Docs',
  };

  let currentLang = 'zh';
  let currentOS = 'mac';
  let currentStageKey = 'cards';
  let lastTriggerEl = null;

  function trackEvent(name, data) {
    try {
      if (typeof window !== 'undefined' && window.umami && typeof window.umami.track === 'function') {
        window.umami.track(name, data);
      }
    } catch {
      // Ignore analytics failures when blocked by privacy extensions.
    }
  }

  function renderRichText(element, text) {
    element.textContent = '';
    const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
    let lastIndex = 0;
    let match;

    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) {
        element.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        element.appendChild(strong);
      } else {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        element.appendChild(code);
      }
      lastIndex = pattern.lastIndex;
    }

    if (lastIndex < text.length) {
      element.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function t(key) {
    return (currentLang === 'en' ? english[key] : chinese[key]) || '';
  }

  function detectInitialLang() {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('lang');
    if (fromQuery === 'en' || fromQuery === 'zh') {
      return fromQuery;
    }
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'en' || saved === 'zh') {
        return saved;
      }
    } catch {
      // Ignore storage access errors in restricted browsers.
    }
    return 'zh';
  }

  function detectInitialOS() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const hint = (nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '').toLowerCase();
    return hint.includes('win') ? 'win' : 'mac';
  }

  function applyOS(os, fromUser = false) {
    currentOS = os === 'win' ? 'win' : 'mac';
    const spec = OS_COMMANDS[currentOS];

    document.querySelectorAll('[data-os-target]').forEach((btn) => {
      const active = btn.dataset.osTarget === currentOS;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    document.querySelectorAll('[data-os-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.osPane !== currentOS;
    });

    document.querySelectorAll('[data-os-only]').forEach((el) => {
      const unavailable = el.dataset.unavailable === 'true';
      el.hidden = unavailable || el.dataset.osOnly !== currentOS;
    });

    const promptEl = document.getElementById('heroCmdPrompt');
    const codeEl = document.getElementById('heroCmdCode');
    const copyBtn = document.getElementById('heroCopyBtn');
    const hintEl = document.getElementById('heroDockHint');
    if (promptEl) promptEl.textContent = spec.prompt;
    if (codeEl) codeEl.textContent = spec.cmd;
    if (copyBtn) copyBtn.setAttribute('data-copy', spec.cmd);
    if (hintEl) {
      hintEl.dataset.i18n = spec.hintKey;
      hintEl.textContent = t(spec.hintKey);
    }

    if (fromUser) {
      trackEvent('switch_os', { os: currentOS });
    }
  }

  function updateStage(stageKey) {
    const spec = STAGE_VIEWS[stageKey] || STAGE_VIEWS.cards;
    currentStageKey = stageKey in STAGE_VIEWS ? stageKey : 'cards';

    const img = document.getElementById('stageImage');
    const caption = document.getElementById('stageCaption');
    if (img) {
      img.src = `./images/${spec.file}`;
      img.alt = t(spec.altKey);
    }
    if (caption) {
      caption.textContent = t(spec.captionKey);
    }

    document.querySelectorAll('.stage-tab').forEach((btn) => {
      const active = btn.dataset.stage === currentStageKey;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  function updateStoryCaptions() {
    document.querySelectorAll('.story-row').forEach((row) => {
      const activeTab = row.querySelector('.pill-tab.is-active');
      const figcaption = row.querySelector('.story-media figcaption');
      if (activeTab && figcaption && activeTab.dataset.capKey) {
        const value = t(activeTab.dataset.capKey);
        if (value.includes('`') || value.includes('**')) {
          renderRichText(figcaption, value);
        } else {
          figcaption.textContent = value;
        }
      }
    });
  }

  function applyLanguage(lang, persist = true) {
    currentLang = lang === 'en' ? 'en' : 'zh';
    document.documentElement.lang = currentLang === 'en' ? 'en' : 'zh-CN';
    document.title = t('meta.title');

    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) {
      descMeta.setAttribute('content', t('meta.desc'));
    }

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (!key) return;
      const value = t(key);
      if (!value) return;
      if (value.includes('`') || value.includes('**')) {
        renderRichText(el, value);
      } else {
        el.textContent = value;
      }
    });

    document.querySelectorAll('.lang-btn').forEach((btn) => {
      const active = btn.dataset.lang === currentLang;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    applyOS(currentOS, false);
    updateStage(currentStageKey);
    updateStoryCaptions();

    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, currentLang);
      } catch {
        // Ignore storage errors.
      }
      const url = new URL(window.location.href);
      if (currentLang === 'en') {
        url.searchParams.set('lang', 'en');
      } else {
        url.searchParams.delete('lang');
      }
      window.history.replaceState(null, '', url.toString());
      trackEvent('switch_lang', { lang: currentLang });
    }
  }

  function openLightbox(src, alt, caption, triggerEl) {
    const lightbox = document.getElementById('lightbox');
    const img = document.getElementById('lightboxImg');
    const cap = document.getElementById('lightboxCaption');
    const closeBtn = document.getElementById('lightboxClose');
    if (!lightbox || !img || !cap) return;

    lastTriggerEl = triggerEl || document.activeElement;
    img.src = src;
    img.alt = alt || '';
    cap.textContent = caption || alt || '';
    lightbox.hidden = false;
    document.body.style.overflow = 'hidden';
    if (closeBtn) {
      closeBtn.focus();
    }
  }

  function closeLightbox() {
    const lightbox = document.getElementById('lightbox');
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    document.body.style.overflow = '';
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') {
      lastTriggerEl.focus();
    }
    lastTriggerEl = null;
  }

  async function copyText(text) {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    }
    return false;
  }

  function setReleaseLink(id, url, available, osOnly) {
    const link = document.getElementById(id);
    if (!link) return;
    if (available) {
      link.href = url;
      if (link.dataset) delete link.dataset.unavailable;
      link.hidden = osOnly ? currentOS !== osOnly : false;
    } else {
      if (link.dataset) link.dataset.unavailable = 'true';
      link.hidden = true;
    }
  }

  async function hydrateLatestRelease() {
    try {
      const res = await fetch(REPO_API_LATEST, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const data = await res.json();
      const tag = data?.tag_name;
      if (
        data?.draft !== false ||
        data.prerelease !== false ||
        typeof tag !== 'string' ||
        !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) ||
        data.html_url !== `${RELEASES_URL}/tag/${tag}` ||
        !Array.isArray(data.assets)
      ) {
        return;
      }
      const version = tag.replace(/^v/, '');
      if (version === '1.0.0' || version === '1.0.1') return;

      const specs = [
        { id: 'macArmDownload', heroId: 'heroMacArmLink', os: 'mac', name: `AgentSwitcher-${version}-arm64.dmg` },
        { id: 'macIntelDownload', heroId: 'heroMacIntelLink', os: 'mac', name: `AgentSwitcher-${version}-x64.dmg` },
        { id: 'windowsDownload', heroId: 'heroWinLink', os: 'win', name: `AgentSwitcher-Setup-${version}-x64.exe` },
      ];
      const matches = specs.map((item) => {
        const url = `${RELEASES_URL}/download/${tag}/${item.name}`;
        const uploaded = data.assets.some(
          (asset) =>
            asset?.name === item.name &&
            asset.browser_download_url === url &&
            asset.state === 'uploaded' &&
            Number.isSafeInteger(asset.size) &&
            asset.size > 0
        );
        return { ...item, url, uploaded };
      });

      if (!matches.some((item) => item.uploaded)) return;

      for (const item of matches) {
        setReleaseLink(item.id, item.url, item.uploaded, null);
        setReleaseLink(item.heroId, item.url, item.uploaded, item.os);
      }

      for (const id of ['heroReleaseTag', 'installVersionPill']) {
        const badge = document.getElementById(id);
        if (!badge) continue;
        badge.textContent = tag;
        badge.hidden = false;
      }

      const winHashCmd = `Get-FileHash .\\AgentSwitcher-Setup-${version}-x64.exe`;
      const winVerifyCode = document.getElementById('winVerifyCode');
      const winVerifyCopyBtn = document.getElementById('winVerifyCopyBtn');
      if (winVerifyCode) winVerifyCode.textContent = winHashCmd;
      if (winVerifyCopyBtn) winVerifyCopyBtn.setAttribute('data-copy', winHashCmd);

      const label = document.getElementById('releaseMeta');
      if (label) {
        label.dataset.i18n = 'install.choose';
        label.textContent = t('install.choose');
      }
    } catch {
      // Static build-time fallback links remain active offline or when GitHub API is rate-limited.
    }
  }

  function bindEvents() {
    document.querySelectorAll('.lang-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyLanguage(btn.dataset.lang || 'zh', true);
      });
    });

    document.querySelectorAll('[data-os-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyOS(btn.dataset.osTarget || 'mac', true);
      });
    });

    document.querySelectorAll('.stage-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const stage = btn.dataset.stage || 'cards';
        updateStage(stage);
        trackEvent('view_screenshot', { view: stage });
      });
    });

    document.querySelectorAll('.story-row').forEach((row) => {
      const img = row.querySelector('.story-media img');
      const caption = row.querySelector('.story-media figcaption');
      row.querySelectorAll('.pill-tab').forEach((tab) => {
        tab.addEventListener('click', () => {
          row.querySelectorAll('.pill-tab').forEach((item) => {
            const active = item === tab;
            item.classList.toggle('is-active', active);
            item.setAttribute('aria-selected', String(active));
          });
          if (img && tab.dataset.shot) {
            img.src = `./images/${tab.dataset.shot}`;
          }
          if (caption && tab.dataset.capKey) {
            const value = t(tab.dataset.capKey);
            if (value.includes('`') || value.includes('**')) {
              renderRichText(caption, value);
            } else {
              caption.textContent = value;
            }
            if (img) img.alt = caption.textContent;
          }
        });
      });
    });

    const stageImg = document.getElementById('stageImage');
    const stageZoomBtn = document.getElementById('stageZoomBtn');
    const openStageLightbox = (trigger) => {
      if (!stageImg) return;
      const cap = document.getElementById('stageCaption');
      openLightbox(stageImg.src, stageImg.alt, cap ? cap.textContent : '', trigger);
    };
    if (stageImg) {
      stageImg.addEventListener('click', () => openStageLightbox(stageImg));
    }
    if (stageZoomBtn) {
      stageZoomBtn.addEventListener('click', () => openStageLightbox(stageZoomBtn));
    }

    document.querySelectorAll('img[data-zoomable="true"]').forEach((img) => {
      img.addEventListener('click', () => {
        const fig = img.closest('figure');
        const cap = fig ? fig.querySelector('figcaption') : null;
        openLightbox(img.src, img.alt, cap ? cap.textContent : '', img);
      });
    });

    document.querySelectorAll('[data-close-lightbox="true"]').forEach((el) => {
      el.addEventListener('click', closeLightbox);
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeLightbox();
      }
    });

    document.querySelectorAll('.copy-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const text = btn.getAttribute('data-copy');
        if (!text) return;
        const originalKey = btn.getAttribute('data-i18n') || 'common.copy';
        try {
          const copied = await copyText(text);
          if (!copied) return;
          btn.classList.add('is-copied');
          btn.textContent = t('common.copied');
          window.setTimeout(() => {
            btn.classList.remove('is-copied');
            btn.textContent = t(originalKey);
          }, 1600);
          if (btn.dataset.trackCopy) {
            const source = btn.dataset.trackCopy;
            const os = source === 'hero' ? currentOS : source.endsWith('win') ? 'win' : 'mac';
            trackEvent('copy_install', { os, source: source === 'hero' ? 'hero' : 'install' });
          } else if (btn.dataset.trackCommand) {
            trackEvent('copy_command', { kind: btn.dataset.trackCommand });
          }
        } catch {
          // Clipboard may be unavailable in restricted contexts.
        }
      });
    });

    document.querySelectorAll('[data-track-download]').forEach((link) => {
      link.addEventListener('click', () => {
        const [target, source] = (link.dataset.trackDownload || '').split(':');
        if (target) {
          trackEvent('download_installer', { target, source: source || 'install' });
        }
      });
    });

    document.querySelectorAll('[data-track-github]').forEach((link) => {
      link.addEventListener('click', () => {
        trackEvent('click_github', { source: link.dataset.trackGithub || 'page' });
      });
    });

    document.querySelectorAll('details[data-track-details]').forEach((details) => {
      details.addEventListener('toggle', () => {
        if (details.open) {
          trackEvent('open_section', { section: details.dataset.trackDetails });
        }
      });
    });
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    currentOS = detectInitialOS();
    bindEvents();
    applyLanguage(detectInitialLang(), false);
    hydrateLatestRelease();
  }
})();
