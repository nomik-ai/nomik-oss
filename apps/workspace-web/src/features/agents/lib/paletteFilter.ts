interface FilterableItem {
  label: string
  sub?: string
}

// Substring + subsequence fuzzy match. Returns 0 for "no match", 1.0 for
// exact, then progressively lower for prefix / substring / subsequence with
// a small position penalty so earlier matches outrank later ones.
export function fuzzyScore(text: string, query: string): number {
  if (!query) return 0
  const t = text.toLowerCase()
  const q = query.toLowerCase()
  if (t === q) return 1.0
  if (t.startsWith(q)) return 0.85
  const subIdx = t.indexOf(q)
  if (subIdx >= 0) return 0.7 - subIdx * 0.001
  let li = 0
  for (let qi = 0; qi < q.length; qi++) {
    const found = t.indexOf(q[qi], li)
    if (found === -1) return 0
    li = found + 1
  }
  return 0.3
}

export function filterPaletteItems<T extends FilterableItem>(
  items: readonly T[],
  query: string,
  limit = 12,
): T[] {
  const t = query.trim().toLowerCase()
  if (!t) return items.slice(0, limit)
  // Label uses fuzzy (subsequence-tolerant); sub stays substring-only — sub
  // text is descriptive and subsequence-matching it produces noisy results.
  return items
    .map((item) => {
      const labelScore = fuzzyScore(item.label, t)
      const subScore = item.sub && item.sub.toLowerCase().includes(t) ? 0.4 : 0
      return { item, score: Math.max(labelScore, subScore) }
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item)
}
