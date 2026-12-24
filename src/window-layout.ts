import path from 'path';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { STORE_DIR } from './store';
import { atomicWrite, readJsonFile } from './utils';

export const { minimumWidth, defaultWidth } = require('../renderer/layout.js') as {
  minimumWidth: (sidebarWidth: number) => number;
  defaultWidth: number;
};

export interface WindowBounds { x: number; y: number; width: number; height: number }
export interface WorkAreaRect { x: number; y: number; width: number; height: number }

const WINDOW_BOUNDS_FILE = path.join(STORE_DIR, 'window-bounds.json');

function parseWindowBounds(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { x, y, width, height } = raw as Record<string, unknown>;
  if (![x, y, width, height].every(v => typeof v === 'number' && Number.isFinite(v))) return;
  if ((width as number) <= 0 || (height as number) <= 0) return;
  return {
    x: Math.round(x as number),
    y: Math.round(y as number),
    width: Math.round(width as number),
    height: Math.round(height as number),
  };
}

export function readWindowBounds(file = WINDOW_BOUNDS_FILE): WindowBounds | undefined {
  try { return parseWindowBounds(readJsonFile(file)); }
  catch { return undefined; }
}

export function saveWindowBounds(bounds: WindowBounds, file = WINDOW_BOUNDS_FILE): void {
  const clean = parseWindowBounds(bounds);
  if (!clean) return;
  try { atomicWrite(file, JSON.stringify(clean)); }
  catch { /* Window geometry persistence must never interrupt window lifecycle. */ }
}

export function resolveWindowBounds(options: {
  saved?: WindowBounds;
  displays: WorkAreaRect[];
  primaryWorkArea?: WorkAreaRect;
  minWidth: number;
  minHeight: number;
  defaultWidth: number;
  defaultHeight: number;
}): { width: number; height: number; x?: number; y?: number; center?: boolean } {
  const { saved, displays, primaryWorkArea, minWidth, minHeight, defaultWidth: fallbackWidth, defaultHeight: fallbackHeight } = options;
  const clean = parseWindowBounds(saved);
  if (!clean) return { width: fallbackWidth, height: fallbackHeight, center: true };
  const validDisplays = displays.filter(d => Number.isFinite(d.x) && Number.isFinite(d.y) && d.width > 0 && d.height > 0);
  let target: WorkAreaRect | undefined;
  let bestOverlap = 0;
  for (const d of validDisplays) {
    const overlapX = Math.min(clean.x + clean.width, d.x + d.width) - Math.max(clean.x, d.x);
    const overlapY = Math.min(clean.y + clean.height, d.y + d.height) - Math.max(clean.y, d.y);
    const titleVisible = clean.y >= d.y - 8 && clean.y <= d.y + d.height - 48;
    if (overlapX >= Math.min(100, clean.width) && overlapY > 0 && titleVisible && overlapX * overlapY > bestOverlap) {
      bestOverlap = overlapX * overlapY;
      target = d;
    }
  }
  const clampSize = (area?: WorkAreaRect) => ({
    width: Math.min(Math.max(minWidth, clean.width), area && area.width > 0 ? Math.max(minWidth, area.width) : Infinity),
    height: Math.min(Math.max(minHeight, clean.height), area && area.height > 0 ? Math.max(minHeight, area.height) : Infinity),
  });
  if (!target) {
    const sized = clampSize(primaryWorkArea ?? validDisplays[0]);
    return { ...sized, center: true };
  }
  const { width, height } = clampSize(target);
  const minVisibleX = Math.min(100, width);
  const x = Math.round(Math.max(target.x - width + minVisibleX, Math.min(clean.x, target.x + target.width - minVisibleX)));
  const y = Math.round(Math.max(target.y, Math.min(clean.y, Math.max(target.y, target.y + target.height - 48))));
  return { x, y, width, height };
}

// Keep three minimum-width cards visible using the renderer's responsive padding.
export function updateWindowSidebarLayout(window: BrowserWindow | null, collapsed: boolean, sidebarWidth: number) {
  if (typeof collapsed !== 'boolean' || !Number.isFinite(sidebarWidth)) throw new Error('无效的侧边栏尺寸');
  const width = collapsed ? 56 : Math.max(144, Math.min(184, Math.round(sidebarWidth)));
  const minWidth = minimumWidth(width);
  if (window && !window.isDestroyed()) {
    const [currentWidth, currentHeight] = window.getSize();
    window.setMinimumSize(minWidth, 620);
    if (currentWidth < minWidth || currentHeight < 620) window.setSize(Math.max(currentWidth, minWidth), Math.max(currentHeight, 620));
  }
  return { minWidth, minHeight: 620 };
}

export function initialWindowWidth(platform: NodeJS.Platform): number {
  return platform === 'win32' ? defaultWidth + 18 : defaultWidth;
}

export function initialWindowHeight(platform: NodeJS.Platform, workAreaHeight?: number): number {
  if (!Number.isFinite(workAreaHeight) || workAreaHeight! <= 0) return 700;
  const target = platform === 'win32' ? Math.round(workAreaHeight! * 0.62) : workAreaHeight! - 80;
  return Math.min(700, Math.max(620, target));
}

export function windowChromeOptions(platform: NodeJS.Platform): Partial<BrowserWindowConstructorOptions> {
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 14 } };
  if (platform === 'win32') {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#172033', height: 43 },
    };
  }
  return {};
}
