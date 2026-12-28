/**
 * Bidirectional Mindmap manipulation controller:
 * - Inline title rename (`F2` / double-click), append child (`Tab`), append sibling (`Enter`)
 * - Cycle-guarded pointer drag-drop reparenting (`reparentMindmapNode` -> `applyMindmapReparent`)
 * - `Delete` / `Backspace` node removal + `Ctrl/Cmd+Z` undo/redo inside Mindmap view
 * - In-situ `LeafInspectorDrawer` sync & side prose editor toggle without leaving Mindmap view
 */

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { toast } from 'sonner';
import {
  markdownToPlainText,
  parseLeafAssetData,
  reparentMindmapNode,
  type Folio,
  type MindmapLayoutNode,
  type Placement,
  type Thread
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { undoStack, useVaultStore } from '../../store/vaultStore';
import { ydocHub } from '../../store/ydocHub';

export interface MindmapDragState {
  dragNodeId: string;
  label: string;
  clientX: number;
  clientY: number;
  hoverTargetId: string | null;
  hoverValid: boolean;
}

export interface UseMindmapInteractionsParams {
  deskId: string;
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  nodeMap: ReadonlyMap<string, MindmapLayoutNode>;
  parentMap: ReadonlyMap<string, string>;
  selectedNode: MindmapLayoutNode | null;
  setSelectedId: Dispatch<SetStateAction<string>>;
  setCollapsedIds: Dispatch<SetStateAction<Set<string>>>;
  fitView: () => void;
}

export function useMindmapInteractions({
  deskId,
  folios,
  placements,
  threads,
  nodeMap,
  parentMap,
  selectedNode,
  setSelectedId,
  setCollapsedIds,
  fitView
}: UseMindmapInteractionsParams) {
  const renameDesk = useVaultStore((s) => s.renameDesk);
  const updateFolio = useVaultStore((s) => s.updateFolio);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const updateLeafContentCache = useVaultStore((s) => s.updateLeafContentCache);
  const createFolio = useVaultStore((s) => s.createFolio);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const createThread = useVaultStore((s) => s.createThread);
  const removePlacements = useVaultStore((s) => s.removePlacements);
  const removeFolios = useVaultStore((s) => s.removeFolios);
  const applyMindmapReparent = useVaultStore((s) => s.applyMindmapReparent);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [proseLeafId, setProseLeafId] = useState<string | null>(null);
  const [dragState, setDragState] = useState<MindmapDragState | null>(null);

  const toggleCollapse = useCallback(
    (id: string) => {
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [setCollapsedIds]
  );

  const beginEdit = useCallback((node: MindmapLayoutNode) => {
    setEditingId(node.id);
    setEditDraft(node.label);
  }, []);

  const commitEdit = useCallback(() => {
    if (!editingId) return;
    const node = nodeMap.get(editingId);
    const trimmed = editDraft.trim();
    if (node && trimmed && trimmed !== node.label) {
      if (node.kind === 'desk') renameDesk(node.entityId, trimmed);
      else if (node.kind === 'folio') updateFolio(node.entityId, { title: trimmed });
      else if (node.leafId) {
        const leaf = useVaultStore.getState().leaves.get(node.leafId);
        if (leaf) {
          if (leaf.kind === 'asset') {
            const asset = parseLeafAssetData(leaf.widgetData);
            const ocrText = typeof leaf.widgetData.ocrText === 'string' ? leaf.widgetData.ocrText : '';
            const preservedPlain = asset
              ? [
                  trimmed,
                  asset.filename ?? '',
                  asset.url ?? '',
                  asset.caption ?? '',
                  asset.previewText ?? '',
                  ocrText
                ]
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .join('\n')
              : [trimmed, leaf.plainText].filter(Boolean).join('\n');
            useVaultStore.getState().updateAssetLeaf(leaf.id, {
              title: trimmed,
              plainText: preservedPlain
            });
          } else {
            const lines = leaf.contentMd.split(/\r?\n/);
            const firstIdx = lines.findIndex((l) => l.trim().length > 0);
            if (firstIdx === -1) {
              lines.splice(0, lines.length, `## ${trimmed}`, '');
            } else {
              const prefixMatch = /^(#{1,6}\s+)/.exec(lines[firstIdx]!.trimStart());
              lines[firstIdx] = `${prefixMatch ? prefixMatch[1] : '## '}${trimmed}`;
            }
            const nextMd = lines.join('\n').trimEnd();
            const nextPlain = markdownToPlainText(nextMd);
            updateLeafMeta(leaf.id, { title: trimmed, contentMd: nextMd, plainText: nextPlain });
            void ydocHub.replaceFirstBlockTextAsync(leaf.id, trimmed).then((yjsB64) => {
              if (yjsB64) updateLeafContentCache(leaf.id, nextMd, nextPlain, trimmed, yjsB64);
            });
          }
        } else {
          updateLeafMeta(node.leafId, { title: trimmed });
        }
      }
    }
    setEditingId(null);
  }, [editDraft, editingId, nodeMap, renameDesk, updateFolio, updateLeafContentCache, updateLeafMeta]);

  const addChildOf = useCallback(
    (target: MindmapLayoutNode) => {
      setCollapsedIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });

      if (target.kind === 'desk') {
        const folio = createFolio(
          deskId,
          { x: 80, y: 120 + folios.length * 400, width: 680, height: 320 },
          '新分组'
        );
        const nid = `folio:${folio.id}`;
        setSelectedId(nid);
        setEditingId(nid);
        setEditDraft(folio.title);
        toast.success('已在白板同步新建分组');
        return;
      }

      if (target.kind === 'folio') {
        const folio = folios.find((f) => f.id === target.entityId);
        const created = createLeafOnDesk(deskId, {
          x: (folio?.x ?? 100) + 40,
          y: (folio?.y ?? 100) + 72,
          folioId: target.entityId,
          initialMd: '## 新节点\n\n',
          focus: false
        });
        const nid = `place:${created.placement.id}`;
        setSelectedId(nid);
        setEditingId(nid);
        setEditDraft(created.leaf.title);
        return;
      }

      const parentP = placements.find((p) => p.id === target.entityId);
      const created = createLeafOnDesk(deskId, {
        x: (parentP?.x ?? 100) + (parentP?.width ?? 300) + 56,
        y: (parentP?.y ?? 100) + 20,
        folioId: parentP?.folioId ?? null,
        initialMd: '## 新子节点\n\n',
        tint: parentP?.tint ?? 'default',
        focus: false
      });
      createThread({
        deskId,
        kind: 'spine',
        fromType: 'placement',
        fromId: target.entityId,
        toType: 'placement',
        toId: created.placement.id
      });
      const nid = `place:${created.placement.id}`;
      setSelectedId(nid);
      setEditingId(nid);
      setEditDraft(created.leaf.title);
    },
    [createFolio, createLeafOnDesk, createThread, deskId, folios, placements, setCollapsedIds, setSelectedId]
  );

  const addSiblingOf = useCallback(
    (target: MindmapLayoutNode) => {
      if (target.kind === 'desk') {
        addChildOf(target);
        return;
      }
      const pid = parentMap.get(target.id);
      const parentNode = pid ? nodeMap.get(pid) : nodeMap.get(`desk:${deskId}`);
      if (parentNode) addChildOf(parentNode);
    },
    [addChildOf, deskId, nodeMap, parentMap]
  );

  const deleteNode = useCallback(
    (target: MindmapLayoutNode) => {
      if (target.kind === 'desk') return;
      const fallbackParent = parentMap.get(target.id) ?? `desk:${deskId}`;
      setSelectedId(fallbackParent);
      if (target.leafId && proseLeafId === target.leafId) setProseLeafId(null);
      if (target.kind === 'placement') {
        removePlacements([target.entityId]);
        toast('已从白板与脑图移除节点（卡片保留在库中）');
      } else if (target.kind === 'folio') {
        removeFolios([target.entityId]);
        toast('已移除分组（组内卡片保留在白板）');
      }
    },
    [deskId, parentMap, proseLeafId, removeFolios, removePlacements, setSelectedId]
  );

  const openInspectorInSitu = useCallback((leafId: string) => {
    const ui = useUiStore.getState();
    ui.setAssistantOpen(false);
    ui.setInspectorLeafId(ui.inspectorLeafId === leafId ? null : leafId);
  }, []);

  const handleNodePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, node: MindmapLayoutNode) => {
      if (e.button !== 0 || editingId === node.id) return;
      if ((e.target as HTMLElement).closest('button, input')) return;
      e.stopPropagation();
      setSelectedId(node.id);
      if (node.leafId && useUiStore.getState().inspectorLeafId !== null) {
        useUiStore.getState().setInspectorLeafId(node.leafId);
      }
      if (node.leafId && proseLeafId !== null) {
        setProseLeafId(node.leafId);
      }
      if (node.kind === 'desk') return;

      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      let latestTargetId: string | null = null;
      let latestValid = false;

      const onMove = (ev: PointerEvent): void => {
        if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        dragging = true;
        const hitEl = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>(
          '[data-mm-node-id]'
        );
        const candidateId = hitEl?.dataset.mmNodeId ?? null;
        if (candidateId && candidateId !== node.id) {
          const check = reparentMindmapNode({
            deskId,
            dragNodeId: node.id,
            targetNodeId: candidateId,
            folios,
            placements,
            threads
          });
          latestTargetId = candidateId;
          latestValid = check.ok;
        } else {
          latestTargetId = null;
          latestValid = false;
        }
        setDragState({
          dragNodeId: node.id,
          label: node.label,
          clientX: ev.clientX,
          clientY: ev.clientY,
          hoverTargetId: latestTargetId,
          hoverValid: latestValid
        });
      };

      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        setDragState(null);
        if (!dragging || !latestTargetId) return;
        if (!latestValid) {
          toast.error('无法移动到目标节点（不支持循环嵌套或将分组挂在卡片下）');
          return;
        }
        const res = applyMindmapReparent(deskId, node.id, latestTargetId);
        if (res.ok) {
          const targetId = latestTargetId;
          setCollapsedIds((prev) => {
            if (!prev.has(targetId)) return prev;
            const next = new Set(prev);
            next.delete(targetId);
            return next;
          });
          toast.success('已调整节点层级（白板与笔记已同步更新）');
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [applyMindmapReparent, deskId, editingId, folios, placements, proseLeafId, setCollapsedIds, setSelectedId, threads]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (editingId || e.isComposing || e.key === 'Process') return;
      const ui = useUiStore.getState();
      if (ui.settingsOpen || ui.commandPaletteOpen || ui.assistantOpen) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        target?.isContentEditable ||
        target?.closest('[contenteditable="true"]')
      ) {
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) undoStack.redo();
        else undoStack.undo();
        return;
      }
      if (!selectedNode) return;
      if (mod && e.key === 'Enter' && selectedNode.leafId) {
        e.preventDefault();
        setProseLeafId((cur) => (cur === selectedNode.leafId ? null : selectedNode.leafId!));
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        addChildOf(selectedNode);
      } else if (e.key === 'Enter' && !mod) {
        e.preventDefault();
        addSiblingOf(selectedNode);
      } else if (e.key === 'F2') {
        e.preventDefault();
        beginEdit(selectedNode);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && !mod && selectedNode.kind !== 'desk') {
        e.preventDefault();
        deleteNode(selectedNode);
      } else if (e.key === ' ' && selectedNode.kind !== 'desk') {
        e.preventDefault();
        toggleCollapse(selectedNode.id);
      } else if (e.shiftKey && e.key === '!') {
        e.preventDefault();
        fitView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addChildOf, addSiblingOf, beginEdit, deleteNode, editingId, fitView, selectedNode, toggleCollapse]);

  return {
    editingId,
    setEditingId,
    editDraft,
    setEditDraft,
    proseLeafId,
    setProseLeafId,
    dragState,
    toggleCollapse,
    beginEdit,
    commitEdit,
    addChildOf,
    addSiblingOf,
    deleteNode,
    openInspectorInSitu,
    handleNodePointerDown
  };
}
