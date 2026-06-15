import type { BlockViewRegistry } from '@nomik/widgets/renderer';
import { ChatMarkdown } from '../ChatMarkdown';
import { MermaidDiagram } from '@/shared/components/MermaidDiagram';
import { WidgetChart } from './WidgetChart';
import { WidgetEmbed } from './WidgetEmbed';
import { WidgetGraph } from './WidgetGraph';

// The app's RICH views for the widget engine's heavy block types, registered via
// BlockKitRenderer's injected `blockViews` seam. The engine ships pure, accessible
// fallbacks (plain markdown · data-table chart · code diagram · safe link-card
// embed); this upgrades them in place by reusing the app's already-audited
// renderers — so @nomik/widgets stays dependency-light (it never imports
// recharts/mermaid/markdown) and never holds the iframe/CSP surface.
export const widgetBlockViews: BlockViewRegistry = {
  markdown: ({ block }) => <ChatMarkdown>{block.markdown}</ChatMarkdown>,
  diagram: ({ block }) => <MermaidDiagram code={block.source} />,
  chart: ({ block }) => <WidgetChart block={block} />,
  embed: ({ block }) => <WidgetEmbed block={block} />,
  graph: ({ block }) => <WidgetGraph block={block} />,
};
