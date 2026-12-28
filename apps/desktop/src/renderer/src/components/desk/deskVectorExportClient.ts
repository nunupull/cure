import { toast } from 'sonner';
import {
  exportDeskToJsonCanvas,
  exportDeskToVectorSvg,
  sanitizeFilename,
  type Folio,
  type InkStroke,
  type Placement,
  type Thread
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

export type DeskVisualExportFormat = 'svg' | 'png' | 'canvas';

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function rasterizeSvgToRetinaPng(svg: string, width: number, height: number): Promise<Blob> {
  const maxDim = 8192;
  const scale = Math.min(2, maxDim / Math.max(1, width), maxDim / Math.max(1, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化 2D 画布以生成 PNG');

  const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('SVG 矢量图光栅化失败'));
    el.src = encoded;
  });

  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/png')
  );
  if (!blob) throw new Error('生成 PNG 图像失败');
  return blob;
}

export async function exportActiveDeskVisual(
  deskId: string,
  format: DeskVisualExportFormat
): Promise<void> {
  const vs = useVaultStore.getState();
  await vs.ensureDeskLoaded(deskId);
  const fresh = useVaultStore.getState();
  const desk = fresh.desks.get(deskId);
  if (!desk) {
    toast.error('未找到当前白板');
    return;
  }

  const folios: Folio[] = [];
  for (const id of fresh.folioIdsByDesk.get(deskId) ?? []) {
    const f = fresh.folios.get(id);
    if (f) folios.push(f);
  }
  const placements: Placement[] = [];
  for (const id of fresh.placementIdsByDesk.get(deskId) ?? []) {
    const p = fresh.placements.get(id);
    if (p) placements.push(p);
  }
  const threads: Thread[] = [];
  for (const id of fresh.threadIdsByDesk.get(deskId) ?? []) {
    const t = fresh.threads.get(id);
    if (t) threads.push(t);
  }
  const inkStrokes: InkStroke[] = [];
  for (const id of fresh.inkStrokeIdsByDesk.get(deskId) ?? []) {
    const st = fresh.inkStrokes.get(id);
    if (st) inkStrokes.push(st);
  }

  const themePref = useUiStore.getState().theme;
  const isDark =
    themePref === 'dark' ||
    (themePref === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  if (format === 'canvas') {
    const canvasData = exportDeskToJsonCanvas({
      desk,
      folios,
      placements,
      threads,
      leavesById: fresh.leaves
    });
    const filename = sanitizeFilename(desk.title || '白板', 'canvas');
    triggerBlobDownload(
      new Blob([JSON.stringify(canvasData, null, 2)], { type: 'application/json;charset=utf-8' }),
      filename
    );
    toast.success(`已导出 JSON Canvas（${filename}）`);
    return;
  }

  const { svg, width, height } = exportDeskToVectorSvg({
    desk,
    folios,
    placements,
    threads,
    inkStrokes,
    leavesById: fresh.leaves,
    theme: isDark ? 'dark' : 'light'
  });

  if (format === 'svg') {
    const filename = sanitizeFilename(desk.title || '白板', 'svg');
    triggerBlobDownload(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), filename);
    toast.success(`已导出白板矢量图（${filename}）`);
    return;
  }

  const pngBlob = await rasterizeSvgToRetinaPng(svg, width, height);
  const filename = sanitizeFilename(desk.title || '白板', 'png');
  triggerBlobDownload(pngBlob, filename);
  toast.success(`已导出高清白板图片（${filename}）`);
}
