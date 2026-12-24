'use strict';

const { execFileSync } = require('node:child_process');

const DEFAULT_REPO = 'xjzc-mt/agent-switcher';
const RETIRED_TAGS = new Set(['v1.0.0', 'v1.0.1', '1.0.0', '1.0.1']);

function assetMap(assets) {
  const map = new Map();
  for (const item of Array.isArray(assets) ? assets : []) {
    if (item && typeof item.name === 'string' && Number.isFinite(item.download_count)) {
      map.set(item.name, item.download_count);
    }
  }
  return map;
}

function summarizeRelease(release) {
  const tag = String(release?.tag_name || '');
  const version = tag.replace(/^v/, '');
  const counts = assetMap(release?.assets);
  const get = name => counts.get(name) || 0;

  const patch = {
    macArm64: get(`AgentSwitcher-Patch-${version}-arm64.zip`),
    macX64: get(`AgentSwitcher-Patch-${version}-x64.zip`),
    winX64: get(`AgentSwitcher-Patch-${version}-win-x64.zip`),
  };
  patch.total = patch.macArm64 + patch.macX64 + patch.winX64;

  const patchManifest = {
    macArm64: get(`AgentSwitcher-Patch-${version}-arm64.zip.signed.json`),
    macX64: get(`AgentSwitcher-Patch-${version}-x64.zip.signed.json`),
    winX64: get(`AgentSwitcher-Patch-${version}-win-x64.zip.signed.json`),
  };
  patchManifest.total = patchManifest.macArm64 + patchManifest.macX64 + patchManifest.winX64;

  const full = {
    macArm64: get(`AgentSwitcher-${version}-arm64.dmg`),
    macX64: get(`AgentSwitcher-${version}-x64.dmg`),
    winX64: get(`AgentSwitcher-Setup-${version}-x64.exe`),
  };
  full.total = full.macArm64 + full.macX64 + full.winX64;

  const hasPatchAssets = [...counts.keys()].some(name => name.startsWith(`AgentSwitcher-Patch-${version}-`));

  return {
    tag,
    version,
    publishedAt: typeof release?.published_at === 'string' ? release.published_at : '',
    prerelease: !!release?.prerelease,
    draft: !!release?.draft,
    hasPatchAssets,
    patch,
    patchManifest,
    full,
  };
}

function summarizeReleases(releases, options = {}) {
  const includeAll = !!options.includeAll;
  const rows = (Array.isArray(releases) ? releases : [])
    .filter(r => r && !r.draft && (includeAll || (!r.prerelease && !RETIRED_TAGS.has(String(r.tag_name || '')))))
    .map(summarizeRelease);

  const patchRows = rows.filter(r => r.hasPatchAssets);
  const recentPatchWindow = patchRows.slice(0, 3);
  const peakPatchRow = recentPatchWindow.reduce((best, cur) => (!best || cur.patch.total > best.patch.total ? cur : best), null);
  const cumulativeFull = rows.reduce(
    (acc, r) => ({
      macArm64: acc.macArm64 + r.full.macArm64,
      macX64: acc.macX64 + r.full.macX64,
      winX64: acc.winX64 + r.full.winX64,
      total: acc.total + r.full.total,
    }),
    { macArm64: 0, macX64: 0, winX64: 0, total: 0 },
  );

  return {
    latest: rows[0] || null,
    peakRecentPatch: peakPatchRow ? { tag: peakPatchRow.tag, ...peakPatchRow.patch } : null,
    cumulativeFull,
    releases: typeof options.limit === 'number' && options.limit > 0 ? rows.slice(0, options.limit) : rows,
  };
}

function pad(value, width, right = false) {
  const text = String(value);
  const gap = Math.max(0, width - text.length);
  return right ? ' '.repeat(gap) + text : text + ' '.repeat(gap);
}

function formatAgeDays(iso, nowMs = Date.now()) {
  if (!iso) return '未知';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(0, 10);
  const days = Math.max(0, (nowMs - ts) / (24 * 3600 * 1000));
  return days < 1 ? `${Math.max(1, Math.round(days * 24))}h` : `${days.toFixed(1)}d`;
}

function pct(part, total) {
  return total > 0 ? `${Math.round((part / total) * 100)}%` : '0%';
}

function formatReport(summary, traffic, nowMs = Date.now()) {
  const lines = [];
  lines.push('=== AgentSwitcher Release 下载与仓库流量统计（GitHub 公开计数，桌面端零遥测） ===');
  lines.push('');

  const ref = summary.peakRecentPatch || summary.latest?.patch;
  if (summary.latest) {
    const latest = summary.latest;
    lines.push(`当前最新版: ${latest.tag}（已发布 ${formatAgeDays(latest.publishedAt, nowMs)}）`);
    if (latest.hasPatchAssets) {
      lines.push(
        `  ├─ 本版增量包下载 (Patch .zip):    ${latest.patch.total} 次` +
        ` [mac-arm64: ${latest.patch.macArm64}, win-x64: ${latest.patch.winX64}, mac-x64: ${latest.patch.macX64}]` +
        `（签名清单下载 ${latest.patchManifest.total} 次）`,
      );
    }
    lines.push(
      `  └─ 本版全量安装包下载 (DMG/EXE):   ${latest.full.total} 次` +
      ` [mac-arm64: ${latest.full.macArm64}, win-x64: ${latest.full.winX64}, mac-x64: ${latest.full.macX64}]`,
    );
  }
  if (summary.peakRecentPatch && ref && ref.total > 0) {
    lines.push(
      `近 3 版增量包最高下载 (${summary.peakRecentPatch.tag}): ${ref.total} 次` +
      `（mac-arm64 ${pct(ref.macArm64, ref.total)} · win-x64 ${pct(ref.winX64, ref.total)} · mac-x64 ${pct(ref.macX64, ref.total)}）`,
    );
  }
  lines.push(
    `历史全量安装包累计下载: ${summary.cumulativeFull.total} 次` +
    ` [mac-arm64: ${summary.cumulativeFull.macArm64}, win-x64: ${summary.cumulativeFull.winX64}, mac-x64: ${summary.cumulativeFull.macX64}]`,
  );
  if (traffic?.views) {
    lines.push(
      `GitHub 仓库近 14 天流量: 页面浏览 ${traffic.views.count} 次（uniques ${traffic.views.uniques}）` +
      (traffic.clones ? ` · Git 克隆 ${traffic.clones.count} 次（uniques ${traffic.clones.uniques}）` : ''),
    );
  }

  lines.push('');
  lines.push('版本下载明细（均为 GitHub Release 附件 download_count 原始下载次数，不含设备去重或安装成功状态）：');
  lines.push(
    `${pad('版本', 9)} ${pad('发布日期', 11)} ${pad('发布时长', 8)} | ` +
    `${pad('增量包合计', 13, true)} ${pad('arm64', 6, true)} ${pad('win64', 6, true)} ${pad('x64', 5, true)} | ` +
    `${pad('全量包合计', 10, true)} ${pad('arm64', 6, true)} ${pad('win64', 6, true)} ${pad('x64', 5, true)}`,
  );
  lines.push('-'.repeat(98));
  for (const r of summary.releases) {
    const date = r.publishedAt ? r.publishedAt.slice(0, 10) : '—';
    const age = formatAgeDays(r.publishedAt, nowMs);
    const pTotal = r.hasPatchAssets ? String(r.patch.total) : '—';
    const pArm = r.hasPatchAssets ? String(r.patch.macArm64) : '—';
    const pWin = r.hasPatchAssets ? String(r.patch.winX64) : '—';
    const pX64 = r.hasPatchAssets ? String(r.patch.macX64) : '—';
    lines.push(
      `${pad(r.tag, 9)} ${pad(date, 11)} ${pad(age, 8)} | ` +
      `${pad(pTotal, 13, true)} ${pad(pArm, 6, true)} ${pad(pWin, 6, true)} ${pad(pX64, 5, true)} | ` +
      `${pad(r.full.total, 10, true)} ${pad(r.full.macArm64, 6, true)} ${pad(r.full.winX64, 6, true)} ${pad(r.full.macX64, 5, true)}`,
    );
  }
  lines.push('');
  lines.push('注: 桌面端保持 100% 零遥测；以上计数仅反映 GitHub 附件下载次数，不代表去重设备数或实际安装完成数。');
  return lines.join('\n');
}

function ghJson(endpoint) {
  const out = execFileSync('gh', ['api', endpoint], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out);
}

async function fetchStatsData(repo = DEFAULT_REPO) {
  try {
    const releases = ghJson(`repos/${repo}/releases?per_page=50`);
    let views = null;
    let clones = null;
    try { views = ghJson(`repos/${repo}/traffic/views`); } catch { /* Optional maintainer scope. */ }
    try { clones = ghJson(`repos/${repo}/traffic/clones`); } catch { /* Optional maintainer scope. */ }
    return { releases, traffic: views || clones ? { views, clones } : null };
  } catch {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=50`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ags-release-stats' },
    });
    if (!res.ok) throw new Error(`无法读取 GitHub Releases（HTTP ${res.status}），请确认已登录 gh auth login`);
    return { releases: await res.json(), traffic: null };
  }
}

async function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const includeAll = argv.includes('--all');
  const limitIdx = argv.indexOf('--limit');
  const limit = limitIdx >= 0 ? Number.parseInt(argv[limitIdx + 1], 10) : 0;
  const repoIdx = argv.indexOf('--repo');
  const repo = repoIdx >= 0 && argv[repoIdx + 1] ? argv[repoIdx + 1] : DEFAULT_REPO;

  const { releases, traffic } = await fetchStatsData(repo);
  const summary = summarizeReleases(releases, { includeAll, limit });
  if (json) {
    console.log(JSON.stringify({ ...summary, traffic }, null, 2));
    return;
  }
  console.log(formatReport(summary, traffic));
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[stats] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { summarizeRelease, summarizeReleases, formatReport };
