import { BookOpen } from 'lucide-react';
import type { CitationStyle, CompiledBibliographyEntry } from '@cure/core';

export interface ManuscriptReferencesSectionProps {
  entries: readonly CompiledBibliographyEntry[];
  citationStyle: CitationStyle;
  onCitationStyleChange: (next: CitationStyle) => void;
  onOpenSource: (sourceId: string) => void;
  dimmed?: boolean;
}

function renderReferenceFormattedSpans(formattedText: string): React.ReactNode[] {
  const parts = formattedText.split(/(\*[^*\n]+\*)/g);
  return parts.map((seg, idx) =>
    seg.length >= 3 && seg.startsWith('*') && seg.endsWith('*') ? (
      <em key={idx} className="italic">
        {seg.slice(1, -1)}
      </em>
    ) : (
      <span key={idx}>{seg}</span>
    )
  );
}

export function ManuscriptReferencesSection({
  entries,
  citationStyle,
  onCitationStyleChange,
  onOpenSource,
  dimmed = false
}: ManuscriptReferencesSectionProps) {
  if (entries.length === 0) return null;

  return (
    <section
      aria-label="参考文献"
      className={`mt-12 border-t border-[var(--hairline)] pt-6 transition-opacity duration-200 ${
        dimmed ? 'opacity-40 hover:opacity-100' : 'opacity-100'
      }`}
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2
          className="text-[20px] font-semibold text-ink-secondary"
          style={{ fontFamily: 'var(--font-heading, var(--font-reading))' }}
        >
          参考文献
        </h2>

        <div className="cure-no-print inline-flex items-center gap-0.5 rounded-[8px] bg-sunken p-[3px] text-[12px]">
          <button
            type="button"
            aria-pressed={citationStyle === 'gbt7714'}
            onClick={() => onCitationStyleChange('gbt7714')}
            className="rounded-[5px] px-2 py-0.5 font-medium transition-colors"
            style={{
              backgroundColor: citationStyle === 'gbt7714' ? 'var(--surface-paper)' : 'transparent',
              color: citationStyle === 'gbt7714' ? 'var(--ink-primary)' : 'var(--ink-muted)',
              boxShadow: citationStyle === 'gbt7714' ? 'var(--shadow-leaf)' : 'none'
            }}
          >
            GB/T 7714
          </button>
          <button
            type="button"
            aria-pressed={citationStyle === 'apa7'}
            onClick={() => onCitationStyleChange('apa7')}
            className="rounded-[5px] px-2 py-0.5 font-medium transition-colors"
            style={{
              backgroundColor: citationStyle === 'apa7' ? 'var(--surface-paper)' : 'transparent',
              color: citationStyle === 'apa7' ? 'var(--ink-primary)' : 'var(--ink-muted)',
              boxShadow: citationStyle === 'apa7' ? 'var(--shadow-leaf)' : 'none'
            }}
          >
            APA 7
          </button>
        </div>
      </div>

      <ol className="cure-tabular flex flex-col gap-2.5 text-[14px] leading-[1.68] text-ink-secondary tabular-nums">
        {entries.map((entry) => (
          <li
            key={entry.citekey}
            className="group/bib flex items-start justify-between gap-3 rounded-[var(--radius-xs)] py-0.5"
          >
            <span className="pl-7 -indent-7" style={{ fontFamily: 'var(--font-reading)' }}>
              {renderReferenceFormattedSpans(entry.formattedText)}
            </span>
            <span className="cure-no-print flex shrink-0 items-center gap-1.5">
              <span className="rounded-[var(--radius-xs)] bg-sunken px-1.5 py-0.5 font-mono text-[12px] text-ink-muted">
                @{entry.citekey}
              </span>
              {entry.sourceId && (
                <button
                  type="button"
                  title="打开文献原文"
                  onClick={() => onOpenSource(entry.sourceId!)}
                  className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px] text-[var(--accent-indigo)]"
                >
                  <BookOpen size={12} strokeWidth={1.65} />
                  <span>原文</span>
                </button>
              )}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
