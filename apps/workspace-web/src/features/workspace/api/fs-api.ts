// Typed client for the Workspace IDE /fs API (runtime-api). Relative base URL → Vite proxy in dev,
// same-origin in prod (mirrors agent-messaging-api.ts).
import type { FsScope, ListResult, FileBlob, SearchHit, WriteResult, FsChange, DirEntry } from '@/shared/lib/fs-provider'
import { wsUrl } from '@/shared/lib/ws'
import { withAuth } from '@/shared/api/auth-headers'

class FsApiClient {
  private baseUrl = import.meta.env.VITE_API_BASE_URL || ''
  // One shared watch socket fans out to all subscribers; opened on first subscribe, closed on last.
  private watchListeners = new Set<(e: FsChange) => void>()
  private watchSocket: WebSocket | null = null
  private watchReconnect: ReturnType<typeof setTimeout> | null = null

  private async unwrap<T>(res: Response): Promise<T> {
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.success) {
      const err = new Error(body?.detail || body?.error?.message || `HTTP ${res.status}: ${res.statusText}`) as Error & { status?: number }
      err.status = res.status // lets callers skip retrying a definitive 4xx (e.g. 404 not-found)
      throw err
    }
    return body.data as T
  }

  private qs(scope: FsScope, id: string | null, extra: Record<string, string | undefined> = {}): string {
    const p = new URLSearchParams({ scope })
    if (id) p.set('id', id)
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) p.set(k, v)
    return p.toString()
  }

  async listAgents(): Promise<string[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/agents`, { headers: withAuth() })
    return this.unwrap<string[]>(res)
  }

  // Live container FS (read-only) — path is relative to the container root.
  async containerList(agentId: string, path: string): Promise<ListResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/container/list?${new URLSearchParams({ agentId, path }).toString()}`, { headers: withAuth() })
    const data = await this.unwrap<{ agentId: string; path: string; entries: DirEntry[] }>(res)
    return { scope: 'agent', id: agentId, path: data.path, entries: data.entries }
  }

  async containerRead(agentId: string, path: string): Promise<FileBlob> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/container/read?${new URLSearchParams({ agentId, path }).toString()}`, { headers: withAuth() })
    return this.unwrap<FileBlob>(res)
  }

  async list(scope: FsScope, id: string | null, path: string, hidden?: boolean): Promise<ListResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/list?${this.qs(scope, id, { path, hidden: hidden ? 'true' : undefined })}`, { headers: withAuth() })
    return this.unwrap<ListResult>(res)
  }

  async read(scope: FsScope, id: string | null, path: string): Promise<FileBlob> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/read?${this.qs(scope, id, { path })}`, { headers: withAuth() })
    return this.unwrap<FileBlob>(res)
  }

  async search(scope: FsScope, id: string | null, query: string): Promise<SearchHit[]> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/search?${this.qs(scope, id, { q: query })}`, { headers: withAuth() })
    return this.unwrap<SearchHit[]>(res)
  }

  async write(scope: FsScope, id: string | null, path: string, content: string): Promise<WriteResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/write?${this.qs(scope, id, { path })}`, {
      method: 'PUT',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content }),
    })
    return this.unwrap<WriteResult>(res)
  }

  // Upload raw file bytes into the shared uploads folder (octet-stream so the global JSON parser ignores
  // it and the route-level express.raw collects the bytes). Returns the workspace path to drop in a message.
  async upload(file: File): Promise<WriteResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/octet-stream' }),
      body: file,
    })
    return this.unwrap<WriteResult>(res)
  }

  // Copy a (possibly private) workspace file into the shared uploads folder so peers can read it.
  async copyToShared(scope: FsScope, id: string | null, path: string): Promise<WriteResult> {
    const res = await fetch(`${this.baseUrl}/api/sandbox/fs/copy`, {
      method: 'POST',
      headers: withAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ scope, id, path }),
    })
    return this.unwrap<WriteResult>(res)
  }

  // Direct URL for <img>/<iframe> (raw image or PDF bytes) — not unwrapped; the browser fetches it.
  // BFF (topology B2): the browser auto-attaches the httpOnly session cookie to these direct GETs
  // (same-site to runtime-api), so no ?token= is needed.
  rawUrl(scope: FsScope, id: string | null, path: string): string {
    return `${this.baseUrl}/api/sandbox/fs/raw?${this.qs(scope, id, { path })}`
  }

  // Direct URL to download ANY (non-denied) file as an attachment — for types the viewer can't render inline.
  downloadUrl(scope: FsScope, id: string | null, path: string): string {
    return `${this.baseUrl}/api/sandbox/fs/raw?${this.qs(scope, id, { path, download: '1' })}`
  }

  // Live change feed. Multiple callers share one socket; the backend only watches while connected.
  watch(onChange: (e: FsChange) => void): () => void {
    this.watchListeners.add(onChange)
    this.openWatchSocket()
    return () => {
      this.watchListeners.delete(onChange)
      if (this.watchListeners.size === 0) this.closeWatchSocket()
    }
  }

  private openWatchSocket(): void {
    if (this.watchSocket || this.watchListeners.size === 0) return
    const ws = new WebSocket(wsUrl('/api/sandbox/fs/watch'))
    this.watchSocket = ws
    ws.onmessage = (ev) => {
      try {
        const change = JSON.parse(ev.data as string) as FsChange
        for (const fn of this.watchListeners) fn(change)
      } catch { /* ignore malformed frame */ }
    }
    ws.onclose = () => {
      this.watchSocket = null
      // Reconnect (once) while anyone is still listening — rides out a backend reload.
      if (this.watchListeners.size > 0 && !this.watchReconnect) {
        this.watchReconnect = setTimeout(() => { this.watchReconnect = null; this.openWatchSocket() }, 2000)
      }
    }
    ws.onerror = () => ws.close()
  }

  private closeWatchSocket(): void {
    if (this.watchReconnect) { clearTimeout(this.watchReconnect); this.watchReconnect = null }
    this.watchSocket?.close()
    this.watchSocket = null
  }
}

export const fsApi = new FsApiClient()
