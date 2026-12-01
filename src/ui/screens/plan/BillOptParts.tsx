/**
 * Shared pieces of Bill Optimization: the big gain figure, before/after bars, folds that open on tap, check lines, and
 * the full before-and-after list. Used by the page, the detail sheet and the confirmation sheets.
 */
import type { ReactNode } from 'react';
import { reserveFunding, totalWith, type Metrics } from '../../../engine/billOpt';
import { fmtShort, parseISOToMs } from '../../../engine/dates';
import { fmtMoney, fmtSigned, round2 } from '../../../engine/money';
import { IconAlert, IconCheckCircle, IconChevronRight, IconInfo } from '../../icons';

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "a, b and c". */
export const joinAnd = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
export const shortIso = (iso: string) => fmtShort(parseISOToMs(iso));

/** What a suggestion does for the paychecks: average gain, the most on one paycheck, the lowest, Safety net. */
export function gains(now: Metrics, after: Metrics) {
  const per = after.periods.map((p, i) => round2(p.unassigned - (now.periods[i]?.unassigned ?? p.unassigned)));
  return {
    avg: round2(after.unassignedAvg - now.unassignedAvg),
    max: per.length ? Math.max(...per) : 0,
    lowest: round2(after.unassignedMin - now.unassignedMin),
    below: now.below - after.below,
  };
}

/** A card with a title you tap to open; closed until then. */
export function Disclosure({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <details className="card ob-disclosure">
      <summary>
        <span className="ob-sum"><span className="ob-sum-title">{title}</span>{sub && <span className="ob-sum-sub">{sub}</span>}</span>
        <IconChevronRight className="ob-chev" />
      </summary>
      <div className="ob-disclosure-body">{children}</div>
    </details>
  );
}

/** A fold inside a card or sheet; closed until you open it (unless `open`). */
export function Fold({ title, sub, open, children }: { title: string; sub?: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="ob-fold" open={open}>
      <summary>
        <span className="ob-sum"><span className="ob-fold-title">{title}</span>{sub && <span className="ob-sum-sub">{sub}</span>}</span>
        <IconChevronRight className="ob-chev" />
      </summary>
      <div className="ob-fold-body">{children}</div>
    </details>
  );
}

/** One line with an icon: a passed check, a caution, or a plain fact. */
export function Line({ tone, children }: { tone: 'ok' | 'warn' | 'info'; children: ReactNode }) {
  return (
    <div className={`ob-line ${tone}`}>
      {tone === 'ok' ? <IconCheckCircle /> : tone === 'warn' ? <IconAlert /> : <IconInfo />}
      <span>{children}</span>
    </div>
  );
}

/** The one big number ("+$85.00") and what it means underneath. */
export function GainHero({ now, after, months }: { now: Metrics; after: Metrics; months: number }) {
  const g = gains(now, after);
  const onAverage = g.avg >= 0.5;
  return (
    <div className="ob-gain">
      <span className="ob-gain-num">{fmtSigned(onAverage ? g.avg : g.lowest)}</span>
      <span className="ob-gain-sub">
        {onAverage
          ? <>more Unassigned per paycheck, on average over the next {months} months{g.max > g.avg + 0.5 ? <> (up to {fmtMoney(g.max)} on one paycheck)</> : null}</>
          : <>on your Lowest Unassigned over the next {months} months</>}
      </span>
    </div>
  );
}

interface Pair { label: string; sub?: string; now: number; after: number }

/**
 * Before and after on one shared scale: a hollow ring for now, a filled dot for after, joined by a bar. The values are
 * printed above each one, so neither color nor position alone carries them.
 */
export function BeforeAfterBars({ now, after }: { now: Metrics; after: Metrics }) {
  const rows: Pair[] = [
    { label: 'Average Unassigned', sub: 'per paycheck', now: now.unassignedAvg, after: after.unassignedAvg },
    { label: 'Lowest Unassigned', now: now.unassignedMin, after: after.unassignedMin },
  ];
  const values = rows.flatMap((r) => [r.now, r.after]);
  let lo = Math.min(0, ...values), hi = Math.max(0, ...values);
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad; hi += pad;
  const x = (v: number) => ((v - lo) / (hi - lo)) * 100;
  return (
    <div className="ob-bars">
      <div className="ob-legend" aria-hidden="true"><span className="ob-key now" />Now<span className="ob-key after" />After</div>
      {rows.map((r) => {
        const a = x(r.now), b = x(r.after);
        return (
          <div key={r.label} className="ob-bar-row">
            <div className="ob-bar-head">
              <span className="ob-bar-label">{r.label}{r.sub && <span className="ob-bar-sub"> {r.sub}</span>}</span>
              <span className="ob-bar-vals">
                <span className={`ob-now-v${r.now < 0 ? ' danger-t' : ''}`}>{fmtMoney(r.now)}</span>
                <span aria-hidden="true">→</span>
                <b className={r.after < 0 ? 'danger-t' : ''}>{fmtMoney(r.after)}</b>
              </span>
            </div>
            <div className="ob-track" role="img" aria-label={`${r.label}: now ${fmtMoney(r.now)}, after ${fmtMoney(r.after)}`}>
              {lo < 0 && <span className="ob-zero" style={{ left: `${x(0)}%` }} title="$0" />}
              <span className="ob-span" style={{ left: `${Math.min(a, b)}%`, width: `${Math.abs(b - a)}%` }} />
              <span className="ob-dot now" style={{ left: `${a}%` }} title={`Now: ${fmtMoney(r.now)}`} />
              <span className="ob-dot after" style={{ left: `${b}%` }} title={`After: ${fmtMoney(r.after)}`} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Two stat tiles side by side (used where there's no change to draw). */
export function Tiles({ items }: { items: Array<{ label: string; value: string; sub?: string; bad?: boolean }> }) {
  return (
    <div className="ob-tiles">
      {items.map((t) => (
        <div key={t.label} className="ob-tile">
          <span className="ob-tile-label">{t.label}</span>
          <span className={`ob-tile-value${t.bad ? ' danger-t' : ''}`}>{t.value}</span>
          {t.sub && <span className="ob-tile-sub">{t.sub}</span>}
        </div>
      ))}
    </div>
  );
}

type Reserve = { amount: number; from: string } | null | undefined;

type Row = { label: string; sub?: string; now: string; after: string; delta?: string; tone?: 'good' | 'bad' };

/** The full before and after, grouped and spaced as a list rather than a table. */
export function MetricList({ now, after, cost, reserve }: { now: Metrics; after: Metrics; cost: number; reserve?: Reserve }) {
  const n = now.periods.length;
  const setAside = reserve?.amount ?? 0;
  const money = (a: number, b: number, upIsGood: boolean | null): Pick<Row, 'delta' | 'tone'> => {
    const d = round2(b - a);
    if (Math.abs(d) < 0.005) return {};
    return { delta: fmtSigned(d), tone: upIsGood == null ? undefined : (d > 0) === upIsGood ? 'good' : 'bad' };
  };
  const totalNow = totalWith(now, now), totalAfter = totalWith(now, after, reserve);
  const groups: Array<{ title: string; rows: Row[] }> = [
    {
      title: 'Your paychecks',
      rows: [
        { label: 'Available to spend', sub: 'Average per paycheck', now: fmtMoney(now.spendingAvg), after: fmtMoney(after.spendingAvg), ...money(now.spendingAvg, after.spendingAvg, true) },
        { label: 'Average Unassigned', sub: 'Per paycheck', now: fmtMoney(now.unassignedAvg), after: fmtMoney(after.unassignedAvg), ...money(now.unassignedAvg, after.unassignedAvg, true) },
        { label: 'Lowest Unassigned', now: fmtMoney(now.unassignedMin), after: fmtMoney(after.unassignedMin), ...money(now.unassignedMin, after.unassignedMin, true) },
        { label: 'Under your Safety net', sub: `Paychecks, of ${n}`, now: `${now.below}`, after: `${after.below}`, ...(now.below !== after.below ? { delta: `${after.below - now.below > 0 ? '+' : '−'}${Math.abs(after.below - now.below)}`, tone: after.below < now.below ? 'good' : 'bad' } : {}) },
        { label: 'Average change between paychecks', sub: 'How much Unassigned moves from one paycheck to the next', now: fmtMoney(now.swing), after: fmtMoney(after.swing), ...money(now.swing, after.swing, false) },
      ],
    },
    {
      title: `Over ${now.months} months`,
      rows: [
        { label: `Unassigned, ${now.months} months`, sub: 'Reaching you at payday', now: fmtMoney(now.unassignedTotal), after: fmtMoney(after.unassignedTotal), ...money(now.unassignedTotal, after.unassignedTotal, true) },
        { label: 'Extra money returned from Bills', sub: 'Sent to Bills early, returned on the 1st', now: fmtMoney(now.released), after: fmtMoney(after.released), ...money(now.released, after.released, null) },
        { label: 'Total Unassigned including returned money', sub: `The same money either way, apart from any interest${setAside ? '; the reserve counts as yours' : ''}`, now: fmtMoney(totalNow), after: fmtMoney(totalAfter), ...money(totalNow, totalAfter, null) },
      ],
    },
    {
      title: 'Bills account',
      rows: [
        { label: 'Transfer to Bills', sub: `Average per paycheck · highest ${fmtMoney(now.movesMax)} → ${fmtMoney(after.movesMax)}`, now: fmtMoney(now.movesAvg), after: fmtMoney(after.movesAvg), ...money(now.movesAvg, after.movesAvg, null) },
        { label: 'Average Bills account balance', sub: 'Waiting there for upcoming bills', now: fmtMoney(now.avgBills), after: fmtMoney(after.avgBills), ...money(now.avgBills, after.avgBills, null) },
        ...(setAside > 0 ? [{ label: 'Smoothing reserve', sub: 'Set aside in Bills, still yours', now: '$0.00', after: fmtMoney(setAside) } as Row] : []),
      ],
    },
    {
      title: 'Cost',
      rows: [
        { label: 'Estimated switching cost', sub: 'Extra loan interest while a payment moves; fees aren\'t included', now: '—', after: fmtMoney(Math.max(0, cost)), ...(cost > 0.004 ? { tone: 'bad' as const } : {}) },
      ],
    },
  ];
  return (
    <div className="ob-metrics">
      {groups.map((g) => (
        <section key={g.title} className="ob-metric-group">
          <h4 className="ob-group-title">{g.title}</h4>
          {g.rows.map((r) => (
            <div key={r.label} className="ob-metric">
              <div className="ob-metric-label">{r.label}{r.sub && <span className="ob-metric-sub">{r.sub}</span>}</div>
              <div className="ob-metric-vals">
                <span className="ob-now-v">{r.now}</span>
                <span aria-hidden="true">→</span>
                <b>{r.after}</b>
                {r.delta && <span className={`ob-delta${r.tone ? ` ${r.tone}` : ''}`}>{r.delta}</span>}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * Where a reserve's money comes from on the 1st it starts. Setting it aside isn't spending: the money stays yours, in the
 * Bills account.
 */
export function fundingText(now: Metrics, after: Metrics, reserve: { amount: number; from: string }): string {
  const f = reserveFunding(now, after, reserve);
  const on = shortIso(f.on);
  if (f.fromExtra >= reserve.amount - 0.005) return `It comes from the ${fmtMoney(f.extra)} returned from Bills on ${on}: leave ${f.left > 0.004 ? `${fmtMoney(reserve.amount)} of it` : 'it'} there${f.left > 0.004 ? `; the other ${fmtMoney(f.left)} is still yours to move out` : ''}.`;
  if (f.fromExtra > 0.004) return `On ${on}, leave the ${fmtMoney(f.fromExtra)} returned from Bills there and move in ${fmtMoney(f.add)} more.`;
  return `Move ${fmtMoney(reserve.amount)} into the Bills account on ${on}.`;
}
