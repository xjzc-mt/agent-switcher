#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'out', 'site');

const STATIC_FILES = ['index.html', 'styles.css', 'app.js', 'install.sh', 'install.ps1', 'robots.txt'];

const SHARED_ASSETS = [
  ['packaging/app-icon.png', 'assets/app-icon.png'],
  ['assets/gate-mark.png', 'assets/gate-mark.png'],
  ['assets/wind-trace.svg', 'assets/wind-trace.svg'],
];

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function syncReleaseFallbackHtml(html, version) {
  if (!SEMVER_RE.test(version || '')) return html;
  const match = html.match(/data-release-version="([^"]+)"/);
  if (!match || match[1] === version) return html;
  const old = match[1];
  return html
    .replaceAll(`data-release-version="${old}"`, `data-release-version="${version}"`)
    .replaceAll(`/releases/download/v${old}/`, `/releases/download/v${version}/`)
    .replaceAll(`AgentSwitcher-${old}-`, `AgentSwitcher-${version}-`)
    .replaceAll(`AgentSwitcher-Setup-${old}-`, `AgentSwitcher-Setup-${version}-`)
    .replaceAll(`>v${old}<`, `>v${version}<`);
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version.trim() : '';
  } catch {
    return '';
  }
}

function buildSite(outDir = DEFAULT_OUT, releaseVersion = readPackageVersion()) {
  const imagesDir = path.join(ROOT, 'docs', 'images');
  const images = fs.readdirSync(imagesDir).filter(name => name.toLowerCase().endsWith('.png'));
  const files = [
    ...STATIC_FILES.map(name => [path.join('site', name), name]),
    ...SHARED_ASSETS,
    ...images.map(name => [path.join('docs', 'images', name), 'images/' + name]),
  ];
  const marker = path.join(outDir, '.nojekyll');
  const signature = 'AgentSwitcher Pages\n';
  fs.mkdirSync(outDir, { recursive: true });
  const invalidOutput = new Error('请选择空目录或已有的 AGS 官网构建目录，已有文件已保留');
  if (!fs.lstatSync(outDir).isDirectory()) throw invalidOutput;
  const dsStores = [];
  const topEntries = fs.readdirSync(outDir).filter(name => name !== '.DS_Store');
  if (fs.lstatSync(path.join(outDir, '.DS_Store'), { throwIfNoEntry: false })?.isFile()) {
    dsStores.push(path.join(outDir, '.DS_Store'));
  }
  if (topEntries.length) {
    const known = new Set(files.map(([, destination]) => destination).concat('.nojekyll'));
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile()) throw invalidOutput;
    for (const entry of fs.readdirSync(outDir, { recursive: true, withFileTypes: true })) {
      const fullPath = path.join(entry.parentPath, entry.name);
      const name = path.relative(outDir, fullPath).split(path.sep).join('/');
      if (entry.isDirectory() && (name === 'assets' || name === 'images')) continue;
      if (entry.isFile() && entry.name === '.DS_Store') {
        if (fullPath !== dsStores[0]) dsStores.push(fullPath);
        continue;
      }
      if (!entry.isFile() || !known.has(name)) throw invalidOutput;
    }
    // Previous builds used an empty Pages marker. Recognize their AGS landing page before replacing it.
    const contents = fs.readFileSync(marker, 'utf8');
    if (contents !== signature) {
      const index = path.join(outDir, 'index.html');
      if (contents || !fs.existsSync(index) || !fs.readFileSync(index, 'utf8').includes('<title>AgentSwitcher · AGS')) throw invalidOutput;
    }
  } else if (fs.readdirSync(outDir).length && !dsStores.length) {
    throw invalidOutput;
  }
  for (const file of dsStores) fs.unlinkSync(file);
  fs.writeFileSync(marker, signature);
  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'images'), { recursive: true });
  for (const [srcRel, destRel] of files) {
    const srcPath = path.join(ROOT, srcRel);
    const destPath = path.join(outDir, destRel);
    if (destRel === 'index.html') {
      const html = fs.readFileSync(srcPath, 'utf8');
      fs.writeFileSync(destPath, syncReleaseFallbackHtml(html, releaseVersion));
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
  return outDir;
}

if (require.main === module) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_OUT;
  const built = buildSite(target);
  console.log(`Built GitHub Pages site -> ${path.relative(ROOT, built) || built}`);
}

module.exports = { buildSite, syncReleaseFallbackHtml, DEFAULT_OUT };
