// 🟦 SHARED — axios-shaped API clients, ported from console-web so the
// management features (connectors, members, billing, …) drop into workspace-web
// unchanged. Same `.get/.post/.put/.patch/.delete/.request` surface, same
// `{ data, status }` envelope, same `ApiError`/`isApiError` shape every console
// consumer expects.
//
// ONE deliberate difference from console-web's client: NO internal 401-refresh.
// workspace-web installs a GLOBAL fetch shim at boot (`installAuthedFetch`,
// shared/api/fetchAuthed.ts) that already owns silent-refresh + bounce-on-fail
// for every request to our backends. Absolute backend-origin URLs are
// classified "ours" there, so requests this client issues inherit refresh for
// free — duplicating it here would race two `/v1/auth/refresh` calls. We keep
// only: URL build (+ axios-style `params`), header merge, JSON serialize,
// timeout, JSON parse, ApiError throw.
//
// BFF (topology B2): the credential is the httpOnly session cookie via
// `credentials: 'include'`; the browser holds no token.

import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { runtimeConfig } from '@/lib/runtimeConfig'

export const ACCOUNTS_API_URL = runtimeConfig.accountsApiUrl
export const AGENTS_API_URL = runtimeConfig.agentsApiUrl
export const WORKSPACES_API_URL = runtimeConfig.workspacesApiUrl
export const RUNTIME_API_URL = runtimeConfig.runtimeApiUrl

// Preserves console-web's axios.create({ timeout: 10000 }) behavior.
const DEFAULT_TIMEOUT_MS = 10_000

export interface ApiResponse<T = any> {
  data: T
  status: number
  statusText: string
  headers: Headers
}

// axios-compat: callers may pass `{ params: {...} }`; serialized to query string.
export interface ApiRequestInit extends Omit<RequestInit, 'body'> {
  body?: BodyInit | null
  params?: Record<string, unknown>
}

// Mirrors axios's error surface (`err.response.status` / `err.response.data`) so
// console catch sites port straight across as `isApiError(err)`.
export class ApiError<T = any> extends Error {
  public readonly response?: {
    status: number
    statusText: string
    data: T
    headers: Headers
  }
  public readonly status?: number
  public readonly isApiError = true as const
  constructor(message: string, response?: ApiError<T>['response']) {
    super(message)
    this.name = 'ApiError'
    this.response = response
    this.status = response?.status
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError
}

interface ClientOptions {
  baseURL: string
  /** Inject X-Workspace-Id on every request (agents + runtime clients). */
  injectWorkspace?: boolean
}

interface ApiClient {
  get<T = any>(path: string, init?: ApiRequestInit): Promise<ApiResponse<T>>
  post<T = any>(path: string, body?: unknown, init?: ApiRequestInit): Promise<ApiResponse<T>>
  put<T = any>(path: string, body?: unknown, init?: ApiRequestInit): Promise<ApiResponse<T>>
  patch<T = any>(path: string, body?: unknown, init?: ApiRequestInit): Promise<ApiResponse<T>>
  delete<T = any>(path: string, init?: ApiRequestInit): Promise<ApiResponse<T>>
  request<T = any>(path: string, init?: ApiRequestInit): Promise<ApiResponse<T>>
}

function buildClient(opts: ClientOptions): ApiClient {
  async function run<T>(path: string, init: ApiRequestInit): Promise<ApiResponse<T>> {
    let url = path.startsWith('http') ? path : `${opts.baseURL}${path}`
    if (init.params) {
      const qs = new URLSearchParams()
      for (const [k, v] of Object.entries(init.params)) {
        if (v == null) continue
        if (Array.isArray(v)) v.forEach((item) => item != null && qs.append(k, String(item)))
        else qs.set(k, String(v))
      }
      const sep = url.includes('?') ? '&' : '?'
      const q = qs.toString()
      if (q) url = `${url}${sep}${q}`
    }

    const headers = new Headers(init.headers)
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    if (!headers.has('Accept')) headers.set('Accept', 'application/json')
    // Same rule as console's interceptor: reject LOUD if a workspace-scoped
    // client is called with no active workspace — surface the bug at the call
    // site, not as an opaque backend 400.
    if (opts.injectWorkspace && !headers.has('X-Workspace-Id')) {
      const wsId = getActiveWorkspaceId()
      if (!wsId) throw new Error('No active workspace — pick one before calling this service.')
      headers.set('X-Workspace-Id', wsId)
    }

    const ctrl = new AbortController()
    const timeoutId = setTimeout(() => ctrl.abort(), DEFAULT_TIMEOUT_MS)
    if (init.signal) {
      if (init.signal.aborted) ctrl.abort()
      else init.signal.addEventListener('abort', () => ctrl.abort(), { once: true })
    }

    let res: Response
    try {
      // `fetch` here is the global authed shim — it rewrites our backend origins,
      // attaches the cookie, and does the 401/403 silent-refresh + retry.
      res = await fetch(url, { ...init, headers, credentials: 'include', signal: ctrl.signal })
    } catch (err) {
      clearTimeout(timeoutId)
      throw new ApiError(err instanceof Error ? err.message : String(err))
    }
    clearTimeout(timeoutId)

    let body: unknown = undefined
    const ctype = res.headers.get('content-type') ?? ''
    if (res.status !== 204) {
      body = ctype.includes('application/json')
        ? await res.json().catch(() => undefined)
        : await res.text().catch(() => undefined)
    }

    if (!res.ok) {
      throw new ApiError<T>(`Request failed with status ${res.status}`, {
        status: res.status,
        statusText: res.statusText,
        data: body as T,
        headers: res.headers,
      })
    }

    return { data: body as T, status: res.status, statusText: res.statusText, headers: res.headers }
  }

  const wrap = <T>(method: string, path: string, body: unknown, init?: ApiRequestInit) => {
    const serialized: BodyInit | null | undefined =
      body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body)
    return run<T>(path, { ...init, method, body: serialized })
  }

  return {
    get: <T = any>(path: string, init?: ApiRequestInit) => run<T>(path, { ...init, method: 'GET' }),
    post: <T = any>(path: string, body?: unknown, init?: ApiRequestInit) => wrap<T>('POST', path, body, init),
    put: <T = any>(path: string, body?: unknown, init?: ApiRequestInit) => wrap<T>('PUT', path, body, init),
    patch: <T = any>(path: string, body?: unknown, init?: ApiRequestInit) => wrap<T>('PATCH', path, body, init),
    delete: <T = any>(path: string, init?: ApiRequestInit) => run<T>(path, { ...init, method: 'DELETE' }),
    request: <T = any>(path: string, init?: ApiRequestInit) => run<T>(path, init ?? {}),
  }
}

// workspaceApiClient + authApiClient don't inject X-Workspace-Id — workspaces-api
// routes are path-param scoped (`/v1/workspaces/:id/...`), accounts-api is user-scoped.
export const authApiClient = buildClient({ baseURL: ACCOUNTS_API_URL })
export const agentApiClient = buildClient({ baseURL: AGENTS_API_URL, injectWorkspace: true })
export const workspaceApiClient = buildClient({ baseURL: WORKSPACES_API_URL })
export const runtimeApiClient = buildClient({ baseURL: RUNTIME_API_URL, injectWorkspace: true })

export const apiClient = authApiClient
