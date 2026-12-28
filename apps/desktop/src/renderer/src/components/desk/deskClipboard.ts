/**
 * Spatial Whiteboard Card Clipboard & Cursor World-Coordinate Tracker.
 * Powers:
 * - `Ctrl/Cmd+C` copy selected placements (with plain-text/Markdown OS clipboard digest)
 * - `Ctrl/Cmd+V` paste cloned cards onto same or another whiteboard at cursor world coords
 * - `Ctrl/Cmd+Shift+V` paste synced multi-placement references (`1 Leaf -> N Placements`)
 * - `Ctrl/Cmd+D` offset duplicate (`+28, +28`)
 */

import { toast } from 'sonner';
import type { Placement } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

interface CopiedCardsSnapshot {
  signature: string;
  copiedAt: number;
  sourceDeskId: string;
  placementIds: string[];
  pasteCount: number;
}

let internalClipboard: CopiedCardsSnapshot | null = null;
let lastPointerWorld: { deskId: string; x: number; y: number; updatedAt: number } | null = null;

export function updateCanvasPointerWorld(deskId: string, x: number, y: number): void {
  lastPointerWorld = { deskId, x, y, updatedAt: Date.now() };
}

export function getRecentCanvasPointerWorld(
  deskId: string,
  maxAgeMs = 15_000
): { x: number; y: number } | null {
  if (!lastPointerWorld || lastPointerWorld.deskId !== deskId) return null;
  if (Date.now() - lastPointerWorld.updatedAt > maxAgeMs) return null;
  return { x: lastPointerWorld.x, y: lastPointerWorld.y };
}

export function hasInternalCopiedCards(): boolean {
  return Boolean(internalClipboard && internalClipboard.placementIds.length > 0);
}

export function canPasteInternalCards(pastedText: string | null | undefined): boolean {
  const snap = internalClipboard;
  if (!snap || snap.placementIds.length === 0) return false;
  const trimmed = (pastedText ?? '').trim();
  return trimmed.length === 0 || trimmed === snap.signature;
}

export function copySelectedPlacementsToClipboard(
  deskId: string,
  placementIds: readonly string[]
): boolean {
  if (placementIds.length === 0) return false;
  const vs = useVaultStore.getState();
  const valid = placementIds
    .map((id) => vs.placements.get(id))
    .filter((p): p is Placement => p !== undefined && p.deletedAtHlc === null);
  if (valid.length === 0) return false;

  const textBlocks = valid.map((p) => {
    const leaf = vs.leaves.get(p.leafId);
    if (!leaf) return '';
    return (leaf.contentMd || leaf.title || '').trim();
  });
  const plainDigest = textBlocks.filter(Boolean).join('\n\n---\n\n') || `[Cure Cards × ${valid.length}]`;

  internalClipboard = {
    signature: plainDigest.trim(),
    copiedAt: Date.now(),
    sourceDeskId: deskId,
    placementIds: valid.map((p) => p.id),
    pasteCount: 0
  };

  try {
    void navigator.clipboard?.writeText(plainDigest).catch(() => {});
  } catch {
    // Clipboard write may be unavailable in headless test contexts; internal clipboard still works
  }

  toast.success(`已复制 ${valid.length} 张卡片`);
  return true;
}

export async function duplicateSelectedPlacementsOffset(
  deskId: string,
  placementIds: readonly string[]
): Promise<Placement[]> {
  if (placementIds.length === 0) return [];
  const created = await useVaultStore.getState().duplicatePlacementsOnDesk({
    targetDeskId: deskId,
    placementIds: [...placementIds],
    mode: 'clone',
    offset: { dx: 28, dy: 28 }
  });
  if (created.length > 0) {
    useUiStore.getState().setSelection(
      created.map((p) => p.id),
      []
    );
    toast.success(`已复制并创建 ${created.length} 张卡片副本`);
  }
  return created;
}

export async function pasteInternalCardsIfMatching(
  targetDeskId: string,
  opts: {
    mode: 'clone' | 'reference';
    pastedText?: string | null;
    anchorWorld?: { x: number; y: number } | null;
  }
): Promise<boolean> {
  const snap = internalClipboard;
  if (!snap || snap.placementIds.length === 0) return false;

  // If pasting via standard OS `paste` event and clipboard text changed to something else
  // (e.g. user copied text or a URL in their browser after copying a card), yield to external text paste.
  if (opts.pastedText !== undefined && opts.pastedText !== null) {
    const trimmed = opts.pastedText.trim();
    if (trimmed.length > 0 && trimmed !== snap.signature) {
      return false;
    }
  }

  snap.pasteCount += 1;
  const recentCursor = opts.anchorWorld ?? getRecentCanvasPointerWorld(targetDeskId);
  const created = await useVaultStore.getState().duplicatePlacementsOnDesk({
    targetDeskId,
    placementIds: snap.placementIds,
    mode: opts.mode,
    ...(recentCursor
      ? { anchorWorld: recentCursor }
      : { offset: { dx: 28 * snap.pasteCount, dy: 28 * snap.pasteCount } })
  });

  if (created.length === 0) return true;
  useUiStore.getState().setSelection(
    created.map((p) => p.id),
    []
  );
  toast.success(
    opts.mode === 'reference'
      ? `已放入 ${created.length} 张同源引用卡片（跨白板实时同步）`
      : `已粘贴 ${created.length} 张卡片`
  );
  return true;
}
