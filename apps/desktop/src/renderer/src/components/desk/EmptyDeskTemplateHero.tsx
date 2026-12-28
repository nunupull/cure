import { useMemo } from 'react';
import { Bookmark, FileText, LayoutTemplate } from 'lucide-react';
import { toast } from 'sonner';
import {
  STARTER_CARD_TEMPLATES,
  STARTER_DESK_TEMPLATES,
  type StarterCardTemplate,
  type StarterDeskTemplate
} from '@cure/core';
import {
  applyDeskTemplateToVault,
  loadSavedUserDeskTemplates,
  type SavedUserDeskTemplate
} from '../../store/vault/bundleBenchmarkActions';
import { useVaultStore } from '../../store/vaultStore';

export function EmptyDeskTemplateHero({ deskId }: { deskId: string }) {
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const desksSize = useVaultStore((s) => s.desks.size);

  const savedTemplates = useMemo<SavedUserDeskTemplate[]>(
    () => loadSavedUserDeskTemplates().slice(0, 4),
    [deskId, desksSize]
  );

  const handleApplyDeskTemplate = (tpl: StarterDeskTemplate): void => {
    applyDeskTemplateToVault(tpl, { populateEmptyDeskId: deskId });
    toast.success(`已套用白板模板「${tpl.title}」`);
  };

  const handleApplySavedTemplate = (tpl: SavedUserDeskTemplate): void => {
    applyDeskTemplateToVault(tpl.bundle, {
      populateEmptyDeskId: deskId,
      titleOverride: tpl.title
    });
    toast.success(`已套用自定义模板「${tpl.title}」`);
  };

  const handleInsertCardTemplate = (tpl: StarterCardTemplate): void => {
    createLeafOnDesk(deskId, {
      title: tpl.title,
      initialMd: tpl.markdown,
      tags: [...tpl.tags],
      tint: tpl.tint,
      focus: true
    });
    toast.success(`已新建「${tpl.title}」`);
  };

  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6">
      <div
        data-testid="cure-empty-desk-templates"
        className="pointer-events-auto flex w-full max-w-2xl flex-col items-center text-center"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <p className="text-[15px] font-semibold text-ink">白板还是空的</p>
        <p className="mt-1 text-[13px] text-ink-secondary">
          双击空白处或按 N 新建卡片，拖入任意文件，或直接套用下方研究模板
        </p>

        <div
          role="group"
          aria-label="研究白板模板"
          className="mt-5 grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-2"
        >
          {STARTER_DESK_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              onClick={() => handleApplyDeskTemplate(tpl)}
              className="cure-wash flex flex-col gap-1 rounded-[var(--radius-md)] border border-[var(--hairline-strong)] bg-paper/92 px-3.5 py-2.5 text-left transition-colors hover:border-[var(--accent-seal)]"
              style={{ boxShadow: 'var(--shadow-leaf)' }}
            >
              <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                <LayoutTemplate size={13.5} className="shrink-0 text-[var(--accent-seal)]" />
                <span>{tpl.title}</span>
              </span>
              <span className="line-clamp-2 text-[12px] leading-snug text-ink-secondary">
                {tpl.summary}
              </span>
            </button>
          ))}
        </div>

        <div
          role="group"
          aria-label="结构化卡片模板"
          className="mt-3 flex flex-wrap items-center justify-center gap-1.5"
        >
          {STARTER_CARD_TEMPLATES.map((cardTpl) => (
            <button
              key={cardTpl.id}
              type="button"
              onClick={() => handleInsertCardTemplate(cardTpl)}
              className="cure-wash inline-flex items-center gap-1 rounded-full border border-[var(--hairline-strong)] bg-paper/90 px-2.5 py-1 text-[12px] font-medium text-ink-secondary hover:border-[var(--accent-indigo)] hover:text-[var(--accent-indigo)]"
            >
              <FileText size={12} className="shrink-0" />
              <span>{cardTpl.title}</span>
            </button>
          ))}
        </div>

        {savedTemplates.length > 0 && (
          <div
            role="group"
            aria-label="已保存的自定义白板模板"
            className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5"
          >
            {savedTemplates.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => handleApplySavedTemplate(st)}
                className="cure-wash inline-flex items-center gap-1 rounded-full border border-[var(--hairline)] bg-sunken/80 px-2.5 py-1 text-[12px] font-medium text-ink-secondary hover:text-ink"
              >
                <Bookmark size={11.5} className="shrink-0 text-[var(--accent-seal)]" />
                <span>{st.title}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
