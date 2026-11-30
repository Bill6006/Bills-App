import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fmtRange, fmtShort, type MonthKey } from '../../engine/dates';
import { fmtMoney, fmtMoneyCompact, round2 } from '../../engine/money';
import { averageBreakdown, graphData, type GraphMeta, type GraphRow } from '../../engine/spending';
import type { PlanEngine } from '../../engine/plan';
import { openSheet } from '../../state/sheets';
import { update, useActive } from '../../state/store';
import { displayName, periodBalance, periodStatus, rangeEntries } from '../../state/spendingModels';
import { Sheet } from '../components/Sheet';
import { Amount, Chip } from '../components/bits';
import { Segmented } from '../components/controls';
import { LogRow } from '../sheets/SpendSheets';
import { placeAvgLabels, placeInBarLabel, showsUnassignedLabel, textWidth, type Box } from './chartLabels';
import { IconChevronDown } from '../icons';

type Range = 'month' | 'last7' | 'custom';

export function Trends({ engine, mk }: { engine: PlanEngine; mk: MonthKey }) {
  const data = useActive();
  const p = data.prefs;
  const meta = useMemo(() => graphData(engine, mk, p.graphRange, p.graphCustomSource, p.graphHiddenIds), [engine, mk, p.graphRange, p.graphCustomSource, p.graphHiddenIds]);
  const avg = useMemo(() => averageBreakdown(engine, meta), [engine, meta]);
  const setRange = (r: Range) => update((d) => {
    if (r === 'custom' && !d.prefs.graphHiddenIds.length) r = d.prefs.graphCustomSource;
    d.prefs.graphRange = r;
  }, { real: true });
  const hiddenRows = (meta.sourceRows || []).filter((r) => p.graphHiddenIds.includes(r.id));
  const unhide = (id?: string) => update((d) => {
    d.prefs.graphHiddenIds = id ? d.prefs.graphHiddenIds.filter((x) => x !== id) : [];
    if (!d.prefs.graphHiddenIds.length) d.prefs.graphRange = d.prefs.graphCustomSource;
  }, { real: true });

  const options: Array<{ value: Range; label: string }> = [{ value: 'month', label: 'This month' }, { value: 'last7', label: 'Last 7 periods' }];
  if (p.graphRange === 'custom' || p.graphHiddenIds.length) options.push({ value: 'custom', label: 'Custom' });

  return (
    <div className="stack">
      <Segmented label="Chart range" value={p.graphRange} onChange={setRange} options={options} />
      <div className="trend-chips">
        <div className="card mini-stat"><span className="lbl">Average</span><span className="strong">{meta.completedCount ? fmtMoney(meta.averageSpent) : '—'}</span><span className="sub">per finished period</span></div>
        <div className="card mini-stat"><span className="lbl">Total</span><span className="strong">{fmtMoney(meta.totalSpent)}</span><span className="sub">{meta.count} pay period{meta.count === 1 ? '' : 's'}</span></div>
      </div>
      <section className="card">
        {meta.rows.length ? <BarChart meta={meta} onBar={(r) => openPeriod(engine, r)} /> : <p className="sub">No spending logged for these pay periods yet.</p>}
        <div className="chart-keys">
          <div className="chart-legend sub">
            <span><i className="swatch bg-bills" /> Budgeted</span>
            <span><i className="swatch bg-unassigned" /> Unassigned</span>
            <span><LineKey className="budget-key" /> Limit</span>
          </div>
          <div className="chart-legend sub">
            <span><i className="dot bg-save" /> Current</span><span><i className="dot bg-warn" /> 90%+</span><span><i className="dot" style={{ background: 'var(--bad)' }} /> Over limit</span>
          </div>
        </div>
        {!meta.completedCount && <p className="sub">The averages appear after a pay period finishes.</p>}
      </section>
      {/* Hidden pay periods: collapsed to a count until opened; gone when nothing is hidden. */}
      {p.graphRange === 'custom' && hiddenRows.length > 0 && (
        <details className="card disclosure hidden-periods">
          <summary>
            <span className="hidden-head"><span className="lbl">Hidden from the chart</span><span className="count" aria-label={`${hiddenRows.length} hidden`}>{hiddenRows.length}</span></span>
            <IconChevronDown />
          </summary>
          <div className="hidden-body">
            <div className="row-between"><span className="sub">Tap one to show it again.</span><button type="button" className="link-btn" onClick={() => unhide()}>Show all</button></div>
            <div className="chips hidden-list">{hiddenRows.map((r) => <button key={r.id} type="button" className="cp" onClick={() => unhide(r.id)}>{fmtRange(r.startMs, r.endMs)} · Show</button>)}</div>
          </div>
        </details>
      )}
      {avg.length > 0 && (
        <section className="card flush">
          <div className="pad"><span className="lbl">Average per pay period, by budget</span><div className="sub">From {avg[0].completedCount} finished pay period{avg[0].completedCount === 1 ? '' : 's'} in this chart</div></div>
          <div className="list">
            {avg.map((a) => (
              <div key={a.id} className="row no-lead">
                <span className="main-col"><span className="title">{displayName(data, a.id, a.name)}</span><span className="sub">{a.entryCount} log{a.entryCount === 1 ? '' : 's'} · in {a.periodsHit} of {a.completedCount} periods · {fmtMoney(a.total)} total</span></span>
                <span className="trail"><Amount value={a.average} /></span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** The pay period's status, shown as a dot by its total: over its spending limit, at 90%+ of it, or current (none when under). */
const status = (r: GraphRow) => periodStatus(r.limit, r.spent, r.isCurrentPeriod);

/** A short line sample for the legend (the spending-limit marker). */
function LineKey({ className }: { className: string }) {
  return <svg className={`line-key ${className}`} width="18" height="8" viewBox="0 0 18 8" aria-hidden="true"><line x1="1" x2="17" y1="4" y2="4" /></svg>;
}

function BarChart({ meta, onBar }: { meta: GraphMeta; onBar: (r: GraphRow) => void }) {
  const n = meta.rows.length;
  const compact = n >= 5;
  const W = 340, plotH = 152, top = 20, bottom = compact ? 20 : 32, left = 6, right = 6;
  const H = top + plotH + bottom;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const inner = W - left - right;
  const slot = inner / n;
  const bw = Math.min(46, slot * 0.62);
  const rx = Math.min(8, bw / 3);
  // Tall enough for the highest bar, spending limit or average.
  const scale = Math.max(1, ...meta.rows.map((r) => r.spent), ...meta.rows.map((r) => r.limit), meta.averageSpent);
  const y = (v: number) => top + plotH * (1 - Math.max(0, Math.min(1, v / scale)));
  // Each bar's height is its total: what was logged to Unassigned is the purple bottom part, the rest (blue) went to budgets.
  const bars = meta.rows.map((r, i) => {
    const cx = left + slot * i + slot / 2;
    const v = Math.max(0, r.spent);
    const h = Math.max(plotH * 0.04, (H - bottom) - y(v));
    const misc = Math.min(v, Math.max(0, r.unassignedSpent));
    return { r, cx, v, h, by: H - bottom - h, mh: v > 0 ? h * (misc / v) : 0, st: status(r), val: compact ? fmtMoneyCompact(r.spent) : fmtMoney(r.spent) };
  });

  const showAvg = meta.completedCount > 0 && meta.averageSpent > 0;
  const avgY = y(meta.averageSpent);
  const avgText = `avg ${fmtMoneyCompact(meta.averageSpent)}`;

  // Each bar's Unassigned amount, just above its purple part (or just inside it near its upper edge when the blue part
  // has no room), kept clear of the limit marker, the average line and the rounded corners. Left off when it's $0, when
  // the whole bar is Unassigned (the total already says it), or when it can't fit cleanly.
  const MISC_FS = 9.5;
  const miscLabels = bars.map((b) => {
    const amt = round2(Math.max(0, b.r.unassignedSpent));
    if (!showsUnassignedLabel(amt, round2(b.r.spent)) || b.mh <= 0 || b.mh >= b.h - 0.01) return null;
    // Whole dollars on narrow bars ("$42"), cents when there's room ("$41.75").
    const whole = amt >= 1000 ? fmtMoneyCompact(amt) : amt >= 1 ? `$${Math.round(amt)}` : `$${amt.toFixed(2)}`;
    let text = compact ? whole : fmtMoney(amt);
    if (!compact && textWidth(text, MISC_FS) > bw - 4) text = whole;
    const w = textWidth(text, MISC_FS);
    const base = placeInBarLabel({
      barTop: b.by, barBottom: b.by + b.h, splitY: b.by + b.h - b.mh, textW: w, barW: bw, size: MISC_FS,
      barRadius: rx, splitRadius: Math.min(5, bw / 5, b.mh / 2),
      lines: [...(b.r.limit > 0 ? [y(b.r.limit)] : []), ...(showAvg ? [avgY] : [])],
    });
    return base == null ? null : { id: b.r.id, cx: b.cx, base, text, w };
  });

  // The average label: at the right end, kept clear of the totals and the Unassigned amounts.
  const totals: Box[] = bars.map((b) => {
    const w = textWidth(`${b.st ? '\u25CF ' : ''}${b.val}`, 10.5);
    return { x1: b.cx - w / 2, x2: b.cx + w / 2, y1: b.by - 14, y2: b.by - 4 };
  });
  const miscBoxes: Box[] = miscLabels.filter(Boolean).map((m) => ({ x1: m!.cx - m!.w / 2 - 2, x2: m!.cx + m!.w / 2 + 2, y1: m!.base - 8, y2: m!.base + 2 }));
  const avgBase = showAvg ? placeAvgLabels([{ lineY: avgY, text: avgText }], [...totals, ...miscBoxes], W - right, 9, H - bottom - 3)[0] : 0;

  return (
    <svg className="bar-chart" viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Spending per pay period: budgeted and Unassigned">
      <line x1={left} x2={W - right} y1={H - bottom} y2={H - bottom} className="axis" />
      {bars.map(({ r, cx, v, h, by, mh, st }, i) => {
        const clip = `${uid}-bar${i}`;
        // The purple part's top corners are slightly rounded, so it curves into the blue above it. It runs a little
        // past the bottom so only its top corners show; the bar's own rounded outline clips the rest.
        const cr = Math.min(5, bw / 5, mh / 2);
        const label = `${fmtRange(r.startMs, r.endMs)}: spent ${fmtMoney(r.spent)} of a ${fmtMoney(r.limit)} spending limit, ${fmtMoney(r.unassignedSpent)} of it Unassigned${st === 'bad' ? ', over the limit' : st === 'warn' ? ', 90% or more of the limit' : ''}`;
        return (
          <g key={r.id} className="bar" role="button" tabIndex={0} aria-label={label} onClick={() => onBar(r)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onBar(r); } }}>
            <rect x={cx - slot / 2} y={top - 6} width={slot} height={plotH + 6} fill="transparent" />
            <clipPath id={clip}><rect x={cx - bw / 2} y={by} width={bw} height={h} rx={rx} /></clipPath>
            <g className="bar-fill" clipPath={`url(#${clip})`} opacity={r.isComplete || r.isCurrentPeriod ? 1 : 0.55}>
              <rect x={cx - bw / 2} y={by} width={bw} height={h} className={v > 0 ? 'seg-budgeted' : 'seg-empty'} />
              {mh > 0 && <rect x={cx - bw / 2} y={by + h - mh} width={bw} height={mh + cr + 1} rx={cr} className="seg-unassigned" />}
            </g>
            <rect x={cx - bw / 2} y={by} width={bw} height={h} rx={rx} className="bar-shape" />
            {r.limit > 0 && <line x1={cx - bw / 2 - 4} x2={cx + bw / 2 + 4} y1={y(r.limit)} y2={y(r.limit)} className="budget-tick" />}
            <text x={cx} y={H - bottom + 15} textAnchor="middle" className="lab">{fmtShort(r.startMs)}</text>
            {!compact && <text x={cx} y={H - bottom + 27} textAnchor="middle" className="lab faint">to {fmtShort(r.endMs)}</text>}
          </g>
        );
      })}
      {showAvg && <line x1={left} x2={W - right} y1={avgY} y2={avgY} className="avg-line" aria-hidden="true" />}
      {/* Totals and average labels go above the lines, each on a small card-coloured patch, so a line passing behind doesn't cut through the text. */}
      <g aria-hidden="true">
        {bars.map(({ r, cx, by, st, val }) => (
          <BackedText key={r.id} x={cx} y={by - 6} anchor="middle" className="val" text={`${st}${val}`}>
            {st && <tspan className={`st ${st}`}>{'●'} </tspan>}{val}
          </BackedText>
        ))}
        {miscLabels.map((m) => m && (
          <g key={`u-${m.id}`}>
            <rect className="misc-back" x={m.cx - m.w / 2 - 2.5} y={m.base - 8} width={m.w + 5} height={10.5} rx={3} />
            <text x={m.cx} y={m.base} textAnchor="middle" className="misc-val">{m.text}</text>
          </g>
        ))}
        {showAvg && <BackedText x={W - right} y={avgBase} anchor="end" className="avg-lab" text={avgText} />}
      </g>
    </svg>
  );
}

/** Under the spent total: what's left of the spending limit (or how far over it). Display only. */
function PeriodBalanceRow({ r }: { r: GraphRow }) {
  const b = periodBalance(r.limit, r.spent, r.isComplete);
  return (
    <div className="row-between period-balance">
      <span className="main-col"><span className="lbl">{b.label}</span>{b.note && <span className="sub">{b.note}</span>}</span>
      <Amount value={b.amount} tone={b.kind === 'over' ? 'bad' : b.kind === 'even' ? undefined : 'pos'} />
    </div>
  );
}

/** Chart text on a small card-coloured patch sized to the text (measured once drawn, and again when fonts finish loading). */
function BackedText({ x, y, anchor, className, text, children }: { x: number; y: number; anchor: 'start' | 'middle' | 'end'; className: string; text: string; children?: ReactNode }) {
  const ref = useRef<SVGTextElement>(null);
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    let live = true;
    const measure = () => {
      const el = ref.current;
      if (!live || !el || typeof el.getBBox !== 'function') return;
      try { const b = el.getBBox(); setBox(b.width > 0 ? { x: b.x, y: b.y, w: b.width, h: b.height } : null); } catch { setBox(null); }
    };
    measure();
    void document.fonts?.ready.then(measure);
    return () => { live = false; };
  }, [x, y, text]);
  return (
    <g>
      {box && <rect className="label-back" x={box.x - 3} y={box.y + 1} width={box.w + 6} height={Math.max(0, box.h - 2)} rx={3} />}
      <text ref={ref} x={x} y={y} textAnchor={anchor} className={className}>{children ?? text}</text>
    </g>
  );
}

function openPeriod(engine: PlanEngine, r: GraphRow) {
  openSheet((close) => <PeriodSheet engine={engine} r={r} onClose={close} />);
}

function PeriodSheet({ engine, r, onClose }: { engine: PlanEngine; r: GraphRow; onClose: () => void }) {
  const data = useActive();
  const logs = rangeEntries(engine.data, r.startMs, r.endMs);
  const byBudget = new Map<string, { name: string; total: number; count: number }>();
  for (const e of logs) {
    const k = e.extraId || e.extraName;
    const b = byBudget.get(k) || { name: displayName(data, e.extraId, e.extraName), total: 0, count: 0 };
    b.total = round2(b.total + e.amount);
    b.count += 1;
    byBudget.set(k, b);
  }
  const hide = () => {
    update((d) => {
      if (d.prefs.graphRange !== 'custom') {
        d.prefs.graphCustomSource = d.prefs.graphRange === 'last7' ? 'last7' : 'month';
        d.prefs.graphHiddenIds = [];
        d.prefs.graphRange = 'custom';
      }
      if (!d.prefs.graphHiddenIds.includes(r.id)) d.prefs.graphHiddenIds.push(r.id);
    }, { real: true });
    onClose();
  };
  return (
    <Sheet title={fmtRange(r.startMs, r.endMs)} eyebrow="Pay period" onClose={onClose}
      footer={<button type="button" className="btn ghost" onClick={hide}>Hide from chart</button>}>
      <div className="card-head end"><span><span className="lbl">Spent</span><br /><span className="strong" style={{ fontSize: 22 }}>{fmtMoney(r.spent)}</span></span>
        <span className="sub right">of a {fmtMoney(r.limit)} spending limit<br />{r.isCurrentPeriod ? <Chip tone="good">Current</Chip> : r.isComplete ? 'Finished' : 'Upcoming'}</span></div>
      <PeriodBalanceRow r={r} />
      {byBudget.size > 0 && (
        <div className="card flush"><div className="pad lbl">By budget</div><div className="list">
          {[...byBudget.values()].sort((a, b) => b.total - a.total).map((b) => (
            <div key={b.name} className="row no-lead"><span className="main-col"><span className="title">{b.name}</span><span className="sub">{b.count} log{b.count === 1 ? '' : 's'}</span></span><span className="trail"><Amount value={b.total} /></span></div>
          ))}
        </div></div>
      )}
      <div className="card flush"><div className="pad lbl">All logs</div>
        {logs.length ? <div className="list">{logs.map((e) => <LogRow key={e.id} e={e} />)}</div> : <p className="sub pad">Nothing logged in this pay period.</p>}
      </div>
    </Sheet>
  );
}
