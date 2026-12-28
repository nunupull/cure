import {
  BookMarked,
  BookOpen,
  BookmarkPlus,
  CalendarDays,
  Columns2,
  Grid2x2,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Library,
  Map as MapIcon,
  Maximize,
  Network,
  Palette,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Settings,
  Table2,
  Type,
  type LucideIcon
} from 'lucide-react';
import { toast } from 'sonner';
import { STARTER_DESK_TEMPLATES, formatDaybookDate, type ViewMode } from '@cure/core';
import {
  PAPER_STOCKS,
  READING_SCALES,
  READING_VOICES,
  type PaperStockId,
  type ReadingScale,
  type ReadingVoice
} from '@cure/design-tokens/paper-stocks';
import type { PrimaryPage } from '../../store/uiStore';
import {
  applyDeskTemplateToVault,
  saveCurrentDeskAsUserTemplate,
  type SavedUserDeskTemplate
} from '../../store/vault/bundleBenchmarkActions';
import { createSubDeskAndPlacePortal, useSubDeskNavStore } from '../desk/subDeskActions';

export interface AppearanceStoreSlice {
  paperStock?: PaperStockId;
  setPaperStock?: (stock: PaperStockId) => void;
  readingVoice: string;
  setReadingVoice?: (voice: ReadingVoice) => void;
  toggleReadingVoice: () => void;
  readingScale?: ReadingScale;
  setReadingScale?: (scale: ReadingScale) => void;
}

export interface PaletteAppearanceAction {
  id: string;
  label: string;
  keywords: string;
  hint?: string;
  active?: boolean;
  icon: LucideIcon;
  run: () => void;
}

export function buildAppearancePaletteActions(
  ui: AppearanceStoreSlice
): PaletteAppearanceAction[] {
  const currentPaper = ui.paperStock ?? 'xuan';
  const currentVoice = (ui.readingVoice as ReadingVoice) || 'sans';
  const currentScale = ui.readingScale ?? 'standard';

  const paperActions: PaletteAppearanceAction[] = PAPER_STOCKS.map((stock) => ({
    id: `paper:${stock.id}`,
    label: `切换纸张底色：${stock.label}（${stock.caption}）`,
    keywords: `paper stock theme 纸张 底色 色盘 外观 ${stock.id} ${stock.label} ${stock.caption}`,
    hint: currentPaper === stock.id ? '当前' : stock.id,
    active: currentPaper === stock.id,
    icon: Palette,
    run: () => {
      if (ui.setPaperStock) ui.setPaperStock(stock.id);
      else {
        try { localStorage.setItem('cure:paper-stock', stock.id); } catch {}
        document.documentElement.dataset.paper = stock.id;
      }
    }
  }));

  const voiceActions: PaletteAppearanceAction[] = READING_VOICES.map((voice) => ({
    id: `voice:${voice.id}`,
    label: `切换阅读字体：${voice.label}`,
    keywords: `font voice typography 字体 排版 衬线 无衬线 混排 ${voice.id} ${voice.label}`,
    hint: currentVoice === voice.id ? '当前' : voice.id,
    active: currentVoice === voice.id,
    icon: Type,
    run: () => {
      if (ui.setReadingVoice) ui.setReadingVoice(voice.id);
      else {
        try { localStorage.setItem('cure:reading-voice', voice.id); } catch {}
        document.documentElement.dataset.readingVoice = voice.id;
      }
    }
  }));

  const scaleActions: PaletteAppearanceAction[] = READING_SCALES.map((scale) => ({
    id: `scale:${scale.id}`,
    label: `切换阅读字号档位：${scale.label}`,
    keywords: `font size scale density 字号 档位 行距 紧凑 标准 宽松 舒展 ${scale.id} ${scale.label}`,
    hint: currentScale === scale.id ? '当前' : scale.id,
    active: currentScale === scale.id,
    icon: SlidersHorizontal,
    run: () => {
      if (ui.setReadingScale) ui.setReadingScale(scale.id);
      else {
        try { localStorage.setItem('cure:reading-scale', scale.id); } catch {}
        document.documentElement.dataset.readingScale = scale.id;
      }
    }
  }));

  return [
    ...paperActions,
    ...voiceActions,
    ...scaleActions,
    {
      id: 'voice-cycle',
      label: '循环切换阅读字体（无衬线 / 衬线 / 混排）',
      keywords: 'font serif sans mixed 字体 衬线 无衬线 混排 排版',
      icon: Type,
      run: () => ui.toggleReadingVoice()
    }
  ];
}

export function buildAllPaletteCommands(params: {
  activeDeskId: string | null;
  savedTemplates: readonly SavedUserDeskTemplate[];
  appearanceActions: readonly PaletteAppearanceAction[];
  openDesk: (deskId: string) => void;
  setViewMode: (mode: ViewMode) => void;
  setPage: (page: PrimaryPage) => void;
  setDaybookDate: (iso: string) => void;
  setAssistantOpen: (open: boolean) => void;
  toggleDotGrid: () => void;
  toggleMinimap: () => void;
  requestFitView: () => void;
  setSettingsOpen: (open: boolean) => void;
}): PaletteAppearanceAction[] {
  const {
    activeDeskId,
    savedTemplates,
    appearanceActions,
    openDesk,
    setViewMode,
    setPage,
    setDaybookDate,
    setAssistantOpen,
    toggleDotGrid,
    toggleMinimap,
    requestFitView,
    setSettingsOpen
  } = params;
  const switchView = (mode: ViewMode): void => {
    if (activeDeskId) openDesk(activeDeskId);
    setViewMode(mode);
  };

  return [
    { id: 'view-desk', label: '切换白板视图', keywords: 'desk canvas whiteboard 白板 画布 空间', hint: 'Ctrl+1', icon: LayoutDashboard, run: () => switchView('desk') },
    { id: 'split', label: '切换左右分屏对照', keywords: 'split 分屏 对照 双栏 白板 笔记 长文', hint: 'Ctrl+2', icon: Columns2, run: () => switchView('split') },
    { id: 'view-manuscript', label: '切换笔记手稿视图', keywords: 'manuscript note draft 笔记 手稿 长文 连续成稿', hint: 'Ctrl+3', icon: BookOpen, run: () => switchView('manuscript') },
    { id: 'mindmap', label: '切换脑图视图', keywords: 'mindmap 脑图 思维导图 树图', hint: 'Ctrl+4', icon: Network, run: () => switchView('mindmap') },
    { id: 'view-graph', label: '切换知识图谱视图', keywords: 'graph network relation 知识图谱 图谱 关系网 双链', hint: 'Ctrl+5', icon: Share2, run: () => switchView('graph') },
    { id: 'reading', label: '打开书摘（PDF / 文档 / 网页）', keywords: 'pdf doc docx web 书摘 阅读 文献 文档 网页 剪藏 摘录', icon: BookMarked, run: () => setPage('reading') },
    { id: 'daybook', label: '打开日记', keywords: 'daybook journal diary daily 日记 日志 每日', hint: 'Ctrl+D', icon: CalendarDays, run: () => { setDaybookDate(formatDaybookDate(new Date())); setPage('daybook'); } },
    { id: 'ledger', label: '打开表格与看板', keywords: 'ledger table kanban 表格 看板 数据库 列表', hint: 'Ctrl+L', icon: Table2, run: () => setPage('ledger') },
    { id: 'library', label: '打开卡片库（全部卡片）', keywords: 'library all cards 卡片库 全部 卡片', icon: Library, run: () => setPage('library') },
    { id: 'unplaced-cards', label: '查看未入板卡片', keywords: 'unplaced inbox orphan 未入板 未放入 收集箱 游离 卡片库', icon: Library, run: () => { useSubDeskNavStore.getState().setLibraryFilterIntent('unplaced'); setPage('library'); } },
    ...(activeDeskId
      ? [
          { id: 'create-subdesk', label: '在当前白板新建子白板', keywords: 'subdesk portal nested board 子白板 嵌套 分层 子课题', icon: Layers, run: () => { createSubDeskAndPlacePortal({ hostDeskId: activeDeskId }); } },
          {
            id: 'save-desk-template',
            label: '保存当前白板为复用模板',
            keywords: 'template save board 模板 保存 复用 白板结构',
            icon: BookmarkPlus,
            run: () => {
              const saved = saveCurrentDeskAsUserTemplate(activeDeskId);
              if (saved) toast.success(`已保存白板模板「${saved.title}」`);
            }
          }
        ]
      : []),
    ...STARTER_DESK_TEMPLATES.map((tpl) => ({
      id: `tpl:${tpl.id}`,
      label: `从模板新建白板：${tpl.title}`,
      keywords: `template 模板 ${tpl.title} ${tpl.keywords}`,
      icon: LayoutTemplate,
      run: () => {
        const d = applyDeskTemplateToVault(tpl);
        toast.success(`已新建模板白板「${d.title}」`);
      }
    })),
    ...savedTemplates.map((st) => ({
      id: `user-tpl:${st.id}`,
      label: `从自定义模板新建：${st.title}`,
      keywords: `template 自定义 模板 ${st.title}`,
      icon: LayoutTemplate,
      run: () => {
        const d = applyDeskTemplateToVault(st.bundle, { titleOverride: st.title });
        toast.success(`已新建白板「${d.title}」`);
      }
    })),
    ...appearanceActions,
    { id: 'ai', label: '打开 AI 助手', keywords: 'ai assistant 助手', hint: 'Ctrl+J', icon: Sparkles, run: () => setAssistantOpen(true) },
    { id: 'grid', label: '显示 / 隐藏点阵背景', keywords: 'grid dot 点阵 网格', icon: Grid2x2, run: () => toggleDotGrid() },
    { id: 'minimap', label: '显示 / 隐藏小地图', keywords: 'minimap 小地图 缩略图', icon: MapIcon, run: () => toggleMinimap() },
    { id: 'fit', label: '全局居中视野', keywords: 'fit zoom 居中 适配', hint: 'Shift+1', icon: Maximize, run: () => requestFitView() },
    { id: 'settings', label: '同步与设置', keywords: 'settings sync e2ee import export 设置 同步 导入 导出', icon: Settings, run: () => setSettingsOpen(true) }
  ];
}
