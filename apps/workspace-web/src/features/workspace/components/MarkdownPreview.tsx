// Rendered markdown for the file viewer (distinct from chat's ChatMarkdown, which carries mention/channel
// linkify and lives in the agents feature — importing it here would create a cycle). Raw HTML is disabled
// (workspace files are untrusted); styling reuses the design tokens.
import React from 'react'
import Markdown from 'markdown-to-jsx'
import { cn } from '@nomik/ui'
import { MermaidDiagram } from '@/shared/components/MermaidDiagram'
import { CodeHighlight, nodeText } from '@/shared/components/CodeHighlight'

// `pre` override: a ```mermaid fence renders a diagram; any other fence is syntax-highlighted — so a
// .md file in the explorer renders the same rich blocks the chat does.
function PreBlock({ children }: { children?: React.ReactNode }) {
  const codeEl = React.Children.toArray(children).find(React.isValidElement) as
    | React.ReactElement<{ className?: string }>
    | undefined
  const lang = /lang-([\w-]+)/.exec(codeEl?.props.className ?? '')?.[1] ?? ''
  const code = nodeText(children).replace(/\n+$/, '')
  if (lang === 'mermaid') return <MermaidDiagram code={code} />
  return <CodeHighlight code={code} lang={lang} />
}

export function MarkdownPreview({ source, className }: { source: string; className?: string }) {
  return (
    <div className={cn('px-4 py-3 text-base leading-relaxed break-words [&>*:first-child]:mt-0', className)}>
      <Markdown
        options={{
          disableParsingRawHTML: true,
          overrides: {
            a: { props: { target: '_blank', rel: 'noreferrer', className: 'text-link hover:underline underline-offset-2' } },
            p: { props: { className: 'my-2' } },
            ul: { props: { className: 'list-disc pl-5 my-2 space-y-1' } },
            ol: { props: { className: 'list-decimal pl-5 my-2 space-y-1' } },
            li: { props: { className: 'marker:text-muted-foreground' } },
            h1: { props: { className: 'text-xl font-bold mt-4 mb-2' } },
            h2: { props: { className: 'text-lg font-bold mt-3 mb-1.5' } },
            h3: { props: { className: 'text-base font-semibold mt-3 mb-1' } },
            h4: { props: { className: 'text-sm font-semibold mt-2 mb-1' } },
            code: { props: { className: 'font-mono text-[0.85em] text-foreground bg-code border border-border rounded px-1 py-0.5' } },
            pre: { component: PreBlock },
            blockquote: { props: { className: 'border-l-2 border-primary/40 pl-3 my-2 text-muted-foreground' } },
            table: { props: { className: 'w-full border-collapse my-3 text-sm rounded-md overflow-hidden border border-border bg-card' } },
            th: { props: { className: 'border-b border-border bg-muted px-2.5 py-1.5 text-left font-semibold' } },
            td: { props: { className: 'border-b border-border px-2.5 py-1.5' } },
            hr: { props: { className: 'my-3 border-border' } },
            img: { props: { className: 'max-w-full rounded-md my-2' } },
          },
        }}
      >
        {source}
      </Markdown>
    </div>
  )
}
