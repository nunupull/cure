import { ydocHub } from '../../store/ydocHub';

/**
 * Synchronizes an unlinked-mention `[[targetTitle]]` conversion into a source leaf's Yjs Y.Doc
 * whenever binary CRDT state is already hydrated or staged, keeping live editors in sync.
 */
export async function syncWikilinkIntoYDocIfPresent(
  sourceLeafId: string,
  matchedText: string,
  targetTitle: string
): Promise<string | null> {
  const Y = await ydocHub.loadYjs();
  const managed = ydocHub.getOrCreate(sourceLeafId, Y);
  if (!managed.hasBinaryHistory && !managed.seededFromMarkdown) {
    ydocHub.destroyLeaf(sourceLeafId);
    return null;
  }
  const cleanTarget = targetTitle.trim();
  const needleLower = matchedText.toLowerCase();
  let replaced = false;

  const walk = (container: { length: number; get: (idx: number) => unknown }): void => {
    for (let i = 0; i < container.length && !replaced; i++) {
      const child = container.get(i);
      if (child instanceof Y.XmlText) {
        const str = child.toString();
        const lower = str.toLowerCase();
        let pos = 0;
        while (pos <= lower.length - needleLower.length) {
          const idx = lower.indexOf(needleLower, pos);
          if (idx === -1) break;
          const before = str.slice(Math.max(0, idx - 2), idx);
          const after = str.slice(idx + matchedText.length, idx + matchedText.length + 2);
          if (!before.endsWith('[[') && !after.startsWith(']]')) {
            child.delete(idx, matchedText.length);
            child.insert(idx, `[[${cleanTarget}]]`);
            replaced = true;
            break;
          }
          pos = idx + 1;
        }
      } else if (child instanceof Y.XmlElement && child.nodeName !== 'code_block') {
        walk(child);
      }
    }
  };

  managed.doc.transact(() => {
    walk(managed.doc.getXmlFragment('content'));
  }, 'inspector-wikilink');

  if (!replaced) return null;
  ydocHub.markHasBinaryHistory(sourceLeafId, Y);
  return ydocHub.encodeFullState(sourceLeafId, Y);
}
