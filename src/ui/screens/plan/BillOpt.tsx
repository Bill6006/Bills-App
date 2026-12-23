import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  allowedDays, chooseOptions, describeDays, dueDayLabel, measure, MIN_GAIN, optimize, payPeriodBills, pendingSwitches, pinches,
  recommendationData, reserveFunding, shortfall, switchCheck, timingGain, totalWith, undoChange, worthChanging, type TimingGain,
  type Metrics, type OptItem, type Optimization, type PeriodBills, type Pinch, type PlannedChange, type Recommendation, type Relation, type SwitchCheck,
} from '../../../engine/billOpt';
import { fmtMedium, fmtMonthLong, fmtShort, isoDate } from '../../../engine/dates';
import { fmtMoney, round2 } from '../../../engine/money';
import type { AppData } from '../../../engine/types';
import { unassignedImpact } from '../../../state/impact';
import { openSheet } from '../../../state/sheets';
import { update, useActive, useStore } from '../../../state/store';
import { ImpactPreview } from '../../components/ImpactPreview';
import { Sheet } from '../../components/Sheet';
import { Chip, Note } from '../../components/bits';
import { Segmented } from '../../components/controls';
import { IconCheckCircle, IconChevronRight } from '../../icons';
import { PlanHeader } from './common';
import { openConfirmChange, openConfirmReserve, openDueFlex } from './BillOptSheets';
import { BeforeAfterBars, Disclosure, Fold, fundingText, GainHero, Line, MetricList, Tiles, gains, joinAnd, plural, shortIso } from './BillOptParts';

const dayName = dueDayLabel;

type RecView = { rec: Recommendation; after: AppData; metrics: Metrics; checks: SwitchCheck[] };

/** Everything the page shows, worked out once per change to your data. */
export interface OptView {
  months: number;
  opt: Optimization;
  current: Metrics;
  recs: RecView[];
  periods: PeriodBills[];
  pinches: Pinch[];
  /** On the 12-month view: what looking 24 months ahead would find (null when it finds nothing worth a change). */
  longTerm: TimingGain | null;
}

export function computeView(data: AppData, today: string, months: number): OptView {
  const opt = optimize(data, today, months);
  const current = measure(data, today, months);
  const recs = opt.recommendations.map((rec) => {
    const after = recommendationData(data, rec);
    return { rec, after, metrics: measure(after, today, months), checks: rec.changes.map((c) => switchCheck(data, after, c, today, months)) };
  });
  const ahead = months === 12 ? timingGain(data, today, 24) : null;
  return { months, opt, current, recs, periods: payPeriodBills(data, today, 4), pinches: pinches(data, today, months), longTerm: ahead && worthChanging(ahead) ? ahead : null };
}

/** What a suggestion asks of you, as a title: "Move Car loan to the 2nd", "Keep $150 in the Bills account". */
function titleOf(rec: Recommendation): string {
  const n = rec.changes.length;
  const dates = n === 1 ? `Move ${rec.changes[0].name} to the ${dayName(rec.changes[0].toDay)}` : `Move ${plural(n, 'due date')}`;
  if (rec.reserve && n) return `${dates} and keep ${fmtMoney(rec.reserve.amount)} in Bills`;
  if (rec.reserve) return `Keep ${fmtMoney(rec.reserve.amount)} in the Bills account`;
  return dates;
}

/** What it takes, in one line: calls, money set aside, and (unless the trade-offs say it) interest. */
function effortLine(rec: Recommendation, withCost = true): string {
  const calls = rec.changes.length;
  const cost = round2(rec.changes.reduce((t, c) => t + Math.max(0, c.cost), 0));
  return [
    calls ? plural(calls, 'call') : 'No calls',
    rec.reserve ? `${fmtMoney(rec.reserve.amount)} set aside in Bills` : 'nothing set aside',
    ...(withCost ? [cost >= 0.5 ? `about ${fmtMoney(cost)} interest` : 'no interest'] : []),
  ].join(' · ');
}

/** The changes in one line, grouped by new day: "Gym, Streaming, Insurance and 3 more → the 2nd". */
function changesLine(rec: Recommendation): string {
  const byDay = new Map<number, string[]>();
  for (const c of rec.changes) byDay.set(c.toDay, [...(byDay.get(c.toDay) ?? []), c.name]);
  return [...byDay].map(([day, names]) => {
    const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names;
    return `${joinAnd(shown)} → the ${dayName(day)}`;
  }).join('; ');
}

const RELATION_LABEL: Record<Relation, string> = { better: 'Better result', same: 'Same result', less: 'Smaller gain' };

/** Plan › Bill Optimization: the result first, what to do next, everything else folded away. */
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
  const picker = (
    <Segmented size="sm" label="How far ahead" value={String(months) as '12' | '24'}
      options={[{ value: '12', label: '12 mo' }, { value: '24', label: '24 mo' }]}
      onChange={(m) => update((d) => { d.prefs.billOptMonths = m === '24' ? 24 : 12; }, { real: true })} />
  );

  return (
    <div className="page page-narrow">
      <PlanHeader title="Bill Optimization" action={picker} />
      {pending.length > 0 && <PendingCard pending={pending} />}
      {!v ? (
        <section className="card"><p className="ob-text">Checking {months} months of paydays…</p></section>
      ) : !v.current.periods.length || !(data.settings.pay.paycheckCap > 0) ? (
        <Note tone="info">Add your paycheck under Plan › Income first. Bill Optimization works out how your bills fall on each payday.</Note>
      ) : (
        <Results v={v} stale={stale} />
      )}
    </div>
  );
}

function Results({ v, stale }: { v: OptView; stale: boolean }) {
  const pick = chooseOptions(v.recs.map((r) => r.rec));
  const viewOf = (rec: Recommendation) => v.recs.find((r) => r.rec === rec)!;
  const primary = pick.primary ? viewOf(pick.primary) : null;
  return (
    <div className={`ob-body${stale ? ' is-stale' : ''}`}>
      {primary ? <ResultHero r={primary} v={v} /> : <NoChangeHero v={v} />}
      {primary && <RecCard r={primary} v={v} />}
      {pick.alternatives.length > 0 && (
        <>
          <h2 className="ob-section">Other ways to get {pick.alternatives.every((a) => a.relation === 'same') ? 'the same result' : 'there'}</h2>
          {pick.alternatives.map((a) => <RecCard key={a.rec.kind} r={viewOf(a.rec)} v={v} relation={a.relation} />)}
        </>
      )}
      <h2 className="ob-section">More detail</h2>
      {primary && (
        <Disclosure title="Before and after" sub={`${v.months} months · ${plural(v.current.periods.length, 'paycheck')}`}>
          <MetricList now={v.current} after={primary.metrics} cost={primary.rec.changes.reduce((t, c) => t + c.cost, 0)} reserve={primary.rec.reserve} />
        </Disclosure>
      )}
      <Disclosure title="How your bills fall" sub={`Your next ${plural(v.periods.length, 'paycheck')}`}>
        <NextPaychecks periods={v.periods} pinches={v.pinches} months={v.months} />
      </Disclosure>
      {pick.others.length > 0 && (
        <Disclosure title="More options" sub={plural(pick.others.length, 'other option')}>
          <div className="list ob-list">{pick.others.map((o) => <OtherOption key={o.rec.kind} r={viewOf(o.rec)} v={v} relation={o.relation} />)}</div>
        </Disclosure>
      )}
      <DueDatesCard items={v.opt.items} />
      <Disclosure title="How this works">
        <HowItWorks />
      </Disclosure>
      <p className="ob-foot">Nothing changes until you confirm a new due date with the company and save it here.</p>
    </div>
  );
}

// ---------- the result ----------

/** The first paycheck a suggestion helps, when it isn't the next one. */
function startsLine(now: OptView['current'], after: OptView['current'], today: string): string | null {
  const i = after.periods.findIndex((p, k) => p.unassigned - (now.periods[k]?.unassigned ?? p.unassigned) >= 0.5);
  if (i <= 0) return null;
  const ms = after.periods[i].ms;
  const year = Number(today.slice(0, 4)), later = isoDate(ms) >= `${year + 1}${today.slice(4)}`;
  return `Starts with your ${fmtMedium(ms)} paycheck${later ? ', after the first 12 months' : ''}`;
}

function ResultHero({ r, v }: { r: RecView; v: OptView }) {
  const today = useStore((s) => s.today);
  const now = v.current, after = r.metrics;
  const starts = startsLine(now, after, today);
  return (
    <section className="card ob-hero">
      <span className="ob-eyebrow">What you could gain</span>
      <GainHero now={now} after={after} months={v.months} />
      <BeforeAfterBars now={now} after={after} />
      {starts && <Line tone="info">{starts}</Line>}
      {now.below !== after.below && <Line tone="ok">Paychecks under your Safety net: {now.below}{'\u00a0→\u00a0'}{after.below}</Line>}
      <p className="ob-note">Not new income: it's money you already have, reaching you at payday instead of being returned from Bills later.</p>
    </section>
  );
}

function NoChangeHero({ v }: { v: OptView }) {
  const today = useStore((s) => s.today);
  const cur = v.current;
  const st = v.opt.status;
  const when = cur.lowest ? (isoDate(cur.lowest.ms).slice(0, 4) === today.slice(0, 4) ? fmtShort : fmtMedium)(cur.lowest.ms) : '';
  const reason = !v.pinches.length
    ? 'Every paycheck already sends an even share to Bills, so no due-date change can do better.'
    : st.belowThreshold
      ? `The best change you allow would add less than ${fmtMoney(MIN_GAIN)} a paycheck, so it isn't worth a call.`
      : 'No change to the due dates you allow would help.';
  return (
    <section className="card ob-hero">
      <div className="ob-ok"><IconCheckCircle />No changes needed</div>
      <p className="ob-text">{reason}</p>
      <Tiles items={[
        { label: 'Lowest Unassigned', value: fmtMoney(cur.unassignedMin), sub: when ? `${when} paycheck` : undefined, bad: cur.unassignedMin < 0 },
        { label: 'Average Unassigned', value: fmtMoney(cur.unassignedAvg), sub: 'per paycheck', bad: cur.unassignedAvg < 0 },
      ]} />
      <p className="ob-small">Projected over the next {v.months} months{cur.below ? `; ${plural(cur.below, 'paycheck')} under your Safety net` : ''}.</p>
      <Limits v={v} />
      {v.longTerm && (
        <div className="ob-longterm">
          <Line tone="info">
            Looking 24 months ahead: <span className="save-t">{v.longTerm.avg >= MIN_GAIN ? `+${fmtMoney(v.longTerm.avg)}` : `up to +${fmtMoney(v.longTerm.max)}`} per paycheck</span>{v.longTerm.firstMs != null ? `, from ${fmtMonthLong(isoDate(v.longTerm.firstMs).slice(0, 7))}` : ''}.
          </Line>
          <button type="button" className="btn ghost" onClick={() => update((d) => { d.prefs.billOptMonths = 24; }, { real: true })}>See 24 months</button>
        </div>
      )}
    </section>
  );
}

/** How sure the suggestion is, as a short chip. */
function statusChip(v: OptView): ReactNode {
  const st = v.opt.status;
  if (st.leftOut) return <Chip tone="good">Within {fmtMoney(Math.max(st.leftOut.min, st.leftOut.avg))} of best</Chip>;
  if (st.optimal) return <Chip tone="good">Best possible</Chip>;
  return <Chip tone="warn">Best found</Chip>;
}

/** What your limits might be holding back (a fixed bill, limited days, a payment due too soon). */
function Limits({ v }: { v: OptView }) {
  const lines = v.opt.status.limits.map((l) => {
    const who = joinAnd(l.names);
    const more = l.avg >= l.min ? `up to ${fmtMoney(l.avg)} more per paycheck on average` : `up to ${fmtMoney(l.min)} more on your Lowest Unassigned`;
    if (l.kind === 'fixed') return `${who} is marked as fixed. If its due date can move: ${more}.`;
    if (l.kind === 'days') return `${who} only allows some days. Any day: ${more}.`;
    return `${who} has a payment due within a week. If that one could switch too: ${more}.`;
  });
  if (!lines.length) return null;
  return <div className="ob-lines">{lines.map((t) => <Line key={t} tone="info">{t}</Line>)}</div>;
}

// ---------- recommendation cards ----------

/** A compact card for one way forward: what to change, what it does, what it costs. */
function RecCard({ r, v, relation }: { r: RecView; v: OptView; relation?: Relation }) {
  const { rec } = r;
  const primary = !relation;
  const [first, rest] = [rec.changes.slice(0, 3), rec.changes.slice(3)];
  return (
    <section className={`card ob-rec${primary ? ' primary' : ''}`}>
      <div className="ob-rec-head">
        {primary ? <Chip tone="bills">Recommended</Chip> : <Chip tone={relation === 'better' ? 'good' : undefined}>{RELATION_LABEL[relation]}</Chip>}
        {primary && rec.changes.length > 0 && statusChip(v)}
      </div>
      <h3 className="ob-rec-title">{titleOf(rec)}</h3>
      <p className="ob-effort">{effortLine(rec, !primary)}</p>
      {!primary && rec.changes.length > 1 && <p className="ob-summary">{changesLine(rec)}</p>}
      {primary && first.length > 0 && (
        <div className="ob-changes">
          {first.map((c) => <ChangeRow key={c.key} c={c} />)}
          {rest.length > 0 && <Fold title={`${plural(rest.length, 'more change')}`}>{rest.map((c) => <ChangeRow key={c.key} c={c} />)}</Fold>}
        </div>
      )}
      {primary && <TradeOffs r={r} v={v} />}
      {!primary && rec.reserve && <p className="ob-text">{fundingText(v.current, r.metrics, rec.reserve)}</p>}
      {primary && !rec.reserve && <Limits v={v} />}
      <div className="ob-actions">
        {rec.reserve && (
          <button type="button" className={`btn${primary ? '' : ' ghost'}`} onClick={() => openConfirmReserve(rec.reserve!.amount, rec.changes.length ? 'Sized for after the date changes. Before they happen, it covers less.' : undefined)}>
            Turn on the reserve…
          </button>
        )}
        <button type="button" className="btn ghost ob-details-btn" onClick={() => openRecommendation(r, v, relation)}>Details<IconChevronRight /></button>
      </div>
    </section>
  );
}

/** One bill to change: old day → new day, the first payment on the new day, the other days that work. */
function ChangeRow({ c, onConfirm }: { c: PlannedChange; onConfirm?: () => void }) {
  // Keep "29th–12th" together on narrow screens.
  const others = c.okDays.length > 1 ? describeDays(c.okDays).replace(/^the /, '').replace(/–/g, '\u2060–\u2060') : '';
  return (
    <div className="ob-change">
      <div className="ob-change-top">
        <span className="ob-change-name">{c.name}</span>
        <span className="ob-change-days">{dayName(c.fromDay)} → {dayName(c.toDay)}</span>
      </div>
      <div className="ob-change-bottom">
        <span className="ob-change-sub">First payment {shortIso(c.to)}{others ? <><br />Days that work: {others}</> : null}</span>
        <button type="button" className="btn sm ghost" onClick={() => { onConfirm?.(); openConfirmChange(c); }}>I changed it</button>
      </div>
    </div>
  );
}

/** The costs and cautions worth knowing before acting, a few short lines. */
function TradeOffs({ r, v, all }: { r: RecView; v: OptView; all?: boolean }) {
  const today = useStore((s) => s.today);
  const { rec } = r;
  const lines: Array<{ tone: 'warn' | 'info'; text: ReactNode }> = [];
  for (const c of rec.changes) {
    if (c.kind === 'loan' && c.cost >= 0.5) lines.push({ tone: 'warn', text: <>Estimated switching cost: about {fmtMoney(c.cost)} of extra interest on {c.name}, once</> });
    if (c.kind === 'loan' && c.cost <= -0.5) lines.push({ tone: 'info', text: <>Saves about {fmtMoney(-c.cost)} of interest, once</> });
    if (c.tight > 0) lines.push({ tone: 'warn', text: <>{c.name}'s new day is on or right after a payday{c.tight >= v.months ? '' : ' in some months'}: make sure your paycheck lands first</> });
    if (c.cheaper) {
      const when = c.cheaper.tight >= v.months ? 'on or right after a payday' : c.cheaper.tight ? 'on or right after a payday in some months' : 'closer to payday';
      lines.push({ tone: 'info', text: <>The {dayName(c.cheaper.day)} works too and saves about {fmtMoney(c.cheaper.saves)} of interest, but it's {when}, so less buffer</> });
    }
  }
  const bills = rec.changes.filter((c) => c.kind === 'bill').map((c) => c.name);
  if (bills.length) lines.push({ tone: 'info', text: <>Ask {bills.length > 2 ? 'each company' : joinAnd(bills)} about any fee for switching</> });
  if (rec.changes.length) {
    const who = rec.changes.length > 1 ? 'each company confirms' : rec.changes[0].kind === 'loan' ? 'your lender confirms' : `${rec.changes[0].name} confirms`;
    lines.push({ tone: 'info', text: <>Wait until {who}; until then, keep paying on the current {rec.changes.length > 1 ? 'dates' : 'date'}</> });
  }
  if (rec.reserve) {
    lines.push({ tone: 'info', text: <>Set aside, not spent: {fmtMoney(rec.reserve.amount)} stays yours in Bills. {fundingText(v.current, r.metrics, rec.reserve)}{rec.reserve.from === today.slice(0, 7) ? ' If you already moved that money out, move it back.' : ''}</> });
  }
  const shown = all ? lines : lines.slice(0, 4);
  if (!shown.length) return null;
  return (
    <div className="ob-tradeoffs">
      <span className="ob-eyebrow">Trade-offs</span>
      {shown.map((l, i) => <Line key={i} tone={l.tone}>{l.text}</Line>)}
      {!all && lines.length > shown.length && <span className="ob-small">{plural(lines.length - shown.length, 'more')} in Details</span>}
    </div>
  );
}

function OtherOption({ r, v, relation }: { r: RecView; v: OptView; relation: Relation }) {
  const { rec, metrics } = r;
  const g = gains(v.current, metrics);
  return (
    <button type="button" className="row no-lead ob-other" onClick={() => openRecommendation(r, v, relation)}>
      <span className="main-col">
        <span className="title-wrap">{titleOf(rec)}</span>
        <span className="ob-small">{effortLine(rec)}</span>
      </span>
      <span className="trail"><span className="amt">{g.avg >= 0.005 ? `+${fmtMoney(g.avg)}` : fmtMoney(metrics.unassignedMin)}</span><span className="ob-small">{g.avg >= 0.005 ? 'per paycheck' : 'lowest'}</span></span>
    </button>
  );
}

// ---------- folded sections ----------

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
    <>
      {first ? (
        <p className="ob-text">
          Your {fmtShort(first.from)} paycheck covers {fmtMoney(first.bills)} of bills due through {fmtShort(first.through)} on its own
          {first.top.length ? <>, mostly {joinAnd(first.top.map((t) => t.name))}</> : null}. An even share would be {fmtMoney(first.evenShare)}, so each {fmtMonthLong(first.mk).split(' ')[0]} paycheck sends {fmtMoney(first.extra)} extra to Bills, returned on the 1st.
          {list.length >= months ? ` This happens every month.` : list.length > 1 ? ` It happens in ${list.length} of the next ${months} months.` : ''}
        </p>
      ) : (
        <p className="ob-text">Every month, each paycheck sends an even share to Bills. Nothing extra waits there for the 1st.</p>
      )}
      <div className="list ob-list">
        {periods.map((p) => (
          <div key={p.start} className={`row no-lead ob-period${p.below ? ' is-low' : ''}`}>
            <span className="main-col">
              <span className="title">{fmtShort(p.start)} – {fmtShort(p.end)}</span>
              <span className="ob-small">Bills due {fmtMoney(p.billsDue)} · transfer to Bills {fmtMoney(p.move)}</span>
              {p.move > p.evenShare + 0.004 && <span className="ob-small warn-t">{fmtMoney(round2(p.move - p.evenShare))} more than an even share</span>}
              {p.bills.length > 0 && <span className="ob-small">{billsLine(p)}</span>}
              {p.handBack > 0.004 && <span className="ob-small save-t">{fmtMoney(p.handBack)} returned from Bills on the 1st</span>}
            </span>
            <span className="trail"><span className={`amt${p.unassigned < 0 ? ' danger-t' : ''}`}>{fmtMoney(p.unassigned)}</span><span className="ob-small">Unassigned</span></span>
          </div>
        ))}
      </div>
    </>
  );
}

function HowItWorks() {
  return (
    <div className="ob-how">
      <Fold title="Why due dates matter">
        <p className="ob-text">Both paychecks in a month send the same amount to Bills; months can differ. Normally that's an even share of the month's bills. When a big bill is due before the second paycheck arrives, both paychecks send more, and the extra is returned from Bills on the 1st.</p>
      </Fold>
      <Fold title="Sooner, not more">
        <p className="ob-text">Moving that bill, or keeping a reserve, stops the extra. You get the same money at payday instead of on the 1st. It isn't new income or savings. The only real cost is loan interest while a payment moves, plus any fee a company charges.</p>
      </Fold>
      <Fold title="A reserve isn't an expense">
        <p className="ob-text">A smoothing reserve is your money, set aside in the Bills account. It pays bills that come due before their paycheck and refills by the end of the month. Setting it aside isn't a bill or a shortfall, and turning it off returns it on the next 1st.</p>
      </Fold>
      <Fold title="How the suggestion is picked">
        <p className="ob-text">The best result comes first: the highest Lowest Unassigned, then fewer paychecks under your Safety net, then the rest. Options within {fmtMoney(MIN_GAIN)} a paycheck of the best count as equally good, and of those the one with the fewest steps wins, then the least money set aside, then the lowest switching cost.</p>
        <p className="ob-text">Days with a buffer after payday are preferred; payday days still show as alternatives with what they'd save. Every combination of useful changes is checked when that's practical, and the result says whether it's the best possible. Changes that would add less than {fmtMoney(MIN_GAIN)} a paycheck, all together, are left out.</p>
      </Fold>
      <Fold title="Switching safely">
        <p className="ob-text">The first payment at least a week away moves to the new day within its pay cycle, so nothing is paid twice or skipped. Nothing changes until you confirm the new date the company gave you.</p>
      </Fold>
    </div>
  );
}

function PendingCard({ pending }: { pending: ReturnType<typeof pendingSwitches> }) {
  return (
    <section className="card ob-pending">
      <span className="ob-eyebrow">Switching soon</span>
      {pending.map((p) => (
        <div key={p.key} className="ob-change">
          <div className="ob-change-top">
            <span className="ob-change-name">{p.name}</span>
            <span className="ob-change-days">{dayName(p.fromDay)} → {dayName(p.toDay)}</span>
          </div>
          <div className="ob-change-bottom">
            <span className="ob-change-sub">The {shortIso(p.from)} payment is paid on {shortIso(p.to)}</span>
            <button type="button" className="btn sm ghost" onClick={() => update((d) => { undoChange(d, p.kind, p.id); }, { undo: `${p.name} is back on the ${dayName(p.fromDay)}` })}>Undo</button>
          </div>
        </div>
      ))}
    </section>
  );
}

function DueDatesCard({ items }: { items: OptItem[] }) {
  const can = items.filter((i) => i.movable);
  const fixed = items.filter((i) => !i.movable);
  const reasonText = (i: OptItem) => i.reason === 'fixed' ? "Can't change" : i.reason === 'not-monthly' ? 'Not monthly' : i.reason === 'changing' ? `Switching ${i.changingOn ? shortIso(i.changingOn) : ''}` : i.reason === 'paused' ? 'Paused' : 'No days allowed';
  const byDay = (a: OptItem, b: OptItem) => (a.day || 99) - (b.day || 99) || a.name.localeCompare(b.name);
  return (
    <Disclosure title="Due dates you can change" sub={`${can.length} can move · ${fixed.length} stay put`}>
      <p className="ob-text">Suggestions only move bills whose due date can change, to days the company allows. Any day works unless you set it; the 29th–31st fall on the last day of shorter months. Tap a bill to change that.</p>
      <div className="list ob-list">
        {[...items].sort(byDay).map((i) => (
          <button key={i.key} type="button" className="row no-lead" disabled={i.reason === 'not-monthly'} onClick={() => openDueFlex(i)}>
            <span className="main-col">
              <span className="title">{i.name}</span>
              <span className="ob-small">{i.day ? `${dayName(i.day)} · ` : ''}{fmtMoney(i.amount)}{i.kind === 'loan' ? ' · loan' : ''}</span>
            </span>
            <span className="trail">
              {i.movable
                ? <span className="ob-small">{i.flex?.from != null ? describeDays(allowedDays(i.flex)).replace(/^the /, '') : 'Can move'}</span>
                : <span className={`ob-small${i.reason === 'fixed' ? ' warn-t' : ''}`}>{reasonText(i)}</span>}
            </span>
          </button>
        ))}
      </div>
    </Disclosure>
  );
}

// ---------- one option in full ----------

function openRecommendation(r: RecView, v: OptView, relation?: Relation) {
  openSheet((close) => <RecommendationSheet r={r} v={v} relation={relation} onClose={close} />);
}

/** The checks behind a suggestion, for the "Checks" fold. */
function checkLines(r: RecView, v: OptView, cushion: number): Array<{ ok: boolean; text: string }> {
  const now = v.current, after = r.metrics;
  const out: Array<{ ok: boolean; text: string }> = [];
  const short = shortfall(now, after, r.rec.reserve);
  out.push(short <= now.added + 0.004
    ? { ok: true, text: `No shortfalls: every bill is paid on time without adding money${r.rec.changes.length ? ', even while switching' : ''}.` }
    : { ok: false, text: `${fmtMoney(short)} would have to be added to Bills to pay bills on time.` });
  if (r.rec.reserve) {
    const f = reserveFunding(now, after, r.rec.reserve);
    out.push({ ok: true, text: `Setting the reserve aside is separate from paying bills${f.add > 0.004 ? `: the ${fmtMoney(f.add)} moved in on ${shortIso(f.on)} is money you keep in Bills, not a bill or a cost` : ': it\'s money you keep in Bills, not a bill or a cost'}.` });
  }
  r.checks.forEach((chk, i) => out.push({
    ok: chk.sameCount,
    text: `${r.rec.changes[i].name}: ${chk.sameCount ? 'paid once in every pay cycle, nothing doubled or skipped' : 'some pay cycles would pay it twice or not at all'}${chk.gap != null ? ` (one ${chk.gap}-day gap while switching)` : ''}.`,
  }));
  out.push(after.lowestBills >= cushion - 0.009
    ? { ok: true, text: `The Bills account never dips under your ${fmtMoney(cushion)} cushion.` }
    : { ok: false, text: `The Bills account dips to ${fmtMoney(after.lowestBills)}, under your cushion.` });
  out.push(after.equalMoves
    ? { ok: true, text: 'Both paychecks in a month still send the same amount to Bills.' }
    : { ok: false, text: 'Paychecks in the same month would send different amounts.' });
  out.push({ ok: true, text: 'Savings, budgets and your cushion stay the same.' });
  return out;
}

function RecommendationSheet({ r, v, relation, onClose }: { r: RecView; v: OptView; relation?: Relation; onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const { rec, metrics: after } = r;
  const now = v.current;
  const impact = useMemo(() => unassignedImpact(data, r.after, today, { count: 6 }), [data, r.after, today]);
  const checks = checkLines(r, v, data.settings.cushion);
  const failed = checks.filter((c) => !c.ok);
  const st = v.opt.status;
  const totalNow = totalWith(now, now);
  const totalAfter = totalWith(now, after, rec.reserve);
  const footer = rec.reserve ? (
    <button type="button" className="btn" onClick={() => { onClose(); openConfirmReserve(rec.reserve!.amount, rec.changes.length ? 'Sized for after the date changes. Before they happen, it covers less.' : undefined); }}>Turn on the reserve…</button>
  ) : undefined;
  return (
    <Sheet title={titleOf(rec)} eyebrow={relation ? RELATION_LABEL[relation] : 'Recommended'} onClose={onClose} footer={footer}>
      <div className="ob-sheet">
        <GainHero now={now} after={after} months={v.months} />
        <BeforeAfterBars now={now} after={after} />
        <p className="ob-effort">{effortLine(rec, false)}</p>
        {rec.changes.length > 0 && (
          <div className="ob-changes">
            <span className="ob-eyebrow">What to change</span>
            {rec.changes.map((c) => <ChangeRow key={c.key} c={c} onConfirm={onClose} />)}
          </div>
        )}
        <TradeOffs r={r} v={v} all />
        {failed.length > 0 && <div className="ob-lines">{failed.map((c) => <Line key={c.text} tone="warn">{c.text}</Line>)}</div>}
        <div className="ob-folds">
          <Fold title="Full comparison" sub={`${v.months} months · ${plural(now.periods.length, 'paycheck')}`}>
            <MetricList now={now} after={after} cost={rec.changes.reduce((t, c) => t + c.cost, 0)} reserve={rec.reserve} />
          </Fold>
          <Fold title="Each paycheck" sub="Your next 6">
            <div className="ob-impact"><ImpactPreview impact={impact} title="Unassigned each paycheck" /></div>
          </Fold>
          <Fold title="Checks" sub={failed.length ? `${plural(failed.length, 'needs', 'need')} a look` : `All ${checks.length} passed`}>
            <div className="ob-lines">{checks.map((c) => <Line key={c.text} tone={c.ok ? 'ok' : 'warn'}>{c.text}</Line>)}</div>
          </Fold>
          <Fold title="Where the money comes from">
            <p className="ob-text">Over {v.months} months your Unassigned plus the extra money returned from Bills is {fmtMoney(totalNow)} now and {fmtMoney(totalAfter)} after{Math.abs(totalAfter - totalNow) >= 0.5 ? (totalAfter < totalNow ? `. The ${fmtMoney(round2(totalNow - totalAfter))} difference is loan interest` : `. The ${fmtMoney(round2(totalAfter - totalNow))} difference is interest saved`) : ': the same money'}. The {fmtMoney(round2(now.released - after.released))} that used to wait in Bills until the 1st reaches you at payday instead.</p>
            {rec.reserve && <p className="ob-text">The reserve: {fundingText(now, after, rec.reserve)} It's set aside, not spent.</p>}
          </Fold>
          {rec.changes.length > 0 && (
            <Fold title="Switch details">
              {rec.changes.map((c, i) => (
                <p key={c.key} className="ob-text">
                  <b>{c.name}:</b> payments stay on the {dayName(c.fromDay)} until the {shortIso(c.from)} payment, which is paid on {shortIso(c.to)} ({Math.abs(c.shift)} {Math.abs(c.shift) === 1 ? 'day' : 'days'} {c.shift >= 0 ? 'later' : 'earlier'}); then on the {dayName(c.toDay)} every month.
                  {r.checks[i]?.gap != null ? ` One gap between payments is ${r.checks[i].gap} days.` : ''}
                  {c.okDays.length > 1 ? ` Days that work just as well: ${describeDays(c.okDays)}.` : ''}
                  {c.kind === 'loan' ? ` Estimated switching cost: ${fmtMoney(Math.max(0, c.cost))} of interest.` : ''}
                </p>
              ))}
            </Fold>
          )}
          {!relation && (
            <Fold title="How sure is this?">
              <p className="ob-text">
                {st.optimal ? (st.method === 'exact' ? `Every combination of useful changes was checked (${st.combinations.toLocaleString()}). ` : 'The result reaches the best possible for the days you allow. ') : 'There were too many combinations to check them all, so this is the best found. '}
                {st.leftOut ? `${plural(st.leftOut.changes, 'more change')} would add up to ${fmtMoney(Math.max(st.leftOut.min, st.leftOut.avg))} a paycheck, less than ${fmtMoney(MIN_GAIN)} all together, so ${st.leftOut.changes === 1 ? 'it was' : 'they were'} left out (see More options).` : ''}
              </p>
              {r.rec.reserveAfter > 0 && !rec.reserve && <p className="ob-text">A {fmtMoney(r.rec.reserveAfter)} smoothing reserve would cover the months these changes can't.</p>}
            </Fold>
          )}
        </div>
      </div>
    </Sheet>
  );
}
