import { useMemo, useState } from 'react';
import {
  allowedDays, applyChange, confirmedChange, describeDays, dueDayLabel as dayName, measure, reserveFunding, optItems, planChange, reserveStartMonth, shortfall, switchCheck, withPlan,
  type DueDateChange, type OptItem,
} from '../../../engine/billOpt';
import { daysInMonth, fmtMonthLong, isValidIso, parseISOToMs, type IsoDate } from '../../../engine/dates';
import { nextDueFor, nextUnpaidDue } from '../../../engine/loans';
import { fmtMoney, round2 } from '../../../engine/money';
import { unassignedImpact } from '../../../state/impact';
import { openSheet } from '../../../state/sheets';
import { update, useActive, useStore } from '../../../state/store';
import { ImpactPreview } from '../../components/ImpactPreview';
import { Sheet } from '../../components/Sheet';
import { DateInput, Field, MoneyInput, Select, Switch } from '../../components/controls';
import { BeforeAfterBars, Fold, fundingText, Line, plural, shortIso } from './BillOptParts';

const DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: i + 1 === 31 ? '31st (last day)' : dayName(i + 1) }));
const dom = (iso: IsoDate) => Number(iso.slice(8, 10));
const dim = (iso: IsoDate) => daysInMonth(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)));
/** Whether a date is the `day` of its month (short months use their last day). */
const onDay = (iso: IsoDate, day: number) => dom(iso) === Math.min(day, dim(iso));

// ---------- confirm a new due date ----------

export function openConfirmChange(change: DueDateChange) {
  openSheet((close) => <ConfirmChangeSheet change={change} onClose={close} />);
}

/**
 * Saving a due-date change: only once the company has confirmed it, with the actual dates. Picking another day re-plans
 * the switch; the dates can be typed in as the company gives them. Shows what it does before anything is saved.
 */
function ConfirmChangeSheet({ change, onClose }: { change: DueDateChange; onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const months = data.prefs.billOptMonths ?? 12;
  const item = optItems(data, today).find((i) => i.key === change.key);
  const [day, setDay] = useState<number>(change.toDay);
  const [from, setFrom] = useState<IsoDate>(change.from);
  const [to, setTo] = useState<IsoDate>(change.to);
  const [typed, setTyped] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const pickDay = (d: number) => {
    setDay(d);
    if (!typed && item) { const p = planChange(data, item, d, today); setFrom(p.from); setTo(p.to); }
  };

  // The payment that moves has to be one still due on the old day; the new first date has to be on the new day.
  let problem = '';
  if (!item || item.reason === 'not-monthly') problem = 'This bill no longer repeats monthly.';
  else if (item.reason === 'changing') problem = 'A switch for this bill is already under way.';
  else if (item.reason === 'paused') problem = 'This bill is paused.';
  else if (!isValidIso(from) || !isValidIso(to)) problem = 'Pick both dates.';
  else if (from < today) problem = `Pick a payment that's still due (on or after ${shortIso(today)}).`;
  else if (item.kind === 'bill' && !onDay(from, item.day)) problem = `${shortIso(from)} isn't one of its due dates (the ${dayName(item.day)}).`;
  else if (item.kind === 'loan' && (() => {
    const d = data.debts.find((x) => x.id === item.id)!;
    let due = nextUnpaidDue(d, today);
    for (let g = 0; g < 24 && due < from; g++) due = nextDueFor(d, due, today);
    return due !== from;
  })()) problem = `${shortIso(from)} isn't one of its upcoming due dates.`;
  else if (!onDay(to, day)) problem = `${shortIso(to)} isn't on the ${dayName(day)}.`;
  else if (to < today) problem = 'The first payment on the new day has to be ahead.';
  else if (Math.abs(parseISOToMs(to) - parseISOToMs(from)) > 45 * 86400000) problem = 'That moves one payment more than 45 days. Check the dates with the company.';
  else if (day === item.day) problem = `It's already due on the ${dayName(day)}.`;

  const live = useMemo(() => {
    if (problem) return null;
    const c = confirmedChange(change, from, to, day);
    const after = withPlan(data, [c]);
    return {
      c, impact: unassignedImpact(data, after, today, { count: 6 }), check: switchCheck(data, after, c, today, months),
      now: measure(data, today, months), m: measure(after, today, months),
    };
  }, [data, today, months, change, from, to, day, problem]);

  const allowed = item ? allowedDays(item.flex) : [];
  const lender = change.kind === 'loan';
  const confirmLabel = lender ? 'My lender confirmed these dates' : `${change.name} confirmed these dates`;
  const checks = live ? [
    { ok: live.check.sameCount, text: live.check.sameCount ? 'Paid once in every pay cycle: nothing doubled or skipped.' : `Pay cycles that change: ${live.check.off.map((o) => `${shortIso(o.cycle)} (${o.before} → ${o.after})`).join(', ')}. Check the dates.` },
    { ok: live.m.added <= live.now.added + 0.004, text: live.m.added <= live.now.added + 0.004 ? 'No shortfalls: every bill is paid on time without adding money to Bills.' : `${fmtMoney(round2(live.m.added - live.now.added))} more would have to be added to Bills.` },
    { ok: live.m.unassignedMin >= live.now.unassignedMin - 0.004, text: `Lowest Unassigned: ${fmtMoney(live.now.unassignedMin)} → ${fmtMoney(live.m.unassignedMin)}.` },
    { ok: live.m.equalMoves, text: live.m.equalMoves ? 'Both paychecks in a month still send the same amount to Bills.' : 'Paychecks in the same month would send different amounts.' },
  ] : [];
  const failed = checks.filter((c) => !c.ok);
  const save = () => {
    if (!live) return;
    update((d) => { applyChange(d, live.c); }, { undo: `${change.name}: due on the ${dayName(day)} from ${shortIso(to)}` });
    onClose();
  };
  return (
    <Sheet title="Confirm the new due date" eyebrow={change.name} onClose={onClose}
      footer={<button type="button" className="btn" disabled={!live || !confirmed} onClick={save}>Save the new due date</button>}>
      <div className="ob-sheet">
        <p className="ob-text">Save this only after {lender ? 'your lender' : change.name} confirms it. Enter the dates {lender ? 'they' : 'the company'} gave you. Nothing changes until you save.</p>
        <Field label="New due day" hint={item && !allowed.includes(day) ? `Outside the days you allow (${describeDays(allowed)}).` : undefined}>
          {(id) => <Select id={id} value={day} options={DAY_OPTIONS} onChange={pickDay} />}
        </Field>
        <div className="fields two">
          <Field label={`Payment due ${item ? `the ${dayName(item.day)}` : 'on the old day'}`}>{(id) => <DateInput id={id} value={from} onChange={(v) => { setTyped(true); setFrom(v); }} />}</Field>
          <Field label="Is paid on">{(id) => <DateInput id={id} value={to} onChange={(v) => { setTyped(true); setTo(v); }} />}</Field>
        </div>
        {problem ? <Line tone="warn">{problem}</Line> : live && (
          <>
            <p className="ob-lead">The {shortIso(from)} payment is paid on {shortIso(to)}, then on the {dayName(day)} every month.</p>
            <BeforeAfterBars now={live.now} after={live.m} />
            {failed.map((c) => <Line key={c.text} tone="warn">{c.text}</Line>)}
            <div className="ob-folds">
              <Fold title="Checks" sub={failed.length ? `${plural(failed.length, 'needs', 'need')} a look` : `All ${checks.length} passed`}>
                <div className="ob-lines">{checks.map((c) => <Line key={c.text} tone={c.ok ? 'ok' : 'warn'}>{c.text}</Line>)}</div>
              </Fold>
              <Fold title="Each paycheck" sub="Your next 6">
                <div className="ob-impact"><ImpactPreview impact={live.impact} title="Unassigned each paycheck" /></div>
              </Fold>
              <Fold title="Switch details">
                <p className="ob-text">
                  Payments stay on the {item ? dayName(item.day) : 'old day'} until {shortIso(from)}. That payment is paid on {shortIso(to)}, {Math.abs(live.c.shift)} {Math.abs(live.c.shift) === 1 ? 'day' : 'days'} {live.c.shift >= 0 ? 'later' : 'earlier'}.
                  {live.check.gap != null && live.check.lastOld ? ` The gap from the ${shortIso(live.check.lastOld)} payment is ${live.check.gap} days.` : ''}
                  {' '}Over {months} months, Lowest Unassigned goes from {fmtMoney(live.now.unassignedMin)} to {fmtMoney(live.m.unassignedMin)} and the average from {fmtMoney(live.now.unassignedAvg)} to {fmtMoney(live.m.unassignedAvg)} per paycheck.
                </p>
              </Fold>
            </div>
          </>
        )}
        <div className="field-row confirm-row">
          <span className="strong">{confirmLabel}</span>
          <Switch checked={confirmed} onChange={setConfirmed} label={confirmLabel} />
        </div>
      </div>
    </Sheet>
  );
}

// ---------- smoothing reserve ----------

export function openConfirmReserve(amount: number, note?: string) {
  openSheet((close) => <ConfirmReserveSheet amount={amount} note={note} onClose={close} />);
}

function ConfirmReserveSheet({ amount, note, onClose }: { amount: number; note?: string; onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const months = data.prefs.billOptMonths ?? 12;
  const [value, setValue] = useState<number>(amount);
  const current = data.settings.reserve;
  const from = current?.from ?? reserveStartMonth(data, today);
  const ok = Number.isFinite(value) && value > 0;
  const live = useMemo(() => {
    if (!ok) return null;
    const reserve = { amount: round2(value), from };
    const after = withPlan(data, [], reserve);
    const now = measure(data, today, months), m = measure(after, today, months);
    return { reserve, impact: unassignedImpact(data, after, today, { count: 6 }), now, m };
  }, [data, today, months, value, from, ok]);
  const checks = live ? [
    { ok: shortfall(live.now, live.m, live.reserve) <= live.now.added + 0.004, text: 'No shortfalls: every bill is paid on time.' },
    { ok: live.m.unassignedMin >= live.now.unassignedMin - 0.004, text: `Lowest Unassigned: ${fmtMoney(live.now.unassignedMin)} → ${fmtMoney(live.m.unassignedMin)}.` },
    { ok: live.m.released <= live.now.released + 0.004, text: `Extra money returned from Bills over ${months} months: ${fmtMoney(live.now.released)} → ${fmtMoney(live.m.released)}. It reaches you at payday instead.` },
    { ok: live.m.equalMoves, text: live.m.equalMoves ? 'Both paychecks in a month still send the same amount to Bills.' : 'Paychecks in the same month would send different amounts.' },
  ] : [];
  const failed = checks.filter((c) => !c.ok);
  const save = () => {
    update((d) => { d.settings.reserve = { amount: round2(value), from }; }, { undo: `Smoothing reserve: ${fmtMoney(value)}` });
    onClose();
  };
  return (
    <Sheet title="Keep a smoothing reserve" eyebrow="Bills account" onClose={onClose}
      footer={<button type="button" className="btn" disabled={!live} onClick={save}>Keep {ok ? fmtMoney(value) : 'it'} in Bills</button>}>
      <div className="ob-sheet">
        <p className="ob-text">Money you set aside in the Bills account from {fmtMonthLong(from)}. It pays bills that come due before their paycheck and refills by the end of the month, so each paycheck sends an even share.</p>
        <Line tone="info">Set aside, not spent: it stays yours. It isn't a bill, and turning it off returns it on the next 1st.</Line>
        {note && <Line tone="info">{note}</Line>}
        <Field label="Amount" hint="The suggested amount is the smallest that covers every month.">
          {(id) => <MoneyInput id={id} value={Number.isFinite(value) ? value : null} onChange={setValue} />}
        </Field>
        {live && (
          <>
            <div className="ob-callout">
              <span className="ob-eyebrow">Where it comes from</span>
              <p className="ob-text">{fundingText(live.now, live.m, live.reserve)}{from === today.slice(0, 7) && reserveFunding(live.now, live.m, live.reserve).fromExtra > 0.004 ? ' If you already moved that money out, move it back.' : ''}</p>
            </div>
            <BeforeAfterBars now={live.now} after={live.m} />
            {failed.map((c) => <Line key={c.text} tone="warn">{c.text}</Line>)}
            <div className="ob-folds">
              <Fold title="Checks" sub={failed.length ? `${plural(failed.length, 'needs', 'need')} a look` : `All ${checks.length} passed`}>
                <div className="ob-lines">{checks.map((c) => <Line key={c.text} tone={c.ok ? 'ok' : 'warn'}>{c.text}</Line>)}</div>
              </Fold>
              <Fold title="Each paycheck" sub="Your next 6">
                <div className="ob-impact"><ImpactPreview impact={live.impact} title="Unassigned each paycheck" /></div>
              </Fold>
            </div>
          </>
        )}
        {current && (
          <button type="button" className="btn ghost danger-t" onClick={() => { update((d) => { delete d.settings.reserve; }, { undo: 'Smoothing reserve off' }); onClose(); }}>Turn the reserve off</button>
        )}
      </div>
    </Sheet>
  );
}

// ---------- which due dates can move ----------

export function openDueFlex(item: OptItem) {
  openSheet((close) => <DueFlexSheet item={item} onClose={close} />);
}

function DueFlexSheet({ item, onClose }: { item: OptItem; onClose: () => void }) {
  const [movable, setMovable] = useState(!item.flex?.fixed);
  const [limited, setLimited] = useState(item.flex?.from != null);
  const [from, setFrom] = useState<number>(item.flex?.from ?? 1);
  const [to, setTo] = useState<number>(item.flex?.to ?? 31);
  const save = () => {
    update((d) => {
      const target = item.kind === 'bill' ? d.bills.find((b) => b.id === item.id) : d.debts.find((x) => x.id === item.id);
      if (!target) return;
      const flex = { ...(movable ? {} : { fixed: true }), ...(limited ? { from, to } : {}) };
      if (Object.keys(flex).length) target.dueFlex = flex;
      else delete target.dueFlex;
    }, { undo: `${item.name}: due-date limits saved` });
    onClose();
  };
  return (
    <Sheet title={item.name} eyebrow="Due date" onClose={onClose} footer={<button type="button" className="btn" onClick={save}>Save</button>}>
      <div className="ob-sheet">
      <p className="ob-text">Due on the {dayName(item.day)} · {fmtMoney(item.amount)}. Suggestions only move bills whose due date can change, and only to days the company allows.</p>
      <div className="field-row"><span className="strong">Its due date can change</span><Switch checked={movable} onChange={setMovable} label="Its due date can change" /></div>
      {movable && (
        <>
          <div className="field-row"><span className="strong">Only some days</span><Switch checked={limited} onChange={setLimited} label="Only some days" /></div>
          {limited ? (
            <>
              <div className="fields two">
                <Field label="From">{(id) => <Select id={id} value={from} options={DAY_OPTIONS} onChange={setFrom} />}</Field>
                <Field label="To">{(id) => <Select id={id} value={to} options={DAY_OPTIONS} onChange={setTo} />}</Field>
              </div>
              <p className="ob-small">Allowed: {describeDays(allowedDays({ from, to }))}{from > to ? ' (through the end of the month and into the next)' : ''}.</p>
            </>
          ) : <p className="ob-small">Any day from the 1st to the 31st. The 29th–31st fall on the last day of shorter months. Turn on "Only some days" if the company limits them (many allow the 1st–28th).</p>}
        </>
      )}
      </div>
    </Sheet>
  );
}
