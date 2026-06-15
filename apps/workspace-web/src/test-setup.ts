// Minimal localStorage for the node test env so zustand's `persist` middleware works (and is testable).
class MemStorage {
  private m = new Map<string, string>()
  get length() { return this.m.size }
  key(i: number) { return [...this.m.keys()][i] ?? null }
  getItem(k: string) { return this.m.get(k) ?? null }
  setItem(k: string, v: string) { this.m.set(k, String(v)) }
  removeItem(k: string) { this.m.delete(k) }
  clear() { this.m.clear() }
}
if (!('localStorage' in globalThis)) {
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = new MemStorage() as unknown as Storage
}
