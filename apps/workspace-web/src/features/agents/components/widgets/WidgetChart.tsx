import {
  ResponsiveContainer, LineChart, BarChart, AreaChart,
  Line, Bar, Area, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts'
import type { ChartBlock } from '@nomik/widgets/types'

// App-injected RICH renderer for the widget `chart` block. The engine ships an
// accessible data-table fallback; this upgrades it to a recharts plot via the
// BlockKitRenderer `blockViews` seam — so @nomik/widgets never bundles recharts.
// Consumes the engine's lib-agnostic categories × named-series shape.

// Series colours via T5 tokens (recharts passes them straight to SVG, like the
// DAG MiniMap) — no raw hex, theme-aware in both modes.
const SERIES_COLORS = ['var(--signature)', 'var(--positive)', 'var(--warning)', 'var(--info)', 'var(--brand)'];

export function WidgetChart({ block }: { block: ChartBlock }) {
  // categories × series → recharts row data: [{ category, [label]: value }, …]
  const data = block.categories.map((cat, i) => {
    const row: Record<string, string | number> = { category: cat };
    for (const s of block.series) row[s.label] = s.values[i] ?? 0;
    return row;
  });
  const fmtY = (v: number) =>
    block.unit ? (block.unit === '%' ? `${v}%` : `${block.unit}${v}`) : `${v}`;
  const Chart = block.chartType === 'bar' ? BarChart : block.chartType === 'area' ? AreaChart : LineChart;

  return (
    <figure className="widget-chart-rich m-0 flex flex-col gap-1">
      <div className="h-56 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <Chart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="category" tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} stroke="var(--border)" />
            <YAxis tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} stroke="var(--border)" width={48} tickFormatter={fmtY} />
            <Tooltip contentStyle={{ background: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }} />
            {block.series.length > 1 ? <Legend wrapperStyle={{ fontSize: 11 }} /> : null}
            {block.series.map((s, i) => {
              const color = SERIES_COLORS[i % SERIES_COLORS.length];
              if (block.chartType === 'bar') return <Bar key={s.label} dataKey={s.label} fill={color} radius={[3, 3, 0, 0]} />;
              if (block.chartType === 'area') return <Area key={s.label} type="monotone" dataKey={s.label} stroke={color} fill={color} fillOpacity={0.2} />;
              return <Line key={s.label} type="monotone" dataKey={s.label} stroke={color} dot={false} strokeWidth={2} />;
            })}
          </Chart>
        </ResponsiveContainer>
      </div>
      {block.caption ? <figcaption className="text-xs text-muted-foreground">{block.caption}</figcaption> : null}
    </figure>
  );
}
