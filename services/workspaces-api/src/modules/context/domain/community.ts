// 🟢 DOMAIN LAYER — community refinement: split a co-participation BLOB into its real sub-matters.
//
// Label propagation (DiscoverContexts) is fast but famous for fusing weakly-connected sub-communities
// into one monster cluster — the "Gabriel Datlas Gmt" blob (a VC + a lawyer + consultants, glued by a
// few accidental shared threads). The fix is the textbook one: re-examine each community with MODULARITY
// optimization (one Louvain level) and split it ONLY when it genuinely separates — i.e. the sub-groups
// are nearly disconnected (a weak bridge), not a cohesive matter that merely has internal structure.
// Conservative BY DESIGN: a dense venture stays one context (never fragmented); two unrelated matters
// accidentally bridged by one person fall apart. Pure TS — no I/O, deterministic, unit-testable.

/** Weighted undirected adjacency: node → (neighbour → weight). Symmetric (both directions present). */
export type Adjacency = Map<string, Map<string, number>>;

/** One level of Louvain modularity optimization (the local-moving phase). Deterministic: nodes are
 *  processed in sorted order, a node only moves on a STRICTLY greater modularity gain, candidate
 *  communities are scanned in id order. Returns node → community id. */
export function louvainLevel(adj: Adjacency): Map<string, number> {
  const nodes = [...adj.keys()].sort();
  const k = new Map<string, number>(); // weighted degree
  let twoM = 0;
  for (const n of nodes) {
    let deg = 0;
    for (const w of adj.get(n)!.values()) deg += w;
    k.set(n, deg);
    twoM += deg;
  }
  const comm = new Map<string, number>();
  nodes.forEach((n, i) => comm.set(n, i));
  if (twoM <= 0) return comm; // no edges → every node isolated

  const sigmaTot = new Map<number, number>();
  nodes.forEach((n, i) => sigmaTot.set(i, k.get(n)!));

  let improved = true;
  for (let round = 0; improved && round < 50; round++) {
    improved = false;
    for (const n of nodes) {
      const kn = k.get(n)!;
      const cn = comm.get(n)!;
      sigmaTot.set(cn, (sigmaTot.get(cn) ?? 0) - kn); // pull n out of its community

      const wTo = new Map<number, number>(); // weight from n into each neighbouring community
      for (const [nb, w] of adj.get(n)!) {
        const cb = comm.get(nb)!;
        wTo.set(cb, (wTo.get(cb) ?? 0) + w);
      }
      let best = cn;
      let bestGain = (wTo.get(cn) ?? 0) - (sigmaTot.get(cn) ?? 0) * kn / twoM;
      for (const c of [...wTo.keys()].sort((a, b) => a - b)) {
        const gain = (wTo.get(c) ?? 0) - (sigmaTot.get(c) ?? 0) * kn / twoM;
        if (gain > bestGain + 1e-12) { best = c; bestGain = gain; }
      }
      comm.set(n, best);
      sigmaTot.set(best, (sigmaTot.get(best) ?? 0) + kn);
      if (best !== cn) improved = true;
    }
  }
  return comm;
}

/** Split `members` into sub-groups ONLY when the community is a weak-bridge blob: run one Louvain level,
 *  accept the split when it yields ≥2 sub-communities AND the weight BETWEEN them is a small fraction
 *  (≤ cutMax) of the total — genuinely separable matters. Otherwise return `[members]` (leave it whole).
 *  Every member is re-assigned to the sub-group it is most strongly tied to (a bridge joins its dominant
 *  side; a zero-tie node is dropped). Returns ≥1 group; a single group means "this is one matter". */
export function splitWeakBridges(
  members: string[],
  adj: Adjacency,
  opts: { cutMax?: number; minSubSize?: number; minMembers?: number } = {},
): string[][] {
  const cutMax = opts.cutMax ?? 0.12;
  const minSubSize = opts.minSubSize ?? 2;
  const minMembers = opts.minMembers ?? 5; // only a sizeable cluster is worth splitting
  if (members.length < minMembers) return [members];

  const comm = louvainLevel(adj);
  const groups = new Map<number, string[]>();
  for (const n of members) {
    const c = comm.get(n);
    if (c === undefined) continue;
    const g = groups.get(c) ?? [];
    g.push(n);
    groups.set(c, g);
  }
  if ([...groups.values()].filter((g) => g.length >= minSubSize).length < 2) return [members];

  // cut ratio — weight crossing community boundaries vs total weight (each undirected edge once)
  let inter = 0;
  let total = 0;
  const seen = new Set<string>();
  for (const [a, nbrs] of adj) {
    for (const [b, w] of nbrs) {
      const key = a < b ? `${a}\t${b}` : `${b}\t${a}`;
      if (seen.has(key)) continue;
      seen.add(key);
      total += w;
      if (comm.get(a) !== comm.get(b)) inter += w;
    }
  }
  if (total <= 0 || inter / total > cutMax) return [members]; // too interconnected → one cohesive matter

  // re-assign every member to its strongest sub-group (bridges fall to their dominant side)
  const big = [...groups.values()].filter((g) => g.length >= minSubSize);
  const out: string[][] = big.map(() => []);
  for (const n of members) {
    let bestG = -1;
    let bestW = 0;
    big.forEach((g, gi) => {
      let w = 0;
      for (const mem of g) w += adj.get(n)?.get(mem) ?? 0;
      if (w > bestW) { bestW = w; bestG = gi; }
    });
    if (bestG >= 0) out[bestG].push(n);
  }
  const final = out.filter((g) => g.length >= minSubSize);
  return final.length >= 2 ? final : [members];
}
