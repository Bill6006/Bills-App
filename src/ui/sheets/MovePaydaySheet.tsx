import { useMemo, useState } from 'react';
import { addMonthsKey, fmtDow, fmtShort, isoDate, isValidIso, parseISOToMs, type IsoDate } from '../../engine/dates';
import { fmtMoney, round2 } from '../../engine/money';
import { getPaydaysForMonth, movePayday, paydayAmountInfo, paydayMoveTo, setPaydayAmount } from '../../engine/schedule';
import type { Settings } from '../../engine/types';
import { unassignedImpact } from '../../state/impact';
import { openSheet } from '../../state/sheets';
import { update, useActive, useStore } from '../../state/store';
import { ImpactPreview } from '../components/ImpactPreview';
import { Sheet } from '../components/Sheet';
import { Note } from '../components/bits';
import { DateInput, Field, MoneyInput } from '../components/controls';

/** Move the payday shown on `ms` (its usual day is looked up) to `toIso`, with Undo. */
export function movePaydayTo(ms: number, toIso: IsoDate) {
  const s = useStore.getState();
  const data = s.whatIf ?? s.data;
  const iso = isoDate(ms);
  const usual = paydayMoveTo(iso, data.settings)?.from ?? iso;
  const back = toIso === usual;
  update((d) => { movePayday(d.settings, usual, toIso); }, {
    undo: back ? `Payday back on its usual day, ${fmtDow(parseISOToMs(usual))}` : `This payday now counts on ${fmtDow(parseISOToMs(toIso))}`,
  });
}

export function openMovePayday(ms: number) {
  openSheet((close) => <MovePaydaySheet ms={ms} onClose={close} />);
}

/** Why a date can't take this payday, or '' when it can: it must stay between the paydays around it. */
function problem(data: ReturnType<typeof useActive>, ms: number, usual: string, to: string): string {
  if (!isValidIso(to)) return 'Pick a date.';
  const toMs = parseISOToMs(to);
  if (Math.abs(toMs - parseISOToMs(usual)) > 10 * 86400000) return 'Pick a day within 10 days of the usual payday.';
  const mk = usual.slice(0, 7);
  const others: number[] = [];
  for (let i = -1; i <= 1; i++) others.push(...getPaydaysForMonth(addMonthsKey(mk, i), data.settings).filter((p) => p !== ms));
  const prev = others.filter((p) => p < ms).pop();
  const next = others.find((p) => p > ms);
  if (prev != null && toMs <= prev) return `That's on or before your ${fmtShort(prev)} payday.`;
  if (next != null && toMs >= next) return `That's on or after your ${fmtShort(next)} payday.`;
  return '';
}

/**
 * The controls for one paycheck: the day the money came and how much, or back to the usual day and amount.
 * Only this paycheck changes; the usual schedule and amount stay.
 */
export function MovePaydayForm({ ms, onDone }: { ms: number; onDone?: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const iso = isoDate(ms);
  const move = paydayMoveTo(iso, data.settings);
  const usual = move?.from ?? iso;
  const pay = paydayAmountInfo(iso, data.settings);
  // Both start as this paycheck is now, so changing one never changes the other by accident.
  const [to, setTo] = useState<IsoDate>(iso);
  const [amount, setAmount] = useState<number>(pay ? pay.amount : NaN);
  const dateChanged = to !== iso;
  const amountChanged = !!pay && Number.isFinite(amount) && Math.abs(round2(amount) - pay.amount) >= 0.005;
  const dateErr = dateChanged && to !== usual ? problem(data, ms, usual, to) : '';
  const amountErr = pay && !(Number.isFinite(amount) && amount > 0) ? 'Enter the amount that came.' : '';
  const canSave = (dateChanged || amountChanged) && !dateErr && !amountErr;

  const apply = (s: Pick<Settings, 'pay' | 'pay2'>) => {
    if (dateChanged) movePayday(s, usual, to);
    if (amountChanged && pay) setPaydayAmount(s, pay.which, pay.usualDate, round2(amount));
  };
  // Live: what this does to Unassigned in the coming pay periods.
  const impact = useMemo(() => {
    if (!canSave) return null;
    const after = structuredClone(data);
    apply(after.settings);
    return unassignedImpact(data, after, today);
  }, [data, today, to, amount, canSave]); // eslint-disable-line react-hooks/exhaustive-deps

  const toShort = fmtShort(parseISOToMs(to));
  const amountBack = amountChanged && !!pay && Math.abs(round2(amount) - pay.usual) < 0.005;
  const label = dateChanged && amountChanged
    ? `Count ${fmtMoney(amount)} on ${toShort}`
    : dateChanged
      ? (to === usual ? `Back to ${toShort}` : `Count it on ${toShort}`)
      : amountChanged
        ? (amountBack ? `Back to ${fmtMoney(amount)}` : `Count ${fmtMoney(amount)} this time`)
        : 'Save';
  const save = () => {
    const parts = [dateChanged ? `on ${fmtDow(parseISOToMs(to))}` : '', amountChanged ? `as ${fmtMoney(amount)}` : ''].filter(Boolean).join(' ');
    update((d) => { apply(d.settings); }, { undo: `This paycheck now counts ${parts}` });
    onDone?.();
  };
  const changed = !!move || !!pay?.oneTime;
  const backToUsual = () => {
    update((d) => {
      movePayday(d.settings, usual, usual);
      if (pay) setPaydayAmount(d.settings, pay.which, pay.usualDate, null);
    }, { undo: 'This paycheck is back to its usual day and amount' });
    onDone?.();
  };

  return (
    <div className="stack">
      {changed ? (
        <Note tone="info">
          {move && <>This paycheck came on {fmtDow(ms)} instead of its usual {fmtDow(parseISOToMs(usual))}. </>}
          {pay?.oneTime && <>It was {fmtMoney(pay.amount)} instead of the usual {fmtMoney(pay.usual)}. </>}
          Its pay period, budgets and moves follow.
        </Note>
      ) : (
        <p className="sub body">Got paid early, late or a different amount this time? Pick the day the money came and how much. Its pay period, per-paycheck budgets and the Bills and Savings moves follow. Only this paycheck changes; your usual schedule and amount stay.</p>
      )}
      <Field label="The money came on">{(id) => <DateInput id={id} value={to} onChange={setTo} />}</Field>
      {dateErr && <p className="sub danger-t">{dateErr}</p>}
      {pay && (
        <Field label="Amount" hint={`Usually ${fmtMoney(pay.usual)}`}>
          {(id) => <MoneyInput id={id} value={Number.isFinite(amount) ? amount : null} onChange={setAmount} />}
        </Field>
      )}
      {amountErr && <p className="sub danger-t">{amountErr}</p>}
      <ImpactPreview impact={impact} />
      <div className="btn-row wrap">
        <button type="button" className="btn sm" disabled={!canSave} onClick={save}>{label}</button>
        {changed && <button type="button" className="btn sm ghost" onClick={backToUsual}>Back to usual</button>}
      </div>
    </div>
  );
}

function MovePaydaySheet({ ms, onClose }: { ms: number; onClose: () => void }) {
  return (
    <Sheet title="Different day or amount?" eyebrow={`Payday · ${fmtDow(ms)}`} onClose={onClose}>
      <MovePaydayForm ms={ms} onDone={onClose} />
    </Sheet>
  );
}
