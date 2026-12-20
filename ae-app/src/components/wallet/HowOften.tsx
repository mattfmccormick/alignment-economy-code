import { LAST_DATE, LAST_NTH, WEEKDAYS, describeRule, formatDay, nextDay, ordinal, type Rule } from '../../lib/schedule';

const SELECT = 'w-full bg-navy-dark border border-navy-light rounded-lg px-3 py-2.5 text-white text-sm focus:border-teal focus:outline-none';

/** Each choice opens on the 1st, or on a Monday; the next fields change it. */
const START: Record<Rule['every'], Rule> = {
  day: { every: 'day' },
  week: { every: 'week', weekday: 1 },
  month: { every: 'month', date: 1 },
  'month-weekday': { every: 'month-weekday', nth: 1, weekday: 1 },
};

/** How often a recurring transfer goes out: daily, every Tuesday, the 15th, the 1st Tuesday. */
export function HowOften({ rule, onChange, today, sentToday = false }: {
  rule: Rule;
  onChange: (rule: Rule) => void;
  /** Unknown while the network stands still: then no next date is shown. */
  today?: number;
  /** Today's payment is out already, so the next one is a later day. */
  sentToday?: boolean;
}) {
  return (
    <div className="space-y-2">
      <label className="text-xs text-gray-400 block">
        How often
        <select value={rule.every} onChange={(e) => onChange(START[e.target.value as Rule['every']])} className={`${SELECT} mt-1`}>
          <option value="day">Every day</option>
          <option value="week">Every week</option>
          <option value="month">Every month, on a date (like the 15th)</option>
          <option value="month-weekday">Every month, on a weekday (like the 1st Tuesday)</option>
        </select>
      </label>

      <div className="flex gap-3">
        {rule.every === 'month' && (
          <select aria-label="Date" value={rule.date} onChange={(e) => onChange({ ...rule, date: Number(e.target.value) })} className={SELECT}>
            {Array.from({ length: LAST_DATE - 1 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>On the {ordinal(d)}</option>)}
            <option value={LAST_DATE}>On the last day</option>
          </select>
        )}
        {rule.every === 'month-weekday' && (
          <select aria-label="Which one" value={rule.nth} onChange={(e) => onChange({ ...rule, nth: Number(e.target.value) })} className={SELECT}>
            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{ordinal(n)}</option>)}
            <option value={LAST_NTH}>Last</option>
          </select>
        )}
        {(rule.every === 'week' || rule.every === 'month-weekday') && (
          <select aria-label="Weekday" value={rule.weekday} onChange={(e) => onChange({ ...rule, weekday: Number(e.target.value) })} className={SELECT}>
            {WEEKDAYS.map((name, i) => <option key={name} value={i}>{name}</option>)}
          </select>
        )}
      </div>

      <p className="text-xs text-teal">
        {describeRule(rule)}{today === undefined ? '' : `. Next: ${formatDay(nextDay(rule, sentToday ? today + 1 : today), today)}`}
      </p>
    </div>
  );
}
