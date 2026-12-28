import { Menu, dialog, type BrowserWindow } from 'electron';
import {
  isPaperStockId,
  resolvePaperChromeHex,
  type PaperStockId
} from '@cure/design-tokens/paper-stocks';

export interface SavedWindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

export interface WorkAreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolvedWindowBounds {
  width: number;
  height: number;
  x: number;
  y: number;
  isMaximized: boolean;
}

export const DEFAULT_WINDOW_WIDTH = 1380;
export const DEFAULT_WINDOW_HEIGHT = 880;
export const MIN_WINDOW_WIDTH = 720;
export const MIN_WINDOW_HEIGHT = 520;
export const MIN_VISIBLE_HEADER_WIDTH = 120;
export const MIN_VISIBLE_HEADER_HEIGHT = 80;
export const WIN32_MINIMIZED_SENTINEL = -16000;

const FALLBACK_WORK_AREA: WorkAreaRect = { x: 0, y: 0, width: 1920, height: 1080 };

function isFiniteCoord(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeWorkArea(area: WorkAreaRect | undefined | null): WorkAreaRect {
  if (
    !area ||
    !isFiniteCoord(area.x) ||
    !isFiniteCoord(area.y) ||
    !isFiniteCoord(area.width) ||
    !isFiniteCoord(area.height) ||
    area.width < 200 ||
    area.height < 200
  ) {
    return { ...FALLBACK_WORK_AREA };
  }
  return {
    x: Math.round(area.x),
    y: Math.round(area.y),
    width: Math.round(area.width),
    height: Math.round(area.height)
  };
}

export function parseSavedWindowBounds(raw: unknown): SavedWindowBounds | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isFiniteCoord(obj.width) || !isFiniteCoord(obj.height)) return undefined;
  if (obj.width < 200 || obj.height < 200 || obj.width > 16384 || obj.height > 16384) {
    return undefined;
  }

  const width = Math.round(obj.width);
  const height = Math.round(obj.height);
  const isMaximized = Boolean(obj.isMaximized);

  if (
    isFiniteCoord(obj.x) &&
    isFiniteCoord(obj.y) &&
    obj.x > WIN32_MINIMIZED_SENTINEL &&
    obj.y > WIN32_MINIMIZED_SENTINEL &&
    Math.abs(obj.x) < 65536 &&
    Math.abs(obj.y) < 65536
  ) {
    return {
      width,
      height,
      x: Math.round(obj.x),
      y: Math.round(obj.y),
      isMaximized
    };
  }

  return { width, height, isMaximized };
}

function centerInWorkArea(
  desiredWidth: number,
  desiredHeight: number,
  area: WorkAreaRect,
  isMaximized: boolean
): ResolvedWindowBounds {
  const minW = Math.min(MIN_WINDOW_WIDTH, area.width);
  const minH = Math.min(MIN_WINDOW_HEIGHT, area.height);
  const width = Math.max(minW, Math.min(Math.round(desiredWidth), area.width));
  const height = Math.max(minH, Math.min(Math.round(desiredHeight), area.height));
  const x = area.x + Math.max(0, Math.floor((area.width - width) / 2));
  const y = area.y + Math.max(0, Math.floor((area.height - height) / 2));
  return { width, height, x, y, isMaximized };
}

function computeOverlap(a: WorkAreaRect, b: WorkAreaRect): { width: number; height: number; area: number } {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { width, height, area: width * height };
}

/**
 * Validates and clamps persisted window bounds against currently connected displays
 * across Windows `100% / 125% / 150% / 200%` mixed-DPI setups:
 * - Recovers off-screen windows from unplugged external monitors onto `primaryWorkArea`
 * - Discards Win32 `-32000` minimized sentinel coordinates
 * - Clamps oversized 4K bounds down to the active laptop display `workArea`
 * - Guarantees the top titlebar (`>= 120x80` DIP) stays inside reachable `workArea`
 */
export function sanitizeWindowBoundsForDisplays(
  rawSaved: SavedWindowBounds | undefined,
  displayWorkAreas: ReadonlyArray<WorkAreaRect>,
  rawPrimaryWorkArea: WorkAreaRect
): ResolvedWindowBounds {
  const primary = normalizeWorkArea(rawPrimaryWorkArea);
  const saved = parseSavedWindowBounds(rawSaved);
  if (!saved) {
    return centerInWorkArea(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT, primary, false);
  }

  if (saved.x === undefined || saved.y === undefined) {
    return centerInWorkArea(saved.width, saved.height, primary, Boolean(saved.isMaximized));
  }

  const areas =
    displayWorkAreas.length > 0 ? displayWorkAreas.map((d) => normalizeWorkArea(d)) : [primary];

  const candidateRect: WorkAreaRect = {
    x: saved.x,
    y: saved.y,
    width: saved.width,
    height: saved.height
  };

  let bestDisplay: WorkAreaRect | null = null;
  let bestOverlapArea = 0;

  for (const area of areas) {
    const reqW = Math.min(MIN_VISIBLE_HEADER_WIDTH, area.width);
    const reqH = Math.min(MIN_VISIBLE_HEADER_HEIGHT, area.height);
    const ov = computeOverlap(candidateRect, area);
    if (ov.width >= reqW && ov.height >= reqH && ov.area > bestOverlapArea) {
      bestOverlapArea = ov.area;
      bestDisplay = area;
    }
  }

  if (!bestDisplay) {
    return centerInWorkArea(saved.width, saved.height, primary, Boolean(saved.isMaximized));
  }

  const minW = Math.min(MIN_WINDOW_WIDTH, bestDisplay.width);
  const minH = Math.min(MIN_WINDOW_HEIGHT, bestDisplay.height);
  const width = Math.max(minW, Math.min(saved.width, bestDisplay.width));
  const height = Math.max(minH, Math.min(saved.height, bestDisplay.height));

  const visibleHeaderW = Math.min(MIN_VISIBLE_HEADER_WIDTH, width, bestDisplay.width);
  const visibleHeaderH = Math.min(MIN_VISIBLE_HEADER_HEIGHT, height, bestDisplay.height);

  const minX =
    width >= bestDisplay.width ? bestDisplay.x : bestDisplay.x - width + visibleHeaderW;
  const maxX =
    width >= bestDisplay.width ? bestDisplay.x : bestDisplay.x + bestDisplay.width - visibleHeaderW;
  const x = Math.max(minX, Math.min(saved.x, maxX));

  // Titlebar must never hide above workArea.y (top taskbar / display top edge)
  // or drop below workArea bottom minus visibleHeaderH
  const minY = bestDisplay.y;
  const maxY = Math.max(bestDisplay.y, bestDisplay.y + bestDisplay.height - visibleHeaderH);
  const y = Math.max(minY, Math.min(saved.y, maxY));

  return {
    width,
    height,
    x,
    y,
    isMaximized: Boolean(saved.isMaximized)
  };
}

export function captureSafeWindowBounds(
  win: {
    isMaximized: () => boolean;
    isMinimized: () => boolean;
    getBounds: () => WorkAreaRect;
    getNormalBounds: () => WorkAreaRect;
  },
  fallback?: SavedWindowBounds
): SavedWindowBounds | undefined {
  const isMaximized = win.isMaximized();
  const isMinimized = win.isMinimized();
  const raw = isMaximized || isMinimized ? win.getNormalBounds() : win.getBounds();
  const parsed = parseSavedWindowBounds({ ...raw, isMaximized });
  if (!parsed) return fallback;
  if ((parsed.x === undefined || parsed.y === undefined) && fallback?.x !== undefined && fallback?.y !== undefined) {
    return { ...parsed, x: fallback.x, y: fallback.y };
  }
  return parsed;
}

export function resolveNativeWindowChromeHex(
  paperStock: string | undefined,
  shouldUseDarkColors: boolean
): string {
  const stock: PaperStockId = isPaperStockId(paperStock) ? paperStock : 'xuan';
  return resolvePaperChromeHex(stock, shouldUseDarkColors ? 'dark' : 'light');
}

export function createPreCloseFlushCoordinator(defaultTimeoutMs = 800): {
  requestFlush: (
    sendToRenderer: (nonce: string) => boolean,
    timeoutMs?: number
  ) => Promise<{ acked: boolean; timedOut: boolean }>;
  acknowledgeFlush: (nonce: string) => boolean;
} {
  let seq = 0;
  const pending = new Map<string, () => void>();

  return {
    requestFlush(sendToRenderer, timeoutMs = defaultTimeoutMs) {
      const nonce = `flush-${Date.now()}-${++seq}`;
      const safeTimeout = Math.max(50, Math.floor(timeoutMs));
      return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pending.delete(nonce);
          resolve({ acked: false, timedOut: true });
        }, safeTimeout);

        pending.set(nonce, () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          pending.delete(nonce);
          resolve({ acked: true, timedOut: false });
        });

        let sent = false;
        try {
          sent = sendToRenderer(nonce);
        } catch {
          sent = false;
        }
        if (!sent && !settled) {
          settled = true;
          clearTimeout(timer);
          pending.delete(nonce);
          resolve({ acked: false, timedOut: false });
        }
      });
    },
    acknowledgeFlush(nonce) {
      const finish = pending.get(String(nonce || ''));
      if (!finish) return false;
      finish();
      return true;
    }
  };
}

export function setupCureApplicationMenu(deps: {
  getMainWindow: () => BrowserWindow | null;
  onExportBackup: () => Promise<unknown>;
  onRestoreBackup: () => Promise<unknown>;
}): void {
  const isMac = process.platform === 'darwin';
  const showMenuErr = (title: string, err: unknown): void => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed()) {
      void dialog.showMessageBox(win, {
        type: 'error',
        title,
        message: err instanceof Error ? err.message : String(err)
      });
    }
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' as const }] : []),
      {
        label: '文件',
        submenu: [
          {
            label: '导出整库备份 (.curebak)…',
            click: () => {
              void deps.onExportBackup().catch((err) => showMenuErr('导出备份失败', err));
            }
          },
          {
            label: '从备份恢复文库…',
            click: () => {
              void deps.onRestoreBackup().catch((err) => showMenuErr('恢复备份失败', err));
            }
          },
          { type: 'separator' },
          { role: 'close', accelerator: 'CommandOrControl+Shift+W' },
          ...(isMac ? [] : [{ role: 'quit' as const }])
        ]
      },
      { role: 'editMenu' },
      {
        label: '视图',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      }
    ])
  );
}
