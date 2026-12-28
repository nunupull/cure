/**
 * Toggles the Nth GFM task list checkbox (`- [ ]` <-> `- [x]`) directly in Markdown
 * without pulling `turndown` or `@tiptap` into the cold-start reading bundle.
 */
export function toggleNthTaskCheckbox(md: string, targetIndex: number): string {
  let idx = 0;
  return md.replace(
    /^(\s*[-*+]\s+\[)([ xX])(\])/gm,
    (full, prefix: string, mark: string, suffix: string) => {
      const match = idx === targetIndex;
      idx += 1;
      if (!match) return full;
      return `${prefix}${mark === ' ' ? 'x' : ' '}${suffix}`;
    }
  );
}
