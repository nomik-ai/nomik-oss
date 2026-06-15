import React, { useEffect, useState } from 'react'
import { useTheme } from '@nomik/ui'

// Pull the plain text out of markdown-to-jsx <pre><code> children — for a `pre` override that needs the
// raw code (e.g. to detect ```mermaid or feed a highlighter). Shared by chat + the file viewer.
// eslint-disable-next-line react-refresh/only-export-components -- single-purpose helper for the lazy-loaded highlighter below
export function nodeText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (React.isValidElement(node)) return nodeText((node.props as { children?: React.ReactNode }).children)
  return ''
}

// Lazy-load prism-react-renderer only when a code block first renders, so the highlighter (and its
// language grammars) stay out of the initial bundle. Raw monospaced code shows until it's ready.
let prismLoader: Promise<typeof import('prism-react-renderer')> | null = null
function getPrism() {
  if (!prismLoader) prismLoader = import('prism-react-renderer')
  return prismLoader
}

export function CodeHighlight({ code, lang }: { code: string; lang: string }) {
  const [prism, setPrism] = useState<typeof import('prism-react-renderer') | null>(null)
  // Theme-aware syntax palette: nightOwl is calibrated for dark backgrounds
  // (very-near-black canvas, electric-cyan strings). On cream it produces a
  // black slab + dim tokens, breaking the surrounding markdown rhythm. github
  // is the canonical light-bg theme + ships in prism-react-renderer's default
  // export. The choice re-evaluates on every theme flip.
  const { resolved } = useTheme()
  useEffect(() => {
    let alive = true
    getPrism().then((m) => alive && setPrism(m)).catch(() => {})
    return () => { alive = false }
  }, [])

  if (!prism) {
    return <pre className="rounded-md p-3 my-1.5 overflow-x-auto text-xs leading-snug bg-code text-foreground">{code}</pre>
  }
  const { Highlight, themes } = prism
  const theme = resolved === 'light' ? themes.github : themes.nightOwl
  return (
    <Highlight code={code} language={lang || 'text'} theme={theme}>
      {({ style, tokens, getLineProps, getTokenProps }) => (
        <pre className="rounded-md p-3 my-1.5 overflow-x-auto text-xs leading-snug" style={style}>
          {tokens.map((line, i) => (
            <div key={i} {...getLineProps({ line })}>
              {line.map((token, key) => (
                <span key={key} {...getTokenProps({ token })} />
              ))}
            </div>
          ))}
        </pre>
      )}
    </Highlight>
  )
}
