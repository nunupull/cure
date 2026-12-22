import fs from 'node:fs';
import path from 'node:path';
import type { ThemePreference } from '@cure/core';

export const ZOOM_STEPS = [60, 75, 80, 90, 95, 100, 105, 110, 115, 125, 150, 175] as const;

export interface AppConfig {
  theme: ThemePreference;
  zoomPercent: number;
  windowBounds?: { width: number; height: number; x?: number; y?: number; isMaximized?: boolean };
  mirrorDir?: string | null;
}

const DEFAULT_CONFIG: AppConfig = {
  theme: 'system',
  zoomPercent: 100
};

export function readAppConfig(userDataPath: string): AppConfig {
  const filePath = path.join(userDataPath, 'cure-config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<AppConfig>;
    const theme: ThemePreference =
      raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system'
        ? raw.theme
        : DEFAULT_CONFIG.theme;
    const zoomPercent =
      typeof raw.zoomPercent === 'number' &&
      Number.isFinite(raw.zoomPercent) &&
      raw.zoomPercent >= 50 &&
      raw.zoomPercent <= 200
        ? Math.round(raw.zoomPercent)
        : DEFAULT_CONFIG.zoomPercent;
    const mirrorDir = typeof raw.mirrorDir === 'string' && raw.mirrorDir.trim() ? raw.mirrorDir.trim() : null;
    return { theme, zoomPercent, windowBounds: raw.windowBounds, mirrorDir };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function writeAppConfig(userDataPath: string, next: AppConfig): void {
  fs.mkdirSync(userDataPath, { recursive: true });
  const filePath = path.join(userDataPath, 'cure-config.json');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function resolveSafeChild(baseDir: string, segment: string): string | null {
  if (!segment || segment === '.' || segment === '..') return null;
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return null;
  if (path.basename(segment) !== segment) return null;
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, segment);
  if (!candidate.startsWith(resolvedBase + path.sep)) return null;
  return candidate;
}
