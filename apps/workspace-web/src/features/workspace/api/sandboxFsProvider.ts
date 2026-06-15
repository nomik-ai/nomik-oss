// The default FileSystemProvider — the runtime-api /fs API over the host-visible workspace.
// This is the concrete impl injected at the App root; components only ever see the FileSystemProvider
// interface (see fs-provider.ts), so swapping backends never touches a component.
import type { FileSystemProvider } from '@/shared/lib/fs-provider'
import { fsApi } from './fs-api'

export const sandboxFsProvider: FileSystemProvider = {
  id: 'sandbox',
  capabilities: { write: true, search: true, watch: true, upload: true },
  list: (scope, id, path, opts) => fsApi.list(scope, id, path, opts?.hidden),
  read: (scope, id, path) => fsApi.read(scope, id, path),
  search: (scope, id, query) => fsApi.search(scope, id, query),
  write: (scope, id, path, content) => fsApi.write(scope, id, path, content),
  upload: (file) => fsApi.upload(file),
  copyToShared: (scope, id, path) => fsApi.copyToShared(scope, id, path),
  rawUrl: (scope, id, path) => fsApi.rawUrl(scope, id, path),
  downloadUrl: (scope, id, path) => fsApi.downloadUrl(scope, id, path),
  watch: (onChange) => fsApi.watch(onChange),
  listAgents: () => fsApi.listAgents(),
}
