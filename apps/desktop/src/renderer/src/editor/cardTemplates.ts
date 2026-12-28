/**
 * Structured academic card templates for `/` slash commands in CureEditor,
 * backed directly by `@cure/core`'s `STARTER_CARD_TEMPLATES`.
 */

import { STARTER_CARD_TEMPLATES, type StarterCardTemplateId } from '@cure/core';
import type { Editor } from '@tiptap/core';
import { BookOpen, Columns2, FlaskConical, Scale, type LucideIcon } from 'lucide-react';
import { markdownToHtml } from './markdownCodec';

export interface AcademicCardTemplateDef {
  id: string;
  label: string;
  summary: string;
  keywords: string;
  icon: LucideIcon;
  contentMd: string;
}

const TEMPLATE_ICONS: Readonly<Record<StarterCardTemplateId, LucideIcon>> = {
  'literature-reading': BookOpen,
  'cornell-note': Columns2,
  'hypothesis-evidence': Scale,
  'experiment-log': FlaskConical
};

export function getAcademicCardTemplates(): readonly AcademicCardTemplateDef[] {
  return STARTER_CARD_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    label: tpl.title,
    summary: tpl.summary,
    keywords: `template 模板 ${tpl.keywords}`,
    icon: TEMPLATE_ICONS[tpl.id] ?? BookOpen,
    contentMd: tpl.markdown
  }));
}

export function insertAcademicCardTemplate(editor: Editor, contentMd: string): void {
  editor.chain().focus().insertContent(markdownToHtml(contentMd)).run();
}
