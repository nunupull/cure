export const INK_COLORS: ReadonlyArray<{ id: string; label: string; value: string }> = [
  { id: 'soot', label: '黑色', value: 'var(--ink-primary)' },
  { id: 'seal', label: '红色', value: 'var(--accent-seal)' },
  { id: 'indigo', label: '蓝色', value: 'var(--accent-indigo)' },
  { id: 'moss', label: '绿色', value: 'var(--sem-success)' }
];

export const INK_SIZES = [
  { id: 'fine', label: '细', value: 3 },
  { id: 'medium', label: '中', value: 6 },
  { id: 'bold', label: '粗', value: 11 }
] as const;
