import { addMonthsKey, fmtMedium, fmtMonthLong, fmtShort, monthStartMs, parseISOToMs, type IsoDate, type MonthKey } from '../../engine/dates';
import { fmtMoney } from '../../engine/money';
import type { PastAmount } from '../../engine/types';
import type { Settled, When } from '../../state/amountChange';
import { IconCheck, IconClose } from '../icons';
import { Note } from './bits';

const monthOnly = (mk: MonthKey) => fmtMonthLong(mk).split(' ')[0];
/** "Jan 5", or with the year when it's far off (a yearly bill). A month (YYYY-MM) shows as "January". */
const startText = (at: string, today: IsoDate) => {
  if (at.length === 7) return monthOnly(at);
  const ms = parseISOToMs(at);
  return (Math.abs(ms - parseISOToMs(today)) > 330 * 86400000 ? fmtMedium : fmtShort)(ms);
};

/** Asked when you change an amount you already had: from the next one on, or was it always this? */
export function WhenChoice({ value, onChange, start, old, today, past }: {
  value: When; onChange: (v: When) => void;
  /** Where "from the next one on" begins: a date, or a month for savings. */
  start: string;
  old: number; today: IsoDate; past?: PastAmount[];
}) {
  const last = (past ?? []).filter((p) => p.before <= (start.length === 7 ? today.slice(0, 7) : today)).pop();
  const opts: Array<{ v: When; title: string; sub: string }> = [
    { v: 'next', title: 'From the next one on', sub: `Starts ${start === today ? 'today' : `${start.length === 7 ? 'in ' : ''}${startText(start, today)}`}. Before that it stays ${fmtMoney(old)}.` },
    { v: 'always', title: last ? `It was this since ${startText(last.before, today)}` : 'It was always this', sub: 'Fixes a mistake, so your past changes too.' },
  ];
  return (
    <div className="field"><span className="lbl">When does this start?</span>
      <div className="choice-list" role="radiogroup" aria-label="When does this start?">
        {opts.map((o) => (
          <button key={o.v} type="button" role="radio" aria-checked={value === o.v} className={`choice pick ${value === o.v ? 'on' : ''}`} onClick={() => onChange(o.v)}>
            <span className="strong">{o.title}{value === o.v && <IconCheck />}</span><span className="sub">{o.sub}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** Amounts it had before a change, newest last. Removing one makes the amount after it count for that time too. */
export function EarlierAmounts({ list, today, onRemove }: { list?: PastAmount[]; today: IsoDate; onRemove: (p: PastAmount) => void }) {
  if (!list?.length) return null;
  return (
    <div className="field">
      <span className="lbl">Earlier amounts</span>
      <div className="chips">
        {list.slice(-4).map((p) => {
          const when = `Before ${startText(p.before, today)}`;
          return (
            <span key={p.before} className="cp on with-x">{when}: {fmtMoney(p.amount)}
              <button type="button" aria-label={`Remove: ${when}, ${fmtMoney(p.amount)}`} onClick={() => onRemove(p)}><IconClose /></button>
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** When this month's moves to Bills stay as they were: how the difference is made up. */
export function SettledNote({ s }: { s: Settled | null }) {
  if (!s) return null;
  const lines: string[] = [];
  const on = fmtShort(monthStartMs(addMonthsKey(s.month, 1)));
  const now = Math.abs(s.now) >= 0.005, next = Math.abs(s.next) >= 0.005;
  if (!now && !next) return null;
  if (s.kept) lines.push(`${monthOnly(s.month)}'s first payday already happened, so its moves to Bills stay the same.`);
  if (now) lines.push(s.now > 0 ? `Add ${fmtMoney(s.now)} to the Bills account now, because it's needed before your next payday.` : `${fmtMoney(-s.now)} already in the Bills account isn't needed, so you can move it out.`);
  if (next) {
    const amt = fmtMoney(Math.abs(s.next));
    lines.push(s.next > 0
      ? (s.nextTotal > 0 ? `On ${on}, add the ${amt} difference to Bills.` : `On ${on}, you get ${amt} less back from Bills.`)
      : (s.nextTotal < 0 ? `On ${on}, you get the ${amt} difference back from Bills.` : `On ${on}, you add ${amt} less to Bills.`));
  }
  return <Note tone="info">{lines.join(' ')}</Note>;
}
