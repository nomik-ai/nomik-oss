// FileSystemProvider — the seam that makes the Workspace IDE primitives embeddable against ANY
// backend (see AGENT-WORKSPACE-IDE-DESIGN.md §3.6). Components read a provider from context and
// never import a concrete client; the default impl is sandboxFsProvider (over /api/sandbox/fs).
import { createContext, useContext } from 'react'

export type FsScope = 'shared' | 'agent'

export interface DirEntry { name: string; type: 'dir' | 'file'; size: number; mtime: number }
export interface ListResult { scope: FsScope; id: string | null; path: string; entries: DirEntry[] }
export interface FileBlob {
  name: string; path: string; size: number; mtime: number
  binary: boolean; truncated: boolean; text?: string
}
export interface WriteResult { path: string; size: number; mtime: number }
export interface SearchHit { path: string; line: number; text: string }

export type FsChangeType = 'change' | 'add' | 'unlink' | 'addDir' | 'unlinkDir'
export interface FsChange { type: FsChangeType; scope: FsScope; id: string | null; path: string }

export interface FileSystemProvider {
  /** Cache namespace — keep distinct per backend so multiple providers can't collide in React Query. */
  id: string
  capabilities: { write?: boolean; search?: boolean; watch?: boolean; upload?: boolean }
  list(scope: FsScope, id: string | null, path: string, opts?: { hidden?: boolean }): Promise<ListResult>
  read(scope: FsScope, id: string | null, path: string): Promise<FileBlob>
  search?(scope: FsScope, id: string | null, query: string): Promise<SearchHit[]>
  write?(scope: FsScope, id: string | null, path: string, content: string): Promise<WriteResult>
  /** Upload raw file bytes into the shared uploads folder; returns the WORKSPACE path. Optional. */
  upload?(file: File): Promise<WriteResult>
  /** Copy a (possibly private) workspace file into the shared uploads folder; returns the shared WORKSPACE path. */
  copyToShared?(scope: FsScope, id: string | null, path: string): Promise<WriteResult>
  /** A direct URL to stream raw bytes (used by <img>/<iframe> for image/PDF files). Optional per backend. */
  rawUrl?(scope: FsScope, id: string | null, path: string): string
  /** A direct URL to download any file as an attachment (fallback for non-renderable types). Optional. */
  downloadUrl?(scope: FsScope, id: string | null, path: string): string
  /** Subscribe to live filesystem changes; returns an unsubscribe fn. Optional per backend. */
  watch?(onChange: (e: FsChange) => void): () => void
  /** Agent ids browsable under the `agent` scope (powers the explorer scope switcher). Optional. */
  listAgents?(): Promise<string[]>
}

export const FsProviderContext = createContext<FileSystemProvider | null>(null)

export function useFsProvider(): FileSystemProvider {
  const provider = useContext(FsProviderContext)
  if (!provider) throw new Error('useFsProvider must be used within an <FsProviderContext.Provider>')
  return provider
}
