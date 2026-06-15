// Fetch wrapper for D45 endpoints. BFF (topology B2): auth rides the httpOnly
// session cookie (the global fetchAuthed shim adds credentials:'include'), so no
// Authorization header. Unwraps the platform's `{ success, data, metadata }` envelope.

export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.success) {
    const message = body?.detail || body?.error?.message || `HTTP ${res.status}: ${res.statusText}`
    throw new ApiError(res.status, message, body)
  }
  return body.data as T
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { ...(extra ?? {}) }
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: authHeaders() })
  return unwrap<T>(res)
}

export async function apiPut<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  })
  return unwrap<T>(res)
}

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return unwrap<T>(res)
}
