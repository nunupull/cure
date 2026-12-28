import fs from 'node:fs';
import path from 'node:path';
import type { ThemePreference } from '@cure/core';
import { isPaperStockId, type PaperStockId } from '@cure/design-tokens/paper-stocks';
import { parseSavedWindowBounds, type SavedWindowBounds } from './windowBounds';

export const ZOOM_STEPS = [60, 75, 80, 90, 95, 100, 105, 110, 115, 125, 150, 175] as const;
export const DEFAULT_AUTO_BACKUP_KEEP_LAST = 7 as const;

export interface AutoBackupConfig {
  enabled: boolean;
  keepLast: number;
  backupsDir?: string | null;
}

export interface AppConfig {
  theme: ThemePreference;
  paperStock?: PaperStockId;
  zoomPercent: number;
  windowBounds?: SavedWindowBounds;
  mirrorDir?: string | null;
  autoBackup?: AutoBackupConfig;
}

const DEFAULT_CONFIG: AppConfig = {
  theme: 'system',
  paperStock: 'xuan',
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
    const paperStock: PaperStockId = isPaperStockId(raw.paperStock) ? raw.paperStock : 'xuan';
    const zoomPercent =
      typeof raw.zoomPercent === 'number' &&
      Number.isFinite(raw.zoomPercent) &&
      raw.zoomPercent >= 50 &&
      raw.zoomPercent <= 200
        ? Math.round(raw.zoomPercent)
        : DEFAULT_CONFIG.zoomPercent;
    const windowBounds = parseSavedWindowBounds(raw.windowBounds);
    const mirrorDir = typeof raw.mirrorDir === 'string' && raw.mirrorDir.trim() ? raw.mirrorDir.trim() : null;
    const autoBackup: AutoBackupConfig | undefined =
      raw.autoBackup && typeof raw.autoBackup === 'object'
        ? {
            enabled: Boolean(raw.autoBackup.enabled),
            keepLast:
              typeof raw.autoBackup.keepLast === 'number' && Number.isFinite(raw.autoBackup.keepLast)
                ? Math.max(1, Math.min(60, Math.round(raw.autoBackup.keepLast)))
                : DEFAULT_AUTO_BACKUP_KEEP_LAST,
            backupsDir:
              typeof raw.autoBackup.backupsDir === 'string' && raw.autoBackup.backupsDir.trim()
                ? raw.autoBackup.backupsDir.trim()
                : null
          }
        : undefined;
    return {
      theme,
      paperStock,
      zoomPercent,
      ...(windowBounds ? { windowBounds } : {}),
      mirrorDir,
      ...(autoBackup ? { autoBackup } : {})
    };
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
