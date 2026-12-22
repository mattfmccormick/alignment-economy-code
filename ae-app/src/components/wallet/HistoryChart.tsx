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
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
          <XAxis dataKey="date" tickFormatter={(iso) => historyDate(String(iso))} stroke="#64748b" fontSize={11} tickMargin={8} minTickGap={24} />
          <YAxis stroke="#64748b" fontSize={11} width={axisWidth} tickFormatter={axis} domain={['auto', 'auto']} />
          <Tooltip
            contentStyle={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 12, fontSize: 12 }}
            labelStyle={{ color: '#94a3b8' }}
            labelFormatter={(iso) => historyDate(String(iso), true)}
            formatter={(v) => [show(Number(v)), name]}
          />
          <Line type="monotone" dataKey="value" stroke="#eab308" strokeWidth={2} dot={false} activeDot={{ r: 4, fill: '#eab308' }} />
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
