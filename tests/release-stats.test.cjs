'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeReleases, formatReport } = require('../scripts/release-stats.cjs');

test('summarizeReleases filters drafts and retired 1.0.x tags, splits patch vs full downloads, and computes recent peak', () => {
  const fixture = [
    {
      tag_name: 'v0.1.11',
      draft: true,
      prerelease: false,
      published_at: '2026-12-22T09:00:00Z',
      assets: [{ name: 'AgentSwitcher-Patch-0.1.11-arm64.zip', download_count: 99 }],
    },
    {
      tag_name: 'v0.1.10',
      draft: false,
      prerelease: false,
      published_at: '2026-12-19T15:54:34Z',
      assets: [
        { name: 'AgentSwitcher-0.1.10-arm64.dmg', download_count: 7 },
        { name: 'AgentSwitcher-0.1.10-x64.dmg', download_count: 2 },
        { name: 'AgentSwitcher-Setup-0.1.10-x64.exe', download_count: 8 },
        { name: 'AgentSwitcher-Patch-0.1.10-arm64.zip', download_count: 7 },
        { name: 'AgentSwitcher-Patch-0.1.10-arm64.zip.signed.json', download_count: 9 },
        { name: 'AgentSwitcher-Patch-0.1.10-win-x64.zip', download_count: 4 },
        { name: 'AgentSwitcher-Patch-0.1.10-win-x64.zip.signed.json', download_count: 5 },
        { name: 'AgentSwitcher-Patch-0.1.10-x64.zip', download_count: 1 },
        { name: 'AgentSwitcher-Patch-0.1.10-x64.zip.signed.json', download_count: 2 },
      ],
    },
    {
      tag_name: 'v0.1.8',
      draft: false,
      prerelease: false,
      published_at: '2026-12-16T10:49:51Z',
      assets: [
        { name: 'AgentSwitcher-0.1.8-arm64.dmg', download_count: 4 },
        { name: 'AgentSwitcher-0.1.8-x64.dmg', download_count: 3 },
        { name: 'AgentSwitcher-Setup-0.1.8-x64.exe', download_count: 6 },
        { name: 'AgentSwitcher-Patch-0.1.8-arm64.zip', download_count: 7 },
        { name: 'AgentSwitcher-Patch-0.1.8-win-x64.zip', download_count: 4 },
        { name: 'AgentSwitcher-Patch-0.1.8-x64.zip', download_count: 3 },
      ],
    },
    {
      tag_name: 'v0.1.4',
      draft: false,
      prerelease: false,
      published_at: '2026-12-09T03:38:45Z',
      assets: [
        { name: 'AgentSwitcher-0.1.4-arm64.dmg', download_count: 3 },
        { name: 'AgentSwitcher-Setup-0.1.4-x64.exe', download_count: 1 },
      ],
    },
    {
      tag_name: 'v1.0.1',
      draft: false,
      prerelease: true,
      published_at: '2026-11-20T00:00:00Z',
      assets: [{ name: 'AgentSwitcher-1.0.1-arm64.dmg', download_count: 50 }],
    },
  ];

  const summary = summarizeReleases(fixture);
  assert.equal(summary.releases.length, 3);
  assert.equal(summary.latest.tag, 'v0.1.10');
  assert.deepEqual(summary.latest.patch, { macArm64: 7, macX64: 1, winX64: 4, total: 12 });
  assert.deepEqual(summary.latest.patchManifest, { macArm64: 9, macX64: 2, winX64: 5, total: 16 });
  assert.deepEqual(summary.latest.full, { macArm64: 7, macX64: 2, winX64: 8, total: 17 });
  assert.deepEqual(summary.peakRecentPatch, { tag: 'v0.1.8', macArm64: 7, macX64: 3, winX64: 4, total: 14 });
  assert.equal(summary.releases[2].hasPatchAssets, false);
  assert.deepEqual(summary.cumulativeFull, { macArm64: 14, macX64: 5, winX64: 15, total: 34 });

  const report = formatReport(
    summary,
    { views: { count: 33, uniques: 14 }, clones: { count: 245, uniques: 80 } },
    Date.parse('2026-12-22T09:00:00Z'),
  );
  assert.match(report, /当前最新版: v0\.1\.10/);
  assert.match(report, /本版增量包下载 \(Patch \.zip\):\s+12 次/);
  assert.match(report, /近 3 版增量包最高下载 \(v0\.1\.8\): 14 次/);
  assert.match(report, /页面浏览 33 次（uniques 14） · Git 克隆 245 次（uniques 80）/);
  assert.doesNotMatch(report, /台|活跃机器|每台每版|24h|构建矩阵/);
  assert.match(report, /v0\.1\.4 .* —/);
});
