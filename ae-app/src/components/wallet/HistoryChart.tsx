import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import { historyDate } from '../../lib/formatting';

/** One figure per day as a line, for the two history pages. */
export function HistoryChart({ data, name, show, axis, axisWidth }: {
  data: Array<{ date: string; value: number }>;
  name: string;
  show: (value: number) => string;
  axis: (value: number) => string;
  axisWidth: number;
}) {
  return (
    <div className="bg-navy border border-navy-light rounded-2xl p-4 pr-2">
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-navy-light)" vertical={false} />
          <XAxis dataKey="date" tickFormatter={(iso) => historyDate(String(iso))} stroke="var(--color-gray-500)" fontSize={11} tickMargin={8} minTickGap={24} />
          <YAxis stroke="var(--color-gray-500)" fontSize={11} width={axisWidth} tickFormatter={axis} domain={['auto', 'auto']} />
          <Tooltip
            contentStyle={{ background: 'var(--color-navy)', border: '1px solid var(--color-navy-light)', borderRadius: 12, fontSize: 12 }}
            labelStyle={{ color: 'var(--color-gray-400)' }}
            labelFormatter={(iso) => historyDate(String(iso), true)}
            formatter={(v) => [show(Number(v)), name]}
          />
          <Line type="monotone" dataKey="value" stroke="var(--color-gold)" strokeWidth={2} dot={false} activeDot={{ r: 4, fill: 'var(--color-gold)' }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/** While a history page loads, and what it says when it could not. */
export function HistoryLoading({ error }: { error: string }) {
  if (error) {
    return (
      <div role="alert" className="bg-red-500/10 border border-red-500/20 rounded-xl p-4 text-center">
        <p className="text-sm text-red-400">{error}</p>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-center h-48">
      <div className="w-8 h-8 border-2 border-teal border-t-transparent rounded-full animate-spin" />
    </div>
  );
}
