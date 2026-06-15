import React from 'react'
import { BlockKitRenderer } from '@nomik/widgets/renderer'
import { MermaidDiagram } from '@/shared/components/MermaidDiagram'
import { CodeHighlight, nodeText } from '@/shared/components/CodeHighlight'
import { FileCard } from '@/features/workspace/components/FileCard'
import { resolveContainerPath, type WsTarget } from '@/shared/lib/workspacePath'
import { fenceWidgetDoc } from '../lib/fenceWidget'
import { widgetBlockViews } from './widgets/widgetBlockViews'

// `pre` override for markdown-to-jsx. Fenced code arrives as <pre><code className="language-x lang-x">;
// read the language + text off that child and dispatch: Mermaid diagram, status/card structured block,
// ```file → workspace FileCard, or syntax-highlighted code. Inline `code` never reaches here (no <pre>).
// `fromAgentId`/`onFileOpen` are injected by ChatMarkdown so a ```file block can resolve + open a path.
//
// ```status / ```card now render through the ONE @nomik/widgets engine (fenceWidgetDoc → card.status /
// card.summary), not a bespoke shadow renderer — malformed JSON falls through to a plain code block.
export function CodeBlock({
  children, fromAgentId, onFileOpen,
}: { children?: React.ReactNode; fromAgentId?: string | null; onFileOpen?: (t: WsTarget) => void }) {
  const codeEl = React.Children.toArray(children).find(React.isValidElement) as
    | React.ReactElement<{ className?: string }>
    | undefined
  const lang = /lang-([\w-]+)/.exec(codeEl?.props.className ?? '')?.[1] ?? ''
  const code = nodeText(children).replace(/\n+$/, '')

  if (lang === 'mermaid') return <MermaidDiagram code={code} />
  if (lang === 'status' || lang === 'card') {
    const doc = fenceWidgetDoc(lang, code)
    if (doc) return <BlockKitRenderer doc={doc} blockViews={widgetBlockViews} />
    // malformed/empty JSON → fall through to the plain code block (StructuredBlocks' old fallback).
  }
  // ```file → a single workspace path, embedded as an (expanded) inline file card.
  if (lang === 'file' && onFileOpen) {
    const target = resolveContainerPath(code.trim(), fromAgentId)
    if (target) return <FileCard target={target} onOpen={onFileOpen} defaultExpanded />
  }
  return <CodeHighlight code={code} lang={lang} />
}
