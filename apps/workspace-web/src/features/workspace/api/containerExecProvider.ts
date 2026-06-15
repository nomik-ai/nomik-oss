// A second FileSystemProvider — the LIVE agent container rootfs via docker exec (read-only). Same UI
// primitives, different source: drop it into an <FsProviderContext.Provider> and the tree/viewer browse
// inside the container instead of the host bind. `id` (the agentId) is the second arg, like the bind
// provider's `agent` scope; `scope` is ignored (always an agent container).
import type { FileSystemProvider } from '@/shared/lib/fs-provider'
import { fsApi } from './fs-api'

export const containerExecProvider: FileSystemProvider = {
  id: 'sandbox-container',
  capabilities: { write: false, search: false, watch: false },
  list: (_scope, id, path) => fsApi.containerList(id ?? '', path),
  read: (_scope, id, path) => fsApi.containerRead(id ?? '', path),
}
