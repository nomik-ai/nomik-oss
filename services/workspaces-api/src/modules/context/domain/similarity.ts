// 🟢 DOMAIN LAYER — string similarity for fuzzy entity resolution (cheap tier, zero-dep, no sidecar).
// Jaro-Winkler: the textbook record-linkage metric (0..1), boosted for a shared prefix — strong on human
// names ("Jon Smith" ≈ "John Smith"). Pure, deterministic.

export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const window = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array(a.length).fill(false);
  const bm = new Array(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const lo = Math.max(0, i - window), hi = Math.min(i + window + 1, b.length);
    for (let j = lo; j < hi; j++) if (!bm[j] && a[i] === b[j]) { am[i] = bm[j] = true; matches++; break; }
  }
  if (!matches) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < a.length; i++) if (am[i]) { while (!bm[k]) k++; if (a[i] !== b[k]) t++; k++; }
  t /= 2;
  const jaro = (matches / a.length + matches / b.length + (matches - t) / matches) / 3;
  let prefix = 0;
  for (let i = 0; i < Math.min(4, a.length, b.length); i++) { if (a[i] === b[i]) prefix++; else break; }
  return jaro + prefix * 0.1 * (1 - jaro);
}
