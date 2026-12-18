/**
 * Zero-fanout dual-store pair for 60/120fps canvas dragging and camera transforms.
 *
 * Non-moving cards subscribe to `inertDragStore` (which never calls `setState`),
 * collapsing per-frame drag selector invocations from O(N) to O(K).
 */

import { create, createStore } from 'zustand';
import type { SnapGuideLine, Viewport } from '@cure/core';

export interface ActiveDragState {
  dx: number;
  dy: number;
}

export const activeDragStore = create<ActiveDragState>(() => ({ dx: 0, dy: 0 }));

// Never updated — keeps stationary nodes completely out of drag notification loops
export const inertDragStore = createStore<ActiveDragState>(() => ({ dx: 0, dy: 0 }));

export interface DragSessionMeta {
  isDragging: boolean;
  movingIds: ReadonlySet<string>;
  guides: SnapGuideLine[];
  draftThread: {
    kind: 'reference' | 'spine';
    fromId: string;
    fromType: 'placement' | 'folio';
    toX: number;
    toY: number;
  } | null;
  hoveredFolioId: string | null;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export const dragMetaStore = create<DragSessionMeta>(() => ({
  isDragging: false,
  movingIds: EMPTY_SET,
  guides: [],
  draftThread: null,
  hoveredFolioId: null
}));

export function beginDragSession(ids: Iterable<string>): void {
  activeDragStore.setState({ dx: 0, dy: 0 });
  dragMetaStore.setState({ isDragging: true, movingIds: new Set(ids), guides: [] });
}

export function updateDragDelta(dx: number, dy: number, guides: SnapGuideLine[]): void {
  activeDragStore.setState({ dx, dy });
  const prev = dragMetaStore.getState().guides;
  if (prev.length !== guides.length || guides.length > 0) {
    dragMetaStore.setState({ guides });
  }
}

export function endDragSession(): void {
  activeDragStore.setState({ dx: 0, dy: 0 });
  dragMetaStore.setState({
    isDragging: false,
    movingIds: EMPTY_SET,
    guides: [],
    hoveredFolioId: null
  });
}

export const cameraStore = create<Viewport>(() => ({ x: 40, y: 20, zoom: 0.86 }));

export function setCameraImmediate(next: Viewport): void {
  cameraStore.setState(next);
}

/** Tracks last pointer/wheel interaction timestamp for idle-gated progressive mounting */
export const interactionClock = {
  lastMotionAt: 0,
  mark(): void {
    this.lastMotionAt = performance.now();
  },
  isIdle(idleMs: number): boolean {
    return performance.now() - this.lastMotionAt >= idleMs;
  }
};
