import { memo } from 'react';
import type { AnchorSide } from '@cure/core';
import { cameraStore, dragMetaStore, interactionClock } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

type ConcretePortSide = Exclude<AnchorSide, 'auto'>;

const PORTS: ReadonlyArray<{
  side: ConcretePortSide;
  label: string;
  className: string;
}> = [
  { side: 'top', label: '从上边缘拖拽连线（按住 Alt 为参考虚线）', className: '-top-2.5 left-1/2 -translate-x-1/2' },
  { side: 'right', label: '从右边缘拖拽连线（按住 Alt 为参考虚线）', className: 'top-1/2 -right-2.5 -translate-y-1/2' },
  { side: 'bottom', label: '从下边缘拖拽连线（按住 Alt 为参考虚线）', className: '-bottom-2.5 left-1/2 -translate-x-1/2' },
  { side: 'left', label: '从左边缘拖拽连线（按住 Alt 为参考虚线）', className: 'top-1/2 -left-2.5 -translate-y-1/2' }
];

function clientToDeskWorld(hostEl: HTMLElement | null, clientX: number, clientY: number): { x: number; y: number } {
  const cam = cameraStore.getState();
  const rect = hostEl?.getBoundingClientRect();
  const left = rect?.left ?? 0;
  const top = rect?.top ?? 0;
  return {
    x: (clientX - left - cam.x) / cam.zoom,
    y: (clientY - top - cam.y) / cam.zoom
  };
}

export const QuickConnectPorts = memo(function QuickConnectPorts({
  placementId,
  deskId,
  isSelected,
  hidden
}: {
  placementId: string;
  deskId: string;
  isSelected: boolean;
  hidden: boolean;
}) {
  if (hidden) return null;

  const startPortDrag = (e: React.PointerEvent<HTMLButtonElement>, fromSide: ConcretePortSide): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();

    const hostEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-cure-desk-canvas]');
    const startW = clientToDeskWorld(hostEl, e.clientX, e.clientY);
    const initialKind = e.altKey ? 'reference' : 'spine';

    dragMetaStore.setState({
      draftThread: {
        kind: initialKind,
        fromId: placementId,
        fromType: 'placement',
        toX: startW.x,
        toY: startW.y
      }
    });

    const onMove = (ev: PointerEvent): void => {
      interactionClock.mark();
      const w = clientToDeskWorld(hostEl, ev.clientX, ev.clientY);
      dragMetaStore.setState({
        draftThread: {
          kind: ev.altKey ? 'reference' : initialKind,
          fromId: placementId,
          fromType: 'placement',
          toX: w.x,
          toY: w.y
        }
      });
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      dragMetaStore.setState({ draftThread: null });
    };

    const onCancel = (): void => {
      cleanup();
    };

    const onUp = (ev: PointerEvent): void => {
      const kind = ev.altKey ? 'reference' : initialKind;
      cleanup();
      const hit = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const targetCard = hit?.closest<HTMLElement>('[data-placement-id]');
      const toPlacementId = targetCard?.dataset.placementId;
      const store = useVaultStore.getState();

      if (toPlacementId && toPlacementId !== placementId) {
        const created = store.createThread({
          deskId,
          kind,
          fromType: 'placement',
          fromId: placementId,
          toType: 'placement',
          toId: toPlacementId
        });
        if (created) {
          store.updateThread(created.id, { fromSide });
          useUiStore.getState().selectThread(created.id);
        }
        return;
      }

      const targetFolio = hit?.closest<HTMLElement>('[data-folio-id]');
      const toFolioId = targetFolio?.getAttribute('data-folio-id');
      if (toFolioId) {
        const created = store.createThread({
          deskId,
          kind,
          fromType: 'placement',
          fromId: placementId,
          toType: 'folio',
          toId: toFolioId
        });
        if (created) {
          store.updateThread(created.id, { fromSide });
          useUiStore.getState().selectThread(created.id);
        }
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  };

  return (
    <>
      {PORTS.map((port) => (
        <button
          key={port.side}
          type="button"
          aria-label={port.label}
          title={port.label}
          data-quick-port={port.side}
          onPointerDown={(e) => startPortDrag(e, port.side)}
          className={`group/port absolute z-20 flex h-5 w-5 cursor-crosshair items-center justify-center transition-opacity duration-150 ${port.className} ${
            isSelected ? 'opacity-90' : 'opacity-0 group-hover/leaf:opacity-100'
          }`}
        >
          <span
            className="h-2.5 w-2.5 rounded-full border-[1.6px] border-[var(--accent-seal)] bg-paper shadow-xs transition-transform duration-150 group-hover/port:scale-125 group-hover/port:bg-[var(--accent-seal)]"
          />
        </button>
      ))}
    </>
  );
});
