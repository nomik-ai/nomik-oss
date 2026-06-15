import { useEffect, useRef, useState } from 'react'

// Lazy singleton: the heavy `mermaid` lib is imported only when a ```mermaid block first renders, so it
// never weighs on the initial bundle. securityLevel:'strict' because the diagram text is untrusted
// content — strict mode disables inline HTML and click handlers, so the SVG is safe to inject.
// Shared by chat (CodeBlock) and the workspace file viewer (MarkdownPreview).
// Mermaid theme bound to the live design-system tokens — reads CSS vars at module
// init so the diagrams paint in the same T5 cyan/warm-near-black palette as the
// rest of the app (Mermaid's built-in 'dark' theme is its own grey/blue, not on-brand).
function tokenThemeVariables(): Record<string, string> {
  const root = getComputedStyle(document.documentElement)
  const v = (name: string) => root.getPropertyValue(name).trim()
  const brand = v('--brand')
  const surface0 = v('--surface-0')
  const surface1 = v('--surface-1')
  const surface2 = v('--surface-2')
  const ink1 = v('--ink-1')
  const separator = v('--gray-650') || v('--separator')
  return {
    background: surface0,
    primaryColor: surface1,
    primaryTextColor: ink1,
    primaryBorderColor: separator,
    secondaryColor: surface2,
    tertiaryColor: surface2,
    lineColor: brand,
    textColor: ink1,
    mainBkg: surface1,
    nodeBorder: separator,
    clusterBkg: surface1,
    clusterBorder: separator,
    titleColor: ink1,
    edgeLabelBackground: surface0,
    actorBkg: surface1,
    actorBorder: separator,
    actorTextColor: ink1,
  }
}

let loader: Promise<typeof import('mermaid').default> | null = null
function getMermaid() {
  if (!loader) {
    loader = import('mermaid').then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        themeVariables: tokenThemeVariables(),
      })
      return mermaid
    })
  }
  return loader
}

let seq = 0

export function MermaidDiagram({ code }: { code: string }) {
  const [svg, setSvg] = useState('')
  const [failed, setFailed] = useState(false)
  const id = useRef(`mmd-${++seq}`)

  useEffect(() => {
    let alive = true
    setSvg('')
    setFailed(false)
    getMermaid()
      .then((mermaid) => mermaid.render(id.current, code))
      .then(({ svg }) => alive && setSvg(svg))
      .catch(() => alive && setFailed(true))
    return () => { alive = false }
  }, [code])

  // On a parse error, show the raw source rather than nothing.
  if (failed) {
    return <pre className="bg-code rounded-md p-3 my-1.5 overflow-x-auto text-xs leading-snug">{code}</pre>
  }
  if (!svg) {
    return <div className="my-1.5 text-xs text-muted-foreground">rendering diagram…</div>
  }
  return <div className="my-1.5 overflow-x-auto [&_svg]:max-w-full" dangerouslySetInnerHTML={{ __html: svg }} />
}
