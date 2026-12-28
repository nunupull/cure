import { create } from 'zustand';
import type { ThemePreference, ViewMode } from '@cure/core';
import {
  DEFAULT_PAPER_STOCK,
  isPaperStockId,
  resolvePaperChromeHex,
  type PaperPolarity,
  type PaperStockId,
  type ReadingScale,
  type ReadingVoice
} from '@cure/design-tokens/paper-stocks';
import { desktopApi } from './api';

export type { PaperStockId, ReadingScale, ReadingVoice };

export type DeskTool = 'select' | 'grab' | 'leaf' | 'widget' | 'folio' | 'thread-ref' | 'thread-spine' | 'ink' | 'eraser';
export type PrimaryPage = 'desk' | 'daybook' | 'library' | 'ledger' | 'reading';
export type OptionalModuleId = 'reading' | 'daybook' | 'ledger' | 'mindmap' | 'graph' | 'widget' | 'ink';
export type OptionalModules = Record<OptionalModuleId, boolean>;

export interface OpenTab {
  id: string;
  deskId: string;
}

interface UiState {
  page: PrimaryPage;
  tabs: OpenTab[];
  activeDeskId: string | null;
  viewMode: ViewMode;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  tool: DeskTool;
  toolBeforeSpace: DeskTool | null;
  showDotGrid: boolean;
  showMinimap: boolean;
  smartGuides: boolean;
  gridSnap: boolean;
  selectedPlacementIds: ReadonlySet<string>;
  selectedFolioIds: ReadonlySet<string>;
  selectedThreadId: string | null;
  focusingPlacementId: string | null;
  hoveredLeafId: string | null; // bidirectional resonance between Desk & Manuscript
  theme: ThemePreference;
  paperStock: PaperStockId;
  readingVoice: ReadingVoice;
  readingScale: ReadingScale;
  commandPaletteOpen: boolean;
  commandPaletteScope: 'global' | 'desk';
  settingsOpen: boolean;
  typingFocus: boolean;
  scrollToPlacementRequest: { placementId: string; nonce: number } | null;
  fitViewNonce: number;
  inspectorLeafId: string | null;
  daybookDate: string | null;
  activeSourceId: string | null;
  readingJumpRequest: { sourceId: string; page?: number; annotationId?: string; nonce: number } | null;
  inkColor: string;
  inkSize: number;
  assistantOpen: boolean;
  modules: OptionalModules;

  openDesk: (deskId: string) => void;
  toggleModule: (id: OptionalModuleId) => void;
  closeTab: (deskId: string, force?: boolean) => void;
  setPage: (page: PrimaryPage) => void;
  setInspectorLeafId: (leafId: string | null) => void;
  setDaybookDate: (iso: string) => void;
  openSource: (sourceId: string | null, opts?: { page?: number; annotationId?: string }) => void;
  setInkColor: (color: string) => void;
  setInkSize: (size: number) => void;
  setAssistantOpen: (open: boolean) => void;
  setViewMode: (mode: ViewMode) => void;
  toggleSidebar: () => void;
  toggleOutline: () => void;
  setTool: (tool: DeskTool) => void;
  pushTempGrab: () => void;
  popTempGrab: () => void;
  toggleDotGrid: () => void;
  toggleMinimap: () => void;
  toggleSmartGuides: () => void;
  toggleGridSnap: () => void;
  selectSinglePlacement: (id: string | null, additive?: boolean) => void;
  selectSingleFolio: (id: string | null, additive?: boolean) => void;
  selectThread: (id: string | null) => void;
  setSelection: (placements: Iterable<string>, folios?: Iterable<string>) => void;
  clearSelection: () => void;
  setFocusingPlacement: (id: string | null) => void;
  setHoveredLeaf: (leafId: string | null) => void;
  setTheme: (pref: ThemePreference) => void;
  setPaperStock: (stock: PaperStockId) => void;
  setReadingVoice: (voice: ReadingVoice) => void;
  toggleReadingVoice: () => void;
  setReadingScale: (scale: ReadingScale) => void;
  openCommandPalette: (scope?: 'global' | 'desk') => void;
  closeCommandPalette: () => void;
  setSettingsOpen: (open: boolean) => void;
  setTypingFocus: (active: boolean) => void;
  requestScrollToPlacement: (placementId: string) => void;
  requestFitView: () => void;
  reconcileVaultEntities: (params: {
    deskIds: ReadonlyMap<string, unknown>;
    leafIds: ReadonlyMap<string, unknown>;
    sourceIds: ReadonlyMap<string, unknown>;
    fallbackDeskId: string | null;
    fullReset: boolean;
  }) => string | null;
}

function readInitialTheme(): ThemePreference {
  try {
    const v = localStorage.getItem('cure:theme');
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore
  }
  return 'system';
}

function readInitialPaperStock(): PaperStockId {
  try {
    const v = localStorage.getItem('cure:paper-stock');
    if (isPaperStockId(v)) return v;
  } catch {
    // ignore
  }
  return DEFAULT_PAPER_STOCK;
}

function readInitialVoice(): ReadingVoice {
  try {
    const v = localStorage.getItem('cure:reading-voice');
    if (v === 'serif' || v === 'mixed' || v === 'sans') return v;
  } catch {
    // ignore
  }
  return 'sans';
}

function readInitialScale(): ReadingScale {
  try {
    const v = localStorage.getItem('cure:reading-scale');
    if (v === 'compact' || v === 'standard' || v === 'relaxed') return v;
  } catch {
    // ignore
  }
  return 'standard';
}

export function resolveThemePolarity(pref: ThemePreference): PaperPolarity {
  const dark =
    pref === 'dark' ||
    (pref === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  return dark ? 'dark' : 'light';
}

export function applyThemeToDom(pref: ThemePreference, explicitStock?: PaperStockId): void {
  if (typeof document === 'undefined') return;
  const resolved = resolveThemePolarity(pref);
  const root = document.documentElement;
  const stock = explicitStock ?? (isPaperStockId(root.dataset.paper) ? root.dataset.paper : readInitialPaperStock());
  root.dataset.theme = resolved;
  root.dataset.paper = stock;
  root.style.colorScheme = resolved;
  root.style.backgroundColor = resolvePaperChromeHex(stock, resolved);
}

export const MODULES_STORAGE_KEY = 'cure:modules:v2';
export const LEGACY_MODULES_STORAGE_KEY = 'cure:modules';

export const DEFAULT_MODULES: OptionalModules = {
  reading: true,
  daybook: false,
  ledger: false,
  mindmap: true,
  graph: true,
  widget: false,
  ink: false
};

export function readInitialModules(): OptionalModules {
  try {
    const rawV2 = localStorage.getItem(MODULES_STORAGE_KEY);
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Partial<OptionalModules>;
      return {
        reading: typeof parsed.reading === 'boolean' ? parsed.reading : DEFAULT_MODULES.reading,
        daybook: parsed.daybook === true,
        ledger: parsed.ledger === true,
        mindmap: typeof parsed.mindmap === 'boolean' ? parsed.mindmap : DEFAULT_MODULES.mindmap,
        graph: typeof parsed.graph === 'boolean' ? parsed.graph : DEFAULT_MODULES.graph,
        widget: parsed.widget === true,
        ink: parsed.ink === true
      };
    }
    const legacyRaw = localStorage.getItem(LEGACY_MODULES_STORAGE_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as Partial<OptionalModules>;
      const migrated: OptionalModules = {
        reading: typeof legacy.reading === 'boolean' ? legacy.reading : DEFAULT_MODULES.reading,
        daybook: legacy.daybook === true,
        ledger: legacy.ledger === true,
        mindmap: true,
        graph: typeof legacy.graph === 'boolean' ? legacy.graph : DEFAULT_MODULES.graph,
        widget: legacy.widget === true,
        ink: legacy.ink === true
      };
      try {
        localStorage.setItem(MODULES_STORAGE_KEY, JSON.stringify(migrated));
      } catch {
        // ignore
      }
      return migrated;
    }
    return { ...DEFAULT_MODULES };
  } catch {
    return { ...DEFAULT_MODULES };
  }
}

export const useUiStore = create<UiState>((set, get) => ({
  page: 'desk',
  tabs: [],
  activeDeskId: null,
  viewMode: 'desk',
  sidebarOpen: false,
  outlineOpen: false,
  tool: 'select',
  toolBeforeSpace: null,
  showDotGrid: true, // Subtle spatial reference dot grid on by default; toggleable in command palette
  showMinimap: false,
  smartGuides: true,
  gridSnap: true,
  selectedPlacementIds: new Set(),
  selectedFolioIds: new Set(),
  selectedThreadId: null,
  focusingPlacementId: null,
  hoveredLeafId: null,
  theme: readInitialTheme(),
  paperStock: readInitialPaperStock(),
  readingVoice: readInitialVoice(),
  readingScale: readInitialScale(),
  commandPaletteOpen: false,
  commandPaletteScope: 'global',
  settingsOpen: false,
  typingFocus: false,
  scrollToPlacementRequest: null,
  fitViewNonce: 0,
  inspectorLeafId: null,
  daybookDate: null,
  activeSourceId: null,
  readingJumpRequest: null,
  inkColor: 'var(--ink-primary)',
  inkSize: 6,
  assistantOpen: false,
  modules: readInitialModules(),

  toggleModule: (id) =>
    set((s) => {
      const next: OptionalModules = { ...s.modules, [id]: !s.modules[id] };
      try {
        localStorage.setItem(MODULES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return { modules: next };
    }),

  openDesk: (deskId) =>
    set((s) => {
      const exists = s.tabs.some((t) => t.deskId === deskId);
      return {
        page: 'desk',
        activeDeskId: deskId,
        tabs: exists ? s.tabs : [...s.tabs, { id: `tab:${deskId}`, deskId }],
        selectedPlacementIds: new Set(),
        selectedFolioIds: new Set(),
        selectedThreadId: null,
        focusingPlacementId: null
      };
    }),

  closeTab: (deskId, force = false) =>
    set((s) => {
      if (!force && s.tabs.length <= 1) return s;
      const idx = s.tabs.findIndex((t) => t.deskId === deskId);
      if (idx === -1) return s;
      const nextTabs = s.tabs.filter((t) => t.deskId !== deskId);
      const nextActive =
        s.activeDeskId === deskId
          ? (nextTabs[Math.max(0, idx - 1)]?.deskId ?? null)
          : s.activeDeskId;
      return { tabs: nextTabs, activeDeskId: nextActive };
    }),

  setPage: (page) => set({ page }),
  setInspectorLeafId: (inspectorLeafId) => set({ inspectorLeafId }),
  setDaybookDate: (daybookDate) => set({ daybookDate }),
  setInkColor: (inkColor) => set({ inkColor }),
  setInkSize: (inkSize) => set({ inkSize }),
  setAssistantOpen: (assistantOpen) => set({ assistantOpen }),
  openSource: (sourceId, opts) =>
    set((s) => ({
      page: 'reading',
      activeSourceId: sourceId,
      readingJumpRequest:
        sourceId && (opts?.page !== undefined || opts?.annotationId !== undefined)
          ? {
              sourceId,
              page: opts.page,
              annotationId: opts.annotationId,
              nonce: (s.readingJumpRequest?.nonce ?? 0) + 1
            }
          : null
    })),
  setViewMode: (viewMode) => set({ viewMode }),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  toggleOutline: () => set((s) => ({ outlineOpen: !s.outlineOpen })),
  setTool: (tool) => set({ tool }),

  pushTempGrab: () =>
    set((s) => {
      if (s.toolBeforeSpace !== null || s.tool === 'grab') return s;
      return { toolBeforeSpace: s.tool, tool: 'grab' };
    }),

  popTempGrab: () =>
    set((s) => {
      if (s.toolBeforeSpace === null) return s;
      return { tool: s.toolBeforeSpace, toolBeforeSpace: null };
    }),

  toggleDotGrid: () => set((s) => ({ showDotGrid: !s.showDotGrid })),
  toggleMinimap: () => set((s) => ({ showMinimap: !s.showMinimap })),
  toggleSmartGuides: () => set((s) => ({ smartGuides: !s.smartGuides })),
  toggleGridSnap: () => set((s) => ({ gridSnap: !s.gridSnap })),

  selectSinglePlacement: (id, additive = false) =>
    set((s) => {
      if (!id) {
        return { selectedPlacementIds: new Set(), selectedFolioIds: new Set(), selectedThreadId: null };
      }
      if (additive) {
        const next = new Set(s.selectedPlacementIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { selectedPlacementIds: next, selectedThreadId: null };
      }
      return { selectedPlacementIds: new Set([id]), selectedFolioIds: new Set(), selectedThreadId: null };
    }),

  selectSingleFolio: (id, additive = false) =>
    set((s) => {
      if (!id) {
        return { selectedPlacementIds: new Set(), selectedFolioIds: new Set(), selectedThreadId: null };
      }
      if (additive) {
        const next = new Set(s.selectedFolioIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { selectedFolioIds: next, selectedThreadId: null };
      }
      return { selectedPlacementIds: new Set(), selectedFolioIds: new Set([id]), selectedThreadId: null };
    }),

  selectThread: (id) =>
    set({ selectedPlacementIds: new Set(), selectedFolioIds: new Set(), selectedThreadId: id }),

  setSelection: (placements, folios = []) =>
    set({
      selectedPlacementIds: new Set(placements),
      selectedFolioIds: new Set(folios),
      selectedThreadId: null
    }),

  clearSelection: () =>
    set({
      selectedPlacementIds: new Set(),
      selectedFolioIds: new Set(),
      selectedThreadId: null,
      focusingPlacementId: null
    }),

  setFocusingPlacement: (id) => set({ focusingPlacementId: id }),
  setHoveredLeaf: (leafId) => set({ hoveredLeafId: leafId }),

  setTheme: (pref) => {
    try {
      localStorage.setItem('cure:theme', pref);
    } catch {
      // ignore
    }
    applyThemeToDom(pref, get().paperStock);
    void desktopApi.setNativeTheme(pref);
    set({ theme: pref });
  },

  setPaperStock: (stock) => {
    const safeStock = isPaperStockId(stock) ? stock : DEFAULT_PAPER_STOCK;
    try {
      localStorage.setItem('cure:paper-stock', safeStock);
    } catch {
      // ignore
    }
    applyThemeToDom(get().theme, safeStock);
    set({ paperStock: safeStock });
  },

  setReadingVoice: (voice) => {
    const next: ReadingVoice = voice === 'serif' || voice === 'mixed' ? voice : 'sans';
    try {
      localStorage.setItem('cure:reading-voice', next);
    } catch {
      // ignore
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.readingVoice = next;
    }
    set({ readingVoice: next });
  },

  toggleReadingVoice: () => {
    const cur = get().readingVoice;
    const next: ReadingVoice = cur === 'sans' ? 'serif' : cur === 'serif' ? 'mixed' : 'sans';
    get().setReadingVoice(next);
  },

  setReadingScale: (scale) => {
    const next: ReadingScale = scale === 'compact' || scale === 'relaxed' ? scale : 'standard';
    try {
      localStorage.setItem('cure:reading-scale', next);
    } catch {
      // ignore
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.readingScale = next;
    }
    set({ readingScale: next });
  },

  openCommandPalette: (scope = 'global') => set({ commandPaletteOpen: true, commandPaletteScope: scope }),
  closeCommandPalette: () => set({ commandPaletteOpen: false }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),

  setTypingFocus: (active) => {
    if (get().typingFocus === active) return;
    if (active) document.body.dataset.typingFocus = 'true';
    else delete document.body.dataset.typingFocus;
    set({ typingFocus: active });
  },

  requestScrollToPlacement: (placementId) =>
    set((s) => ({
      scrollToPlacementRequest: { placementId, nonce: (s.scrollToPlacementRequest?.nonce ?? 0) + 1 }
    })),

  requestFitView: () => set((s) => ({ fitViewNonce: s.fitViewNonce + 1 })),

  reconcileVaultEntities: ({ deskIds, leafIds, sourceIds, fallbackDeskId, fullReset }) => {
    let resolvedDeskId: string | null = null;
    set((s) => {
      const validTabs = s.tabs.filter((t) => deskIds.has(t.deskId));
      const keepActive = s.activeDeskId && deskIds.has(s.activeDeskId) ? s.activeDeskId : null;
      const nextActive = keepActive ?? validTabs[0]?.deskId ?? fallbackDeskId;
      resolvedDeskId = nextActive;
      const nextTabs =
        nextActive && !validTabs.some((t) => t.deskId === nextActive)
          ? [...validTabs, { id: `tab:${nextActive}`, deskId: nextActive }]
          : validTabs;
      const switchedDesk = nextActive !== s.activeDeskId;
      const validActiveSource =
        s.activeSourceId && sourceIds.has(s.activeSourceId) ? s.activeSourceId : null;
      const nextInspector = fullReset
        ? s.inspectorLeafId && leafIds.has(s.inspectorLeafId)
          ? s.inspectorLeafId
          : null
        : s.inspectorLeafId;
      return {
        tabs: nextTabs,
        activeDeskId: nextActive,
        ...(switchedDesk && !fullReset ? { page: 'desk' as const } : {}),
        ...(fullReset && s.page === 'reading' && !validActiveSource ? { page: 'desk' as const } : {}),
        activeSourceId: validActiveSource,
        readingJumpRequest:
          s.readingJumpRequest && sourceIds.has(s.readingJumpRequest.sourceId) && !fullReset
            ? s.readingJumpRequest
            : null,
        inspectorLeafId: nextInspector,
        ...(fullReset || switchedDesk
          ? {
              selectedPlacementIds: new Set<string>(),
              selectedFolioIds: new Set<string>(),
              selectedThreadId: null,
              focusingPlacementId: null,
              hoveredLeafId: null,
              scrollToPlacementRequest: null
            }
          : {})
      };
    });
    return resolvedDeskId;
  }
}));
