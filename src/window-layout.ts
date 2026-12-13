import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

export const { minimumWidth, defaultWidth } = require('../renderer/layout.js') as {
  minimumWidth: (sidebarWidth: number) => number;
  defaultWidth: number;
};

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
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 } };
  if (platform === 'win32') {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#172033', height: 43 },
    };
  }
  return {};
}
