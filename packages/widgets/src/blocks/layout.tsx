// WS-CONNECTORS-MARKETPLACE — layout blocks (header / section / divider / context).
//
// Layout blocks are non-interactive; they structure the widget's visual rhythm.
// No action_id surfaces here — interaction lives in `interactive.tsx`.

import type { ReactNode } from 'react';
import { clsx } from 'clsx';
import type {
  HeaderBlock,
  SectionBlock,
  DividerBlock,
  ContextBlock,
  ButtonBlock,
  ImageBlock,
} from '../types';

// `accessory` on a section block is a typed union of two interactive children;
// we let the renderer resolve to the right component by passing it via the
// `accessoryNode` prop instead of duplicating the dispatch logic here.

export interface SectionProps {
  block: SectionBlock;
  accessoryNode?: ReactNode;
}

export function HeaderBlockView({ block }: { block: HeaderBlock }) {
  return (
    <h3 className="widget-header text-base font-semibold text-foreground leading-tight">
      {block.text}
    </h3>
  );
}

export function SectionBlockView({ block, accessoryNode }: SectionProps) {
  return (
    <div className="widget-section flex items-start gap-3 py-1">
      <div className="flex-1 text-sm text-foreground leading-snug">{block.text}</div>
      {accessoryNode ? <div className="shrink-0">{accessoryNode}</div> : null}
    </div>
  );
}

export function DividerBlockView(_: { block: DividerBlock }) {
  return <hr className="widget-divider my-2 border-t border-border" />;
}

export function ContextBlockView({ block }: { block: ContextBlock }) {
  return (
    <div className="widget-context flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {block.elements.map((el, i) => {
        if (el.kind === 'image') {
          return (
            <img
              key={i}
              src={el.src}
              alt={el.alt}
              loading="lazy"
              className="h-4 w-4 rounded-sm object-cover"
            />
          );
        }
        return (
          <span key={i} className={clsx(i > 0 && 'border-l border-border pl-1.5')}>
            {el.text}
          </span>
        );
      })}
    </div>
  );
}

// Re-exported for the renderer's accessory union check.
export type SectionAccessory = ButtonBlock | ImageBlock;
