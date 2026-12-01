import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  allowedDays, chooseOptions, describeDays, dueDayLabel, measure, MIN_GAIN, optimize, payPeriodBills, pendingSwitches, pinches,
  recommendationData, reserveFunding, switchCheck, undoChange,
  type Metrics, type OptItem, type Optimization, type PeriodBills, type Pinch, type PlannedChange, type Recommendation, type SwitchCheck,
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
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type RecView = { rec: Recommendation; after: AppData; metrics: Metrics; checks: SwitchCheck[] };

/** Everything the page shows, worked out once per change to your data. */
export interface OptView {
  months: number;
  opt: Optimization;
  current: Metrics;
  recs: RecView[];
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

/** What a suggestion does for your paychecks: more Unassigned on average and at most, and the lowest before → after. */
function gains(now: Metrics, after: Metrics) {
  const per = after.periods.map((p, i) => round2(p.unassigned - (now.periods[i]?.unassigned ?? p.unassigned)));
  return {
    avg: round2(after.unassignedAvg - now.unassignedAvg),
    max: per.length ? Math.max(...per) : 0,
    lowest: round2(after.unassignedMin - now.unassignedMin),
    below: now.below - after.below,
  };
}

/** The one-line result: "Keep $217.13 more per paycheck". */
function headline(now: Metrics, after: Metrics): string {
  const g = gains(now, after);
  if (g.avg >= MIN_GAIN - 0.005) return `Keep ${fmtMoney(g.avg)} more per paycheck`;
  if (g.lowest >= MIN_GAIN - 0.005) return `Raise your lowest paycheck by ${fmtMoney(g.lowest)}`;
  if (g.below > 0) return `${plural(g.below, 'fewer paycheck')} under your Safety net`;
  return `Keep ${fmtMoney(g.avg)} more per paycheck`;
}

const KIND_LABEL: Record<Recommendation['kind'], string> = { best: 'Suggested changes', all: 'Every helpful change', one: 'One date change', hybrid: 'Changes plus a reserve', reserve: 'Smoothing reserve' };

/** Plan › Bill Optimization: what to do first, everything else folded away. */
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
        <section className="card"><p className="sub">Checking {months} months of paydays…</p></section>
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
  const viewOf = (rec: Recommendation | null | undefined) => (rec ? v.recs.find((r) => r.rec === rec) ?? null : null);
  const primary = viewOf(pick.primary);
  const alt = pick.reserve ? viewOf(pick.reserve.rec) : null;
  const hybrid = viewOf(pick.hybrid);
  const others = pick.others.map(viewOf).filter((x): x is RecView => !!x);
  return (
    <div className={`opt-body${stale ? ' is-stale' : ''}`}>
      {primary ? <Verdict r={primary} v={v} hybrid={hybrid} /> : <NoChanges v={v} />}
      {alt && pick.reserve && <ReserveAlt r={alt} v={v} better={pick.reserve.better} />}
      {primary && (
        <Disclosure title="Before and after" sub={`${v.months} months, ${plural(v.current.periods.length, 'paycheck')}`}>
          <Comparison r={primary} v={v} />
        </Disclosure>
      )}
      <Disclosure title="How your bills fall" sub={`Next ${plural(v.periods.length, 'paycheck')}`}>
        <NextPaychecks periods={v.periods} pinches={v.pinches} months={v.months} />
      </Disclosure>
      {others.length > 0 && (
        <Disclosure title="Other options" sub={`${others.length} more`}>
          <div className="list">{others.map((r) => <OtherOption key={r.rec.kind} r={r} v={v} />)}</div>
        </Disclosure>
      )}
      <DueDatesCard items={v.opt.items} />
      <Disclosure title="How this works">
        <HowItWorks />
      </Disclosure>
      <p className="sub opt-foot">Nothing changes until you confirm a new due date with the company and save it here.</p>
    </div>
  );
}

function Disclosure({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <details className="card opt-more">
      <summary>
        <span className="main-col"><span className="lbl">{title}</span>{sub && <span className="sub">{sub}</span>}</span>
        <IconChevronRight className="chev" />
      </summary>
      <div className="opt-more-body">{children}</div>
    </details>
  );
}

// ---------- the answer ----------

function NoChanges({ v }: { v: OptView }) {
  const today = useStore((s) => s.today);
  const cur = v.current;
  const when = cur.lowest ? (isoDate(cur.lowest.ms).slice(0, 4) === today.slice(0, 4) ? fmtShort : fmtMedium)(cur.lowest.ms) : '';
  return (
    <section className="card opt-verdict">
      <div className="opt-ok-title"><IconCheckCircle />No changes needed</div>
      <p className="sub body">
        {!v.pinches.length
          ? 'Every paycheck already moves an even share to Bills, so no due-date change can do better.'
          : v.opt.status.belowThreshold
            ? 'The best change you allow would add less than $10 a paycheck, so it isn\'t worth a call.'
            : 'No change to the due dates you allow would help.'}
      </p>
      <Status v={v} />
      <div className="opt-lowest">
        <span className="lbl">Lowest projected Unassigned</span>
        <span className={`money m-md${cur.unassignedMin < 0 ? ' danger-t' : ''}`}>{fmtMoney(cur.unassignedMin)}</span>
        <span className="sub">{when ? `${when} paycheck · ` : ''}next {v.months} months{cur.below ? ` · ${plural(cur.below, 'paycheck')} under your Safety net` : ''}</span>
      </div>
    </section>
  );
}

function Verdict({ r, v, hybrid }: { r: RecView; v: OptView; hybrid: RecView | null }) {
  const now = v.current, after = r.metrics;
  const g = gains(now, after);
  const reserve = r.rec.reserve;
  return (
    <section className="card opt-verdict">
      <span className="lbl">{reserve ? 'Recommended' : `Change ${plural(r.rec.changes.length, 'due date')}`}</span>
      <h2 className="opt-headline">{headline(now, after)}</h2>
      <p className="sub">
        {g.avg >= 0.005 ? `On average over the next ${v.months} months${g.max > g.avg + 0.5 ? `, up to ${fmtMoney(g.max)} on one paycheck` : ''}.` : `Over the next ${v.months} months.`}
      </p>
      <div className="opt-stats">
        <Stats now={now} after={after} />
      </div>
      {reserve ? <ReserveAction r={r} v={v} /> : <ChangeList changes={r.rec.changes} />}
      {hybrid && <HybridAddon h={hybrid} v={v} base={after} />}
      <Status v={v} />
      <Costs r={r} v={v} />
    </section>
  );
}

/** Changes plus a smaller reserve: shown inside the suggestion, as an optional extra step. */
function HybridAddon({ h, v, base }: { h: RecView; v: OptView; base: Metrics }) {
  const amount = h.rec.reserve!.amount;
  const g = gains(base, h.metrics);
  return (
    <div className="opt-todo opt-addon">
      <div className="opt-todo-row">
        <span className="main-col">
          <span className="title">Plus a {fmtMoney(amount)} reserve</span>
          <span className="sub">
            Covers what these changes can't: lowest paycheck {fmtMoney(h.metrics.unassignedMin)}{g.avg >= 0.005 ? `, ${fmtMoney(g.avg)} more per paycheck on average` : ''}{v.current.below && h.metrics.below === 0 ? ', none under your Safety net' : ''}. Optional.
          </span>
        </span>
        <span className="trail"><button type="button" className="link-btn" onClick={() => openConfirmReserve(amount, 'Sized for after the date changes above. Before they happen, it covers less.')}>Turn on…</button></span>
      </div>
    </div>
  );
}

/** Whether this is the best possible for the bills and days you allow, or what limits it. */
function Status({ v }: { v: OptView }) {
  const st = v.opt.status;
  const hasRec = v.opt.recommendations.some((r) => r.kind === 'best');
  const lines: Array<{ ok: boolean; text: string }> = [];
  if (hasRec) {
    if (st.leftOut) lines.push({ ok: st.optimal, text: `Within ${fmtMoney(Math.max(st.leftOut.min, st.leftOut.avg))} a paycheck of the best possible. ${plural(st.leftOut.changes, 'more change')} would add less than ${fmtMoney(MIN_GAIN)} all together (see Other options).` });
    else if (st.optimal) lines.push({ ok: true, text: `Best possible for the days you allow${st.method === 'exact' ? `: every combination checked` : ''}.` });
  } else if (v.pinches.length && st.optimal && !st.belowThreshold) {
    lines.push({ ok: true, text: `Checked${st.method === 'exact' ? ' every combination' : ''}: no due date you allow does better.` });
  }
  if (!st.optimal) lines.push({ ok: false, text: 'Best found. There were too many combinations to check them all.' });
  for (const l of st.limits) {
    const who = joinAnd(l.names);
    const more = l.avg >= l.min ? `add up to ${fmtMoney(l.avg)} per paycheck on average` : `raise your lowest paycheck by up to ${fmtMoney(l.min)}`;
    if (l.kind === 'fixed') lines.push({ ok: false, text: `You've marked ${who} as fixed. If its due date can move, that could ${more}.` });
    else if (l.kind === 'days') lines.push({ ok: false, text: `${who} only allows some days. Any day could ${more}.` });
    else lines.push({ ok: false, text: `${who} ${l.names.length > 1 ? 'have' : 'has'} a payment due within a week. Switching that one too could ${more}.` });
  }
  if (!lines.length) return null;
  return (
    <div className="checks opt-status">
      {lines.map((l, i) => <Check key={i} ok={l.ok}>{l.text}</Check>)}
    </div>
  );
}

/** "Lowest paycheck −$165.69 → $156.02" and, when it changes, "Under Safety net 24 → 0". */
function Stats({ now, after }: { now: Metrics; after: Metrics }) {
  return (
    <>
      <span className="opt-stat"><span className="k">Lowest paycheck</span><span className={now.unassignedMin < 0 ? 'danger-t' : ''}>{fmtMoney(now.unassignedMin)}</span><span aria-hidden="true">→</span><b className="save-t">{fmtMoney(after.unassignedMin)}</b></span>
      {now.below !== after.below && <span className="opt-stat"><span className="k">Under Safety net</span><span>{now.below}</span><span aria-hidden="true">→</span><b className="save-t">{after.below}</b></span>}
    </>
  );
}

const okText = (c: PlannedChange) => (c.okDays.length > 1 ? `Any day ${describeDays(c.okDays).replace(/^the /, '')} works` : `Only the ${dayName(c.toDay)} works`);

function ChangeList({ changes }: { changes: PlannedChange[] }) {
  return (
    <div className="opt-todo">
      {changes.map((c) => (
        <div key={c.key} className="opt-todo-row">
          <span className="main-col">
            <span className="title">{c.name}</span>
            <span className="sub">{okText(c)} · first payment {short(c.to)}</span>
          </span>
          <span className="trail">
            <span className="days">{dayName(c.fromDay)} → {dayName(c.toDay)}</span>
            <button type="button" className="link-btn" onClick={() => openConfirmChange(c)}>I changed it</button>
          </span>
        </div>
      ))}
    </div>
  );
}

function ReserveAction({ r }: { r: RecView; v: OptView }) {
  const reserve = r.rec.reserve!;
  return (
    <div className="opt-todo">
      <div className="opt-todo-row">
        <span className="main-col">
          <span className="title">Keep {fmtMoney(reserve.amount)} in the Bills account</span>
          <span className="sub">A smoothing reserve: no calls needed</span>
        </span>
        <span className="trail"><button type="button" className="btn sm" onClick={() => openConfirmReserve(reserve.amount)}>Turn on…</button></span>
      </div>
    </div>
  );
}

function fundingText(now: Metrics, after: Metrics, reserve: { amount: number; from: string }): string {
  const f = reserveFunding(now, after, reserve);
  const on = short(f.on);
  if (f.fromExtra >= reserve.amount - 0.005) return `It comes from the ${fmtMoney(f.extra)} extra handed back on ${on}${f.left > 0.004 ? `; ${fmtMoney(f.left)} of it is still yours to move out` : ''}.`;
  if (f.fromExtra > 0.004) return `On ${on}, keep ${fmtMoney(f.fromExtra)} of that day's extra and add ${fmtMoney(f.add)}.`;
  return `Add ${fmtMoney(reserve.amount)} to the Bills account on ${on}.`;
}

/** The costs and trade-offs, in a few plain lines. */
function Costs({ r, v }: { r: RecView; v: OptView }) {
  const today = useStore((s) => s.today);
  const now = v.current, after = r.metrics;
  const lines: ReactNode[] = [];
  const reserve = r.rec.reserve;
  if (reserve) {
    lines.push(<>{fmtMoney(reserve.amount)} stays in the Bills account while it's on. {fundingText(now, after, reserve)}{reserve.from === today.slice(0, 7) ? ' If you already moved that out, move it back.' : ''}</>);
    lines.push(<>No interest or fees. Turn it off any time and it comes back on the next 1st.</>);
  } else {
    const loans = r.rec.changes.filter((c) => c.kind === 'loan' && Math.abs(c.cost) >= 0.5);
    for (const c of loans) {
      lines.push(c.cost > 0
        ? <>About {fmtMoney(c.cost)} more interest, once: {c.name}'s {short(c.from)} payment is made on {short(c.to)}.</>
        : <>Saves about {fmtMoney(-c.cost)} of interest, once: {c.name}'s {short(c.from)} payment is made on {short(c.to)}.</>);
    }
    const bills = r.rec.changes.filter((c) => c.kind === 'bill').map((c) => c.name);
    if (bills.length) lines.push(<>Ask {bills.length > 2 ? 'each company' : joinAnd(bills)} about any fee or partial charge for switching.</>);
    const onPayday = r.rec.changes.filter((c) => c.tight > 0);
    if (onPayday.length) {
      const every = onPayday.every((c) => c.tight >= v.months);
      lines.push(<>{joinAnd(onPayday.map((c) => `${c.name}'s new day`))} {onPayday.length > 1 ? 'are' : 'is'} on or right after a payday{every ? '' : ' in some months'}: make sure your paycheck lands first, or pick another day that works.</>);
    }
    lines.push(<>Wait until {r.rec.changes.length > 1 ? 'each company confirms' : r.rec.changes[0].kind === 'loan' ? 'your lender confirms' : `${r.rec.changes[0].name} confirms`}; until then, keep paying on the current {r.rec.changes.length > 1 ? 'dates' : 'date'}.</>);
  }
  if (now.released - after.released > 0.5) {
    lines.push(<>Not new money: the extra handed back on the 1st (about {fmtMoney(round2((now.released - after.released) / v.months))} a month) reaches you at payday instead.</>);
  }
  return (
    <div className="opt-costs">
      <span className="lbl">Costs and trade-offs</span>
      <ul>{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
    </div>
  );
}

function ReserveAlt({ r, v, better }: { r: RecView; v: OptView; better: boolean }) {
  const now = v.current, after = r.metrics;
  const reserve = r.rec.reserve!;
  const g = gains(now, after);
  return (
    <section className="card opt-alt">
      <div className="card-head">
        <span className="lbl">Or, without any calls</span>
        <Chip tone="good">{better ? 'Better result' : 'Same result'}</Chip>
      </div>
      <span className="strong big-t">Keep {fmtMoney(reserve.amount)} in the Bills account</span>
      <p className="sub body">{fmtMoney(g.avg)} more per paycheck on average; lowest paycheck {fmtMoney(after.unassignedMin)}.</p>
      <ul className="opt-costs-list">
        <li>It pays bills due before their paycheck, then refills by month end.</li>
        <li>{fmtMoney(reserve.amount)} stays in Bills while it's on. {fundingText(now, after, reserve)}</li>
        <li>No calls, interest or fees. Turn it off any time.</li>
      </ul>
      <div className="btn-row">
        <button type="button" className="btn sm" onClick={() => openConfirmReserve(reserve.amount)}>Turn on the reserve…</button>
        <button type="button" className="btn sm ghost" onClick={() => openRecommendation(r, v)}>Compare</button>
      </div>
    </section>
  );
}

function OtherOption({ r, v }: { r: RecView; v: OptView }) {
  const { rec, metrics } = r;
  const what = rec.reserve
    ? `Keep ${fmtMoney(rec.reserve.amount)} in Bills`
    : rec.changes.map((c) => `${c.name} ${dayName(c.fromDay)} → ${dayName(c.toDay)}`).join(' · ');
  return (
    <button type="button" className="row no-lead" onClick={() => openRecommendation(r, v)}>
      <span className="main-col"><span className="title">{KIND_LABEL[rec.kind]}{rec.reserve ? '' : ` · ${plural(rec.changes.length, 'change')}`}</span><span className="sub">{what}</span></span>
      <span className="trail"><span className="amt">{fmtMoney(metrics.unassignedMin)}</span><span className="sub">lowest paycheck</span></span>
    </button>
  );
}

// ---------- folded sections ----------

function Comparison({ r, v }: { r: RecView; v: OptView }) {
  const data = useActive();
  const { rec, metrics: after } = r;
  const now = v.current;
  const cost = round2(rec.changes.reduce((t, c) => t + c.cost, 0));
  const totalNow = round2(now.unassignedTotal + now.released - now.added);
  const totalAfter = round2(after.unassignedTotal + after.released - after.added);
  const cushion = data.settings.cushion;
  return (
    <div className="stack">
      <BeforeAfter now={now} after={after} extraRows={[['One-time cost', '—', rec.reserve ? '$0.00' : Math.abs(cost) >= 0.005 ? fmtMoney(cost) : '$0.00']]} />
      <div className="checks">
        <Check ok={after.added <= now.added + 0.004}>{after.added <= now.added + 0.004 ? 'No money to add to Bills, now or during the switch.' : `${fmtMoney(after.added)} would have to be added to Bills.`}</Check>
        {r.checks.map((chk, i) => (
          <Check key={i} ok={chk.sameCount}>{rec.changes[i].name}: {chk.sameCount ? 'paid once in every pay cycle, nothing doubled or skipped' : 'some pay cycles would pay it twice or not at all'}{chk.gap != null ? ` (one ${chk.gap}-day gap while switching)` : ''}.</Check>
        ))}
        <Check ok={after.lowestBills >= cushion - 0.009}>{after.lowestBills >= cushion - 0.009 ? `Bills never dips under your ${fmtMoney(cushion)} cushion.` : `Bills dips to ${fmtMoney(after.lowestBills)}, under your cushion.`}</Check>
        <Check ok={after.equalMoves}>{after.equalMoves ? 'Both paychecks in a month still move the same amount to Bills; only that amount changes, and months can still differ.' : 'Paychecks in the same month would move different amounts.'}</Check>
        <Check ok>Savings moves, budgets and your cushion stay the same.</Check>
      </div>
      <Note tone="info">
        Nothing is created: over {now.months} months, Unassigned plus what comes back on the 1st is {fmtMoney(totalNow)} now and {fmtMoney(totalAfter)} after.
        {Math.abs(totalAfter - totalNow) >= 0.5 ? (totalAfter < totalNow ? <> The {fmtMoney(round2(totalNow - totalAfter))} difference is the extra loan interest.</> : <> The {fmtMoney(round2(totalAfter - totalNow))} difference is loan interest saved.</>) : null}
        {rec.reserveAfter > 0 ? <> A {fmtMoney(rec.reserveAfter)} smoothing reserve would cover the months these changes don't.</> : null}
      </Note>
      <ImpactFor r={r} />
    </div>
  );
}

function ImpactFor({ r }: { r: RecView }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const impact = useMemo(() => unassignedImpact(data, r.after, today, { count: 6 }), [data, r.after, today]);
  return <ImpactPreview impact={impact} title="Unassigned each paycheck" />;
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
    <>
      {first ? (
        <p className="sub body">
          Your {fmtShort(first.from)} paycheck has to cover {fmtMoney(first.bills)} of bills due through {fmtShort(first.through)} on its own{first.paychecks > 1 ? ' (with the paychecks before it)' : ''}
          {first.top.length ? <>, mostly {joinAnd(first.top.map((t) => `${t.name} (${fmtMoney(t.amount)})`))}</> : null}. An even share is {fmtMoney(first.evenShare)} a paycheck, so each {fmtMonthLong(first.mk).split(' ')[0]} paycheck moves {fmtMoney(first.extra)} extra, and it comes back on the 1st.
          {list.length >= months ? ` It happens every month for the next ${months} months.` : list.length > 1 ? ` It happens in ${list.length} of the next ${months} months.` : ''}
        </p>
      ) : (
        <p className="sub body">Every month, each paycheck moves an even share to Bills. No money waits there for the 1st.</p>
      )}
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
    </>
  );
}

function HowItWorks() {
  return (
    <div className="stack opt-how">
      <p className="sub body">Both paychecks in a month move the same amount to Bills, and months can differ. That amount is an even share of the month's bills, unless a bill is due before the paycheck that would cover it: then both paychecks move more, and the extra comes back on the 1st.</p>
      <p className="sub body">Moving that bill only changes when your money reaches you: at payday instead of on the 1st. It doesn't create money. The real costs are loan interest while a payment switches, and any fee a company charges.</p>
      <p className="sub body">Suggestions raise your lowest paycheck first, then cut the paychecks under your Safety net, then lift the rest. When it's practical, every combination of useful changes is checked, and the result says whether it's the best possible. Changes that would add less than {fmtMoney(MIN_GAIN)} a paycheck all together are left out. Each switch moves one payment within its pay cycle, so nothing is paid twice or skipped.</p>
      <p className="sub body">A smoothing reserve gets the same result without calls: a set amount stays in Bills, pays bills due early and refills by month end.</p>
    </div>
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
    <Disclosure title="Due dates you can change" sub={`${can.length} can move · ${fixed.length} stay put`}>
      <p className="sub">Suggestions only move bills whose due date can change, to days the company allows: any day unless you set it (the 29th–31st fall on the last day of shorter months). Tap a bill to change that.</p>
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
    </Disclosure>
  );
}

// ---------- one option in full (other options and the reserve's "Compare") ----------

function openRecommendation(r: RecView, v: OptView) {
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

function RecommendationSheet({ r, v, onClose }: { r: RecView; v: OptView; onClose: () => void }) {
  const { rec, metrics: after } = r;
  const now = v.current;
  const reserve = rec.reserve;
  const title = reserve ? 'Keep a smoothing reserve' : `Move ${plural(rec.changes.length, 'due date')}`;
  return (
    <Sheet title={title} eyebrow="Bill Optimization" onClose={onClose}>
      <div className="stack">
        <h3 className="opt-headline sm">{headline(now, after)}</h3>
        <div className="opt-stats"><Stats now={now} after={after} /></div>
        {reserve ? (
          <>
            <p className="sub body">Keep {fmtMoney(reserve.amount)} in the Bills account from {fmtMonthLong(reserve.from)} on. Bills due before the paycheck that covers them are paid from it, and it fills back up by the end of the month.</p>
            <button type="button" className="btn" onClick={() => { onClose(); openConfirmReserve(reserve.amount); }}>Turn on the reserve…</button>
          </>
        ) : (
          <div className="opt-todo">
            {rec.changes.map((c) => (
              <div key={c.key} className="opt-todo-row">
                <span className="main-col">
                  <span className="title">{c.name}</span>
                  <span className="sub">{okText(c)} · first payment {short(c.to)}</span>
                </span>
                <span className="trail">
                  <span className="days">{dayName(c.fromDay)} → {dayName(c.toDay)}</span>
                  <button type="button" className="link-btn" onClick={() => { onClose(); openConfirmChange(c); }}>I changed it</button>
                </span>
              </div>
            ))}
          </div>
        )}
        <Costs r={r} v={v} />
        <span className="lbl">Before and after · {now.months} months</span>
        <Comparison r={r} v={v} />
      </div>
    </Sheet>
  );
}
