// Picks the lucide icon for a filename. Kept tiny and shared so the tree, tabs, and inline cards all
// badge a file the same way.
import { File, FileText, FileCode, FileJson, Image, type LucideIcon } from 'lucide-react'

type Icon = LucideIcon

const CODE = new Set([
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts', 'py', 'sh', 'bash', 'zsh',
  'css', 'html', 'htm', 'xml', 'svg', 'sql', 'yaml', 'yml', 'toml', 'ini', 'env', 'dockerfile',
])
const IMG = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'])
const DOC = new Set(['md', 'markdown', 'mdx', 'txt', 'log', ''])

function ext(name: string): string {
  const n = name.toLowerCase()
  if (n === 'dockerfile') return 'dockerfile'
  return n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : ''
}

export function fileIcon(name: string): Icon {
  const e = ext(name)
  if (e === 'json' || e === 'jsonc') return FileJson
  if (IMG.has(e)) return Image
  if (CODE.has(e)) return FileCode
  if (DOC.has(e)) return FileText
  return File
}

// "Renderable image" — files shown via an <img> (raw URL) rather than fetched as a text blob. Broader
// than the icon IMG set above (includes svg/avif): callers use it to skip a pointless blob read.
export function isImage(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i.test(name)
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
