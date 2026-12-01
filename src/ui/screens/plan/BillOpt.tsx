import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  allowedDays, describeDays, dueDayLabel, measure, optimize, payPeriodBills, pendingSwitches, pinches, recommendationData, switchCheck,
  undoChange, type Metrics, type OptItem, type Optimization, type PeriodBills, type Pinch, type PlannedChange, type Recommendation, type SwitchCheck,
} from '../../../engine/billOpt';
import { fmtMedium, fmtMonthLong, fmtShort, isoDate, parseISOToMs, type IsoDate } from '../../../engine/dates';
import { fmtMoney, round2 } from '../../../engine/money';
import type { AppData } from '../../../engine/types';
import { unassignedImpact } from '../../../state/impact';
import { openSheet } from '../../../state/sheets';
import { update, useActive, useStore } from '../../../state/store';
import { ImpactPreview } from '../../components/ImpactPreview';
import { Sheet } from '../../components/Sheet';
import { Chip, Note } from '../../components/bits';
import { Segmented } from '../../components/controls';
import { IconAlert, IconCheckCircle, IconChevronRight } from '../../icons';
import { PlanHeader } from './common';
import { openConfirmChange, openConfirmReserve, openDueFlex } from './BillOptSheets';

const dayName = dueDayLabel;
/** "a, b and c". */
const joinAnd = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const short = (iso: IsoDate) => fmtShort(parseISOToMs(iso));

/** Everything the page shows, worked out once per change to your data. */
export interface OptView {
  months: number;
  opt: Optimization;
  current: Metrics;
  recs: Array<{ rec: Recommendation; after: AppData; metrics: Metrics; checks: SwitchCheck[] }>;
  periods: PeriodBills[];
  pinches: Pinch[];
}

export function computeView(data: AppData, today: IsoDate, months: number): OptView {
  const opt = optimize(data, today, months);
  const current = measure(data, today, months);
  const recs = opt.recommendations.map((rec) => {
    const after = recommendationData(data, rec);
    return { rec, after, metrics: measure(after, today, months), checks: rec.changes.map((c) => switchCheck(data, after, c, today, months)) };
  });
  return { months, opt, current, recs, periods: payPeriodBills(data, today, 4), pinches: pinches(data, today, months) };
}

const KIND_LABEL: Record<Recommendation['kind'], string> = { best: 'Best date changes', fewest: 'Fewest date changes', one: 'One date change', reserve: 'No calls needed' };

/** Plan › Bill Optimization. */
export function BillOptPage() {
  const data = useActive();
  const today = useStore((s) => s.today);
  const months = data.prefs.billOptMonths ?? 12;
  const [view, setView] = useState<{ key: string; v: OptView } | null>(null);
  const key = `${months}`;
  // Worked out just after the page draws, so opening it never stalls; the last result stays up while it refreshes.
  useEffect(() => {
    const t = window.setTimeout(() => setView({ key, v: computeView(data, today, months) }), 16);
    return () => window.clearTimeout(t);
  }, [data, today, months, key]);
  const pending = useMemo(() => pendingSwitches(data, today), [data, today]);
  const v = view?.v;
  const stale = !view || view.key !== key;

  return (
    <div className="page page-narrow">
      <PlanHeader title="Bill Optimization" />
      {pending.length > 0 && <PendingCard pending={pending} />}
      {!v ? (
        <section className="card"><p className="sub">Checking {months} months of paydays…</p></section>
      ) : !v.current.periods.length || !(data.settings.pay.paycheckCap > 0) ? (
        <Note tone="info">Add your paycheck under Plan › Income first. Bill Optimization works out how your bills fall on each payday.</Note>
      ) : (
        <div className={`stack opt-body${stale ? ' is-stale' : ''}`}>
          <Summary v={v} months={months} />
          <NextPaychecks periods={v.periods} pinches={v.pinches} months={months} />
          <div className="section-head"><span className="lbl">Suggestions</span></div>
          {v.recs.length ? v.recs.map((r) => <RecCard key={r.rec.kind} r={r} v={v} />) : (
            <Note tone="ok">
              {v.pinches.length
                ? <>No change to the bills you can move helps here. Mark more bills as movable below if their dates can change.</>
                : <>Your bills are already spread so each paycheck moves an even share to Bills. Nothing to change.</>}
            </Note>
          )}
          <DueDatesCard items={v.opt.items} />
          <p className="sub opt-foot">Simulations only: nothing changes until you confirm a new due date with the company and save it here.</p>
        </div>
      )}
    </div>
  );
}

function Summary({ v, months }: { v: OptView; months: number }) {
  const today = useStore((s) => s.today);
  const cur = v.current;
  const best = v.recs.reduce<OptView['recs'][number] | null>((b, r) => (!b || r.metrics.unassignedMin > b.metrics.unassignedMin + 0.004 ? r : b), null);
  return (
    <section className="card opt-hero">
      <div className="card-head">
        <span className="lbl">Lowest Unassigned</span>
        <Segmented size="sm" label="How far ahead" value={String(months) as '12' | '24'}
          options={[{ value: '12', label: '12 mo' }, { value: '24', label: '24 mo' }]}
          onChange={(m) => update((d) => { d.prefs.billOptMonths = m === '24' ? 24 : 12; }, { real: true })} />
      </div>
      <div className="opt-hero-row">
        <span className={`money m-md${cur.unassignedMin < 0 ? ' danger-t' : ''}`}>{fmtMoney(cur.unassignedMin)}</span>
        <span className="sub">{cur.lowest ? `${(isoDate(cur.lowest.ms).slice(0, 4) === today.slice(0, 4) ? fmtShort : fmtMedium)(cur.lowest.ms)} paycheck · ` : ''}next {months} months</span>
      </div>
      {best && best.metrics.unassignedMin > cur.unassignedMin + 0.5 ? (
        <p className="sub body">Can be <b className="save-t">{fmtMoney(best.metrics.unassignedMin)}</b>{cur.below > best.metrics.below ? <>, with {best.metrics.below === 0 ? 'no' : best.metrics.below} paycheck{best.metrics.below === 1 ? '' : 's'} under your Safety net instead of {cur.below}</> : null}. See the suggestions below.</p>
      ) : (
        <p className="sub body">{cur.below ? `${cur.below} paycheck${cur.below === 1 ? ' is' : 's are'} under your Safety net minimum.` : 'Every paycheck stays above your Safety net minimum.'}</p>
      )}
      <p className="sub opt-principle">Due dates don't add money. They decide whether it reaches you at payday or waits in Bills until the 1st.</p>
    </section>
  );
}

/** Repeated bills in a pay period shown once with a count: "Childcare ×3 $540.00". */
function billsLine(p: PeriodBills, max = 2): string {
  const by = new Map<string, { name: string; amount: number; n: number }>();
  for (const b of p.bills) {
    const x = by.get(b.id) || { name: b.name, amount: 0, n: 0 };
    x.amount = round2(x.amount + b.amount);
    x.n += 1;
    by.set(b.id, x);
  }
  const list = [...by.values()].sort((a, b) => b.amount - a.amount);
  const parts = list.slice(0, max).map((x) => `${x.name}${x.n > 1 ? ` ×${x.n}` : ''} ${fmtMoney(x.amount)}`);
  if (list.length > max) parts.push(`${list.length - max} more`);
  return parts.join(' · ');
}

function NextPaychecks({ periods, pinches: list, months }: { periods: PeriodBills[]; pinches: Pinch[]; months: number }) {
  const first = list[0];
  return (
    <section className="card flush">
      <div className="pad card-head"><span className="lbl">How your bills fall</span><span className="sub">Next {periods.length} paychecks</span></div>
      <div className="list">
        {periods.map((p) => (
          <div key={p.start} className={`row no-lead opt-period${p.below ? ' is-low' : ''}`}>
            <span className="main-col">
              <span className="title">{fmtShort(p.start)} – {fmtShort(p.end)}</span>
              <span className="sub">{fmtMoney(p.billsDue)} of bills due</span>
              <span className="sub">Moves {fmtMoney(p.move)} to Bills{p.move > p.evenShare + 0.004 ? <span className="warn-t"> · {fmtMoney(round2(p.move - p.evenShare))} extra</span> : null}</span>
              {p.bills.length > 0 && <span className="bills-line">{billsLine(p)}</span>}
              {p.handBack > 0.004 && <span className="sub save-t">{fmtMoney(p.handBack)} comes back on the 1st</span>}
            </span>
            <span className="trail"><span className={`amt${p.unassigned < 0 ? ' danger-t' : ''}`}>{fmtMoney(p.unassigned)}</span><span className="sub">Unassigned</span></span>
          </div>
        ))}
      </div>
      {first ? (
        <div className="pad">
          <Note tone="info">
            Your {fmtShort(first.from)} paycheck has to cover {fmtMoney(first.bills)} of bills due through {fmtShort(first.through)} on its own{first.paychecks > 1 ? ` (with the paychecks before it)` : ''}
            {first.top.length ? <>, mostly {joinAnd(first.top.map((t) => `${t.name} (${fmtMoney(t.amount)})`))}</> : null}. An even share is {fmtMoney(first.evenShare)} a paycheck, so each {fmtMonthLong(first.mk).split(' ')[0]} paycheck moves {fmtMoney(first.extra)} extra, and it comes back on the 1st.
            {list.length >= months ? ` It happens every month for the next ${months} months.` : list.length > 1 ? ` It happens in ${list.length} of the next ${months} months.` : ''}
          </Note>
        </div>
      ) : (
        <div className="pad"><Note tone="ok">Every month, each paycheck moves an even share to Bills. No money waits there for the 1st.</Note></div>
      )}
    </section>
  );
}

function costText(c: PlannedChange): string {
  if (c.kind !== 'loan') return '';
  if (Math.abs(c.cost) < 0.5) return 'No interest difference.';
  return c.cost > 0 ? `About ${fmtMoney(c.cost)} more interest, once.` : `About ${fmtMoney(-c.cost)} less interest, once.`;
}

function RecCard({ r, v }: { r: OptView['recs'][number]; v: OptView }) {
  const { rec, metrics } = r;
  const cur = v.current;
  const cost = round2(rec.changes.reduce((t, c) => t + c.cost, 0));
  return (
    <section className={`card rec-card${rec.kind === 'reserve' ? ' rec-reserve' : ''}`}>
      <div className="card-head">
        <span className="lbl">{KIND_LABEL[rec.kind]}</span>
        <Chip tone={rec.kind === 'reserve' ? 'good' : 'bills'}>{rec.kind === 'reserve' ? 'Setting' : `${rec.changes.length} change${rec.changes.length === 1 ? '' : 's'}`}</Chip>
      </div>
      {rec.kind === 'reserve' && rec.reserve ? (
        <div className="rec-change">
          <span className="strong">Keep {fmtMoney(rec.reserve.amount)} in the Bills account</span>
          <span className="sub">It pays bills due before their paycheck arrives and refills by month end, so each paycheck moves an even share.</span>
        </div>
      ) : rec.changes.map((c) => (
        <div key={c.key} className="rec-change">
          <span className="rec-line"><span className="strong">{c.name}</span><span className="days">{dayName(c.fromDay)} → {dayName(c.toDay)}</span></span>
          <span className="sub">{c.okDays.length > 1 ? `Any day ${describeDays(c.okDays)} works the same` : `Only the ${dayName(c.toDay)} works`}</span>
        </div>
      ))}
      <div className="rec-gains">
        <span>Lowest Unassigned <span className={cur.unassignedMin < 0 ? 'danger-t' : ''}>{fmtMoney(cur.unassignedMin)}</span> → <b className="save-t">{fmtMoney(metrics.unassignedMin)}</b></span>
        {cur.below !== metrics.below && <span>Under your Safety net: {cur.below} → {metrics.below} paycheck{metrics.below === 1 ? '' : 's'}</span>}
        <span className="sub">{rec.kind === 'reserve' ? 'No cost: it stays your money, kept in Bills.' : Math.abs(cost) >= 0.5 ? (cost > 0 ? `One-time cost: about ${fmtMoney(cost)} of loan interest.` : `Saves about ${fmtMoney(-cost)} of loan interest, once.`) : 'No interest cost.'}</span>
      </div>
      <button type="button" className="btn sm ghost" onClick={() => openRecommendation(r, v)}>See the details<IconChevronRight /></button>
    </section>
  );
}

function PendingCard({ pending }: { pending: ReturnType<typeof pendingSwitches> }) {
  return (
    <section className="card flush">
      <div className="pad"><span className="lbl">Switching soon</span></div>
      <div className="list">
        {pending.map((p) => (
          <div key={p.key} className="row no-lead">
            <span className="main-col">
              <span className="title">{p.name}: {dayName(p.fromDay)} → {dayName(p.toDay)}</span>
              <span className="sub">The {short(p.from)} payment is made on {short(p.to)}, then on the {dayName(p.toDay)}.</span>
            </span>
            <span className="trail">
              <button type="button" className="link-btn" onClick={() => update((d) => { undoChange(d, p.kind, p.id); }, { undo: `${p.name} is back on the ${dayName(p.fromDay)}` })}>Undo</button>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function DueDatesCard({ items }: { items: OptItem[] }) {
  const can = items.filter((i) => i.movable);
  const fixed = items.filter((i) => !i.movable);
  const reasonText = (i: OptItem) => i.reason === 'fixed' ? "Can't change" : i.reason === 'not-monthly' ? 'Not monthly' : i.reason === 'changing' ? `Switching ${i.changingOn ? short(i.changingOn) : ''}` : 'No days allowed';
  const byDay = (a: OptItem, b: OptItem) => (a.day || 99) - (b.day || 99) || a.name.localeCompare(b.name);
  return (
    <details className="card due-dates">
      <summary className="due-head">
        <span className="main-col"><span className="lbl">Due dates you can change</span><span className="sub">{can.length} can move · {fixed.length} stay put</span></span>
        <IconChevronRight className="chev" />
      </summary>
      <p className="sub">Suggestions only move bills whose due date can change, to days the company allows (any day from the 1st to the 28th unless you set it). Tap a bill to change that.</p>
      <div className="list">
        {[...items].sort(byDay).map((i) => (
          <button key={i.key} type="button" className="row no-lead" disabled={i.reason === 'not-monthly'} onClick={() => openDueFlex(i)}>
            <span className="main-col">
              <span className="title">{i.name}</span>
              <span className="sub">{i.day ? `${dayName(i.day)} · ` : ''}{fmtMoney(i.amount)}{i.kind === 'loan' ? ' · loan' : ''}</span>
            </span>
            <span className="trail">
              {i.movable
                ? <span className="sub">{i.flex?.from != null ? describeDays(allowedDays(i.flex)).replace(/^the /, '') : 'Can move'}</span>
                : <span className={`sub${i.reason === 'fixed' ? ' warn-t' : ' faint'}`}>{reasonText(i)}</span>}
            </span>
          </button>
        ))}
      </div>
    </details>
  );
}

// ---------- details ----------

function openRecommendation(r: OptView['recs'][number], v: OptView) {
  openSheet((close) => <RecommendationSheet r={r} v={v} onClose={close} />);
}

function Check({ ok, children }: { ok: boolean; children: ReactNode }) {
  return <div className={`check${ok ? '' : ' bad'}`}>{ok ? <IconCheckCircle /> : <IconAlert />}<span>{children}</span></div>;
}

function BeforeAfter({ now, after, extraRows }: { now: Metrics; after: Metrics; extraRows?: Array<[string, string, string]> }) {
  const n = now.periods.length;
  const both = (m: Metrics) => fmtMoney(round2(m.unassignedTotal + m.released - m.added));
  const rows: Array<[string, string, string, string?]> = [
    ['Bills move per paycheck', fmtMoney(now.movesAvg), fmtMoney(after.movesAvg), `Average · highest ${fmtMoney(now.movesMax)} → ${fmtMoney(after.movesMax)}`],
    ['Spending money per paycheck', fmtMoney(now.spendingAvg), fmtMoney(after.spendingAvg), 'Average'],
    ['Unassigned per paycheck', fmtMoney(now.unassignedAvg), fmtMoney(after.unassignedAvg), 'Average'],
    ['Lowest Unassigned', fmtMoney(now.unassignedMin), fmtMoney(after.unassignedMin)],
    ['Under your Safety net', `${now.below}`, `${after.below}`, `Paychecks, of ${n}`],
    ['Swing between paychecks', fmtMoney(now.swing), fmtMoney(after.swing), 'Average change'],
    [`Unassigned, ${now.months} months`, fmtMoney(now.unassignedTotal), fmtMoney(after.unassignedTotal), 'At payday'],
    ['Comes back on the 1st', fmtMoney(now.released), fmtMoney(after.released), 'Moved to Bills early'],
    ['Both together', both(now), both(after), 'The same money either way'],
    ['Kept in Bills on average', fmtMoney(now.avgBills), fmtMoney(after.avgBills), 'Waiting for upcoming bills'],
  ];
  return (
    <div className="ba-table" role="table" aria-label="Before and after">
      <div className="ba-row ba-head" role="row"><span role="columnheader" /><span role="columnheader">Now</span><span role="columnheader">After</span></div>
      {[...rows, ...(extraRows ?? [])].map(([label, a, b, sub]) => (
        <div key={label} className="ba-row" role="row">
          <span role="rowheader" className="ba-label">{label}{sub && <span className="sub">{sub}</span>}</span>
          <span role="cell" className="amt ba-now">{a}</span>
          <span role="cell" className={`amt${a !== b ? ' ba-changed' : ''}`}>{b}</span>
        </div>
      ))}
    </div>
  );
}

function RecommendationSheet({ r, v, onClose }: { r: OptView['recs'][number]; v: OptView; onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const { rec, metrics: after, after: afterData, checks } = r;
  const now = v.current;
  const impact = useMemo(() => unassignedImpact(data, afterData, today, { count: 6 }), [data, afterData, today]);
  const cost = round2(rec.changes.reduce((t, c) => t + c.cost, 0));
  const totalNow = round2(now.unassignedTotal + now.released - now.added);
  const totalAfter = round2(after.unassignedTotal + after.released - after.added);
  const reserve = rec.reserve;
  const startNow = now.startNow, startAfter = after.startNow;
  const cushion = data.settings.cushion;
  const title = reserve ? 'Keep a smoothing reserve' : `Move ${rec.changes.length} due date${rec.changes.length === 1 ? '' : 's'}`;
  const pinch = v.pinches[0];

  return (
    <Sheet title={title} eyebrow="Bill Optimization" onClose={onClose}>
      {reserve ? (
        <div className="stack">
          <p className="sub body">
            Keep {fmtMoney(reserve.amount)} in the Bills account from {fmtMonthLong(reserve.from)} on. Bills due before the paycheck that covers them are paid from it, and it fills back up by the end of the month. So every paycheck moves an even share instead of {pinch ? `${fmtMoney(pinch.extra)} extra` : 'extra'}.
          </p>
          <Note tone="info">
            {startNow < 0
              ? <>On {fmtShort(parseISOToMs(`${reserve.from}-01`))}, keep {fmtMoney(Math.min(reserve.amount, -startNow))} of the {fmtMoney(-startNow)} extra in the Bills account{startAfter > 0.004 ? <> and add {fmtMoney(startAfter)}</> : startAfter < -0.004 ? <> (you can still move {fmtMoney(-startAfter)} out)</> : null}. If you already moved it out, move it back.</>
              : <>Add {fmtMoney(reserve.amount)} to the Bills account on {fmtShort(parseISOToMs(`${reserve.from}-01`))}.</>}
            {' '}It stays your money: turn it off any time and it comes back on the next 1st.
          </Note>
          <button type="button" className="btn" onClick={() => { onClose(); openConfirmReserve(reserve.amount); }}>Turn on the reserve…</button>
        </div>
      ) : (
        <div className="stack">
          {rec.reserveAfter > 0 && <Note tone="info">These changes don't cover every month. A {fmtMoney(rec.reserveAfter)} smoothing reserve would cover the rest.</Note>}
          {rec.changes.map((c, i) => {
            const chk = checks[i];
            return (
              <section key={c.key} className="opt-change">
                <div className="rec-line"><span className="strong">{c.name}</span><span className="days">{dayName(c.fromDay)} → {dayName(c.toDay)}</span></div>
                <p className="sub body">
                  {c.okDays.length > 1 ? <>Any day {describeDays(c.okDays)} works the same for your paychecks; the {dayName(c.toDay)} is the smallest move. </> : null}
                  The payment due {short(c.from)} is made on {short(c.to)} ({Math.abs(c.shift)} day{Math.abs(c.shift) === 1 ? '' : 's'} {c.shift >= 0 ? 'later' : 'earlier'}), then on the {dayName(c.toDay)} every month.
                  {chk?.gap != null ? ` That one gap between payments is ${chk.gap} days.` : ''} {costText(c)}
                </p>
                <div className="checks">
                  <Check ok={!!chk?.sameCount}>{chk?.sameCount ? 'Paid once in every pay cycle: nothing doubled or skipped.' : 'Some pay cycles would pay it twice or not at all.'}</Check>
                  {c.shift > 0 && <Check ok={false}>Only after {c.kind === 'loan' ? 'your lender confirms' : `${c.name} confirms`} the new date. Until then, the {short(c.from)} payment is still due {c.kind === 'loan' ? 'and paying it late can cost a fee' : 'on its usual day'}.</Check>}
                  {c.kind === 'bill' && <Check ok={false}>Ask whether the switch adds a fee or a partial charge.</Check>}
                </div>
                <button type="button" className="btn sm" onClick={() => { onClose(); openConfirmChange(c); }}>I changed it…</button>
              </section>
            );
          })}
        </div>
      )}

      <div className="stack">
        <span className="lbl">Before and after · {now.months} months</span>
        <BeforeAfter now={now} after={after} extraRows={[['One-time cost', '—', reserve ? '$0.00' : Math.abs(cost) >= 0.005 ? fmtMoney(cost) : '$0.00']]} />
        <div className="checks">
          <Check ok={after.added <= now.added + 0.004}>{after.added <= now.added + 0.004 ? 'No money to add to Bills, now or during the switch.' : `${fmtMoney(after.added)} would have to be added to Bills.`}</Check>
          <Check ok={after.lowestBills >= cushion - 0.009}>{after.lowestBills >= cushion - 0.009 ? `Bills never dips under your ${fmtMoney(cushion)} cushion.` : `Bills dips to ${fmtMoney(after.lowestBills)}, under your cushion.`}</Check>
          <Check ok={after.equalMoves}>{after.equalMoves ? 'Both paychecks in a month still move the same amount to Bills; only that amount changes, and months can still differ.' : 'Paychecks in the same month would move different amounts.'}</Check>
          <Check ok>Savings moves, budgets and your cushion stay the same.</Check>
        </div>
        <Note tone="info">
          Nothing is created: over {now.months} months, Unassigned plus what comes back on the 1st is {fmtMoney(totalNow)} now and {fmtMoney(totalAfter)} after.
          {' '}{now.released - after.released > 0.5 ? <>The {fmtMoney(round2(now.released - after.released))} that waited in Bills until the 1st reaches you at payday instead. </> : null}
          {Math.abs(totalAfter - totalNow) >= 0.5 ? (totalAfter < totalNow ? <>The {fmtMoney(round2(totalNow - totalAfter))} difference is the extra loan interest.</> : <>The {fmtMoney(round2(totalAfter - totalNow))} difference is loan interest saved.</>) : null}
          {reserve ? <> The reserve itself is set aside once and stays in Bills.</> : null}
        </Note>
      </div>
      <ImpactPreview impact={impact} title="Unassigned each paycheck" />
    </Sheet>
  );
}
