import { useMemo, useState } from 'react';
import { addMonthsKey, fmtDow, fmtMedium, fmtShort, isValidIso, parseISOToMs, toDateObj, type IsoDate } from '../../../engine/dates';
import { fmtMoney, round2 } from '../../../engine/money';
import { newId } from '../../../engine/loans';
import { describeRule, occurrencesForMonth } from '../../../engine/schedule';
import { isNamed, payAccountOf, payAccountShort, type BillPause, type PayMethod, type RecurringItem, type Rule, type RuleType, type Settings } from '../../../engine/types';
import { openSheet } from '../../../state/sheets';
import { useActive, useStore } from '../../../state/store';
import { Sheet } from '../../components/Sheet';
import { Note, PAY_METHODS } from '../../components/bits';
import { DateInput, Field, MoneyInput, NumberInput, Switch, TextInput } from '../../components/controls';
import { IconArrowDown, IconArrowUp, IconClose, IconTrash } from '../../icons';
import { upcomingOverrides } from '../../../engine/variableBills';
import { currentPause, withPause } from '../../../engine/pause';
import { unassignedImpact, withItem } from '../../../state/impact';
import { ImpactPreview } from '../../components/ImpactPreview';
import { EarlierAmounts, SettledNote, WhenChoice } from '../../components/AmountChange';
import { datedItem, itemStart, pastOf, settledLater, type When } from '../../../state/amountChange';
import { startAmount } from '../../../engine/amounts';
import { correctPastMoves, keepPastMoves } from '../../../engine/pastMoves';

const TYPES: Array<{ value: RuleType; label: string }> = [
  { value: 'monthly_dom', label: 'Monthly' },
  { value: 'perpay', label: 'Every payday' },
  { value: 'biweekly', label: 'Every 2 weeks' },
  { value: 'weekly_dow', label: 'Weekly' },
  { value: 'annual_md', label: 'Yearly' },
  { value: 'one_time', label: 'Once' },
];
const DOWS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Next few dates an item lands on. */
export function nextOccurrences(item: RecurringItem, settings: Settings, fromIso: IsoDate, count = 3): number[] {
  const out: number[] = [];
  const from = parseISOToMs(fromIso);
  let mk = fromIso.slice(0, 7);
  for (let g = 0; g < 26 && out.length < count; g++) {
    const occ = occurrencesForMonth(mk, [item], settings);
    for (const ms of [...occ.keys()].sort((a, b) => a - b)) if (ms >= from && out.length < count) out.push(ms);
    mk = addMonthsKey(mk, 1);
  }
  return out;
}

/** `received`: the dates are when money arrives (extra income). A one-time one without a date shows no date, not today's. */
export function RulePicker({ rule, onChange, today, received }: { rule: Rule; onChange: (r: Rule) => void; today: IsoDate; received?: boolean }) {
  const noDate = !!received && rule.type === 'one_time' && !isValidIso(rule.anchor || '');
  const setType = (type: RuleType) => {
    if (type === rule.type) return;
    if (type === 'monthly_dom') onChange({ type, dom: rule.dom ?? (rule.anchor ? Number(rule.anchor.slice(8, 10)) : 1) });
    else if (type === 'weekly_dow') onChange({ type, dow: rule.dow ?? (rule.anchor ? toDateObj(parseISOToMs(rule.anchor)).dow : 5) });
    else if (type === 'perpay') onChange({ type });
    else onChange({ type, anchor: rule.anchor && isValidIso(rule.anchor) ? rule.anchor : today });
  };
  return (
    <div className="stack">
      <div className="chips" role="radiogroup" aria-label="Repeats">
        {TYPES.map((t) => <button key={t.value} type="button" role="radio" aria-checked={rule.type === t.value} className={`cp ${rule.type === t.value ? 'on' : ''}`} onClick={() => setType(t.value)}>{t.label}</button>)}
      </div>
      {rule.type === 'monthly_dom' && (
        <Field label="Day of the month" hint={(rule.dom ?? 1) >= 29 ? 'Short months use their last day.' : undefined}>
          {(id) => <NumberInput id={id} value={rule.dom ?? 1} min={1} max={31} onChange={(v) => onChange({ type: 'monthly_dom', dom: v })} />}
        </Field>
      )}
      {rule.type === 'weekly_dow' && (
        <div className="chips" role="radiogroup" aria-label="Day of the week">
          {DOWS.map((d, i) => <button key={d} type="button" role="radio" aria-checked={rule.dow === i} className={`cp ${rule.dow === i ? 'on' : ''}`} onClick={() => onChange({ type: 'weekly_dow', dow: i })}>{d}</button>)}
        </div>
      )}
      {(rule.type === 'biweekly' || rule.type === 'annual_md' || rule.type === 'one_time') && (
        <Field label={rule.type === 'biweekly' ? 'One of the dates' : rule.type === 'annual_md' ? 'Date (the year is ignored)' : received ? 'Date received' : 'Date'}
          hint={rule.type === 'biweekly' ? 'Repeats every 14 days from here, both ways.' : noDate ? 'No date yet. Pick the day you received it; until then it isn\'t counted.' : undefined}>
          {(id) => <DateInput id={id} value={noDate ? '' : rule.anchor || today} onChange={(v) => onChange({ type: rule.type, anchor: v })} />}
        </Field>
      )}
      {rule.type === 'perpay' && <p className="sub">Lands on every payday, so it repeats as often as you're paid.</p>}
    </div>
  );
}

export interface ItemEditorOpts {
  kind: 'bill' | 'budget' | 'income';
  item?: RecurringItem;
  /** Starting values for a new item (e.g. a bill made from a bank charge). */
  initial?: { name?: string; amount?: number; rule?: Rule };
  /** past: what the change does to paydays that already happened (see UpdateOpts). */
  onSave: (item: RecurringItem, past?: 'keep' | 'correct') => void;
  onDelete?: (item: RecurringItem) => void;
  onMove?: (item: RecurringItem, dir: -1 | 1) => void;
}

const COPY = {
  bill: { new: 'New bill', edit: 'Edit bill', name: 'Bill name', placeholder: 'Rent, phone, insurance…', note: 'Paid from the Bills account.' },
  budget: { new: 'New spending budget', edit: 'Edit budget', name: 'Budget name', placeholder: 'Groceries, gas, eating out…', note: 'Comes out of your spending money, never the Bills account.' },
  income: { new: 'New extra income', edit: 'Edit extra income', name: 'Name', placeholder: 'Bonus, side gig, refund…', note: "Added to the paycheck of the pay period it lands in." },
} as const;

export function openItemEditor(opts: ItemEditorOpts) {
  openSheet((close) => <ItemEditor {...opts} onClose={close} />);
}

function ItemEditor({ kind, item, initial, onSave, onDelete, onMove, onClose }: ItemEditorOpts & { onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const c = COPY[kind];
  const [name, setName] = useState(item?.name ?? initial?.name ?? '');
  const [amount, setAmount] = useState<number>(item ? item.amount : initial?.amount ?? NaN);
  const defaultRule: Rule = kind === 'budget' ? { type: 'perpay' } : kind === 'income' ? { type: 'one_time', anchor: today } : { type: 'monthly_dom', dom: Number(today.slice(8, 10)) };
  const [rule, setRule] = useState<Rule>(item?.rule ?? initial?.rule ?? defaultRule);
  // Bills only, and left unset until you pick one.
  const [payMethod, setPayMethod] = useState<PayMethod | undefined>(item?.payMethod);
  // Optional, and tapping the selected account again clears it. An account removed in Settings counts as none.
  const accounts = data.prefs.payAccounts.filter(isNamed);
  const [payAccount, setPayAccount] = useState<string | undefined>(item ? payAccountOf(item, accounts)?.id : undefined);
  // Bills only: fixed (the default, existing bills included) or variable. A variable bill's amount is the default for
  // each due date; single due dates can have their own amount (set from the bill's details), kept here unless cleared.
  const [amountType, setAmountType] = useState<'fixed' | 'variable'>(item?.amountType === 'variable' ? 'variable' : 'fixed');
  const [overrides, setOverrides] = useState<Record<string, number>>(item?.overrides ?? {});
  const variable = kind === 'bill' && amountType === 'variable';
  const upcoming = variable ? upcomingOverrides({ ...(item ?? { id: '', name: '', amount: 0, rule }), amountType: 'variable', overrides }, today) : [];
  const dropped = kind === 'bill' && amountType === 'fixed' ? Object.keys(item?.overrides ?? {}).length : 0;
  // A confirmed due-date change stays with the bill (it keeps past months right), unless you change the schedule here
  // before the switch has happened, which replaces it. Bill Optimization limits always stay.
  const switching = kind === 'bill' && item?.dateChange && item.dateChange.to >= today ? item.dateChange : undefined;
  const ruleChanged = !!item && JSON.stringify(item.rule) !== JSON.stringify(rule);
  const keepChange = kind === 'bill' && item?.dateChange && !(switching && ruleChanged) ? item.dateChange : undefined;
  // Bills only: a pause that's on now or coming up. Finished ones stay with the bill.
  const [pause, setPause] = useState<BillPause | null>(kind === 'bill' ? currentPause(item, today) ?? null : null);
  const pauses = kind === 'bill' ? withPause(item, pause, today) : undefined;
  const pauseOk = !pause?.until || pause.until > pause.from;
  // A changed amount starts with the next payment, or was always so; earlier amounts stay with the item.
  const [when, setWhen] = useState<When>('next');
  const [earlier, setEarlier] = useState(item?.was);
  const base: RecurringItem = {
    id: item?.id ?? newId(kind === 'bill' ? 'b' : kind === 'budget' ? 'x' : 'oi'), name: name.trim() || (kind === 'bill' ? 'Bill' : kind === 'budget' ? 'Budget' : 'Extra income'), amount: round2(amount), rule,
    ...(item?._extraMonth ? { _extraMonth: item._extraMonth } : {}),
    ...(kind === 'bill' && payMethod ? { payMethod } : {}),
    ...(kind === 'bill' && payAccount ? { payAccount } : {}),
    ...(variable ? { amountType: 'variable' as const, ...(Object.keys(overrides).length ? { overrides } : {}) } : {}),
    ...(keepChange ? { dateChange: keepChange } : {}),
    ...(kind === 'bill' && item?.dueFlex ? { dueFlex: item.dueFlex } : {}),
    ...(pauses ? { pauses } : {}),
  };
  const amountChanged = !!item && Number.isFinite(amount) && Math.abs(item.amount - round2(amount)) >= 0.005;
  const start = useMemo(() => (item ? itemStart(base, data.settings, today) : null), [item, rule, pause, data.settings, today]); // eslint-disable-line react-hooks/exhaustive-deps
  const asks = amountChanged && start != null;
  const had = { amount: item?.amount ?? 0, was: earlier };
  const amounts = amountChanged ? datedItem(had, round2(amount), asks && when === 'next' ? start : null, today)
    // An amount still to come moves with the payment it starts with when the schedule changes.
    : ruleChanged && start && earlier?.some((p) => p.before > today) ? startAmount(had, had.amount, start, today) : had;
  const draft: RecurringItem = { ...base, ...(amounts.was?.length ? { was: amounts.was } : {}) };
  const pausesChanged = JSON.stringify(item?.pauses) !== JSON.stringify(pauses);
  const past = asks && when === 'next' ? pastOf('next') : amountChanged || earlier !== item?.was ? pastOf('always') : item && pausesChanged ? pastOf('next') : undefined;
  const next = useMemo(() => (Number.isFinite(amount) ? nextOccurrences(draft, data.settings, today, 3) : []), [rule, data.settings, today, amount, pause]); // eslint-disable-line react-hooks/exhaustive-deps
  // Live: what this bill, budget or income does to Unassigned in the coming pay periods (hidden until something changes).
  const { impact, settled } = useMemo(() => {
    const none = { impact: null, settled: null };
    if (!Number.isFinite(amount) || amount < 0) return none;
    const sameOwn = JSON.stringify(variable ? overrides : {}) === JSON.stringify(item?.amountType === 'variable' ? item?.overrides ?? {} : {});
    if (item && !amountChanged && JSON.stringify(item.rule) === JSON.stringify(rule) && sameOwn && !pausesChanged && earlier === item.was) return none;
    const put = withItem(data, kind, draft);
    const after = { ...put, settings: { ...put.settings } };
    if (past === 'keep') keepPastMoves(data, after, today); else if (past) correctPastMoves(data, after, today);
    return {
      impact: unassignedImpact(data, after, today, { skipBudgetId: kind === 'budget' ? draft.id : undefined }),
      settled: past === 'keep' ? settledLater(data, after, today) : null,
    };
  }, [data, today, amount, rule, kind, amountType, overrides, pause, when, earlier]); // eslint-disable-line react-hooks/exhaustive-deps
  const valid = pauseOk && name.trim().length > 0 && Number.isFinite(amount) && amount >= 0 && (rule.type === 'perpay' || rule.type === 'monthly_dom' || rule.type === 'weekly_dow' || isValidIso(rule.anchor || ''));
  return (
    <Sheet title={item ? c.edit : c.new} onClose={onClose}
      footer={<>
        {item && onDelete && <button type="button" className="btn danger" style={{ flex: '0 0 auto' }} aria-label="Delete" onClick={() => { onDelete(item); onClose(); }}><IconTrash /></button>}
        <button type="button" className="btn" disabled={!valid} onClick={() => { onSave(draft, past); onClose(); }}>{item ? 'Save' : 'Add'}</button>
      </>}>
      <div className="fields">
        <Field label={c.name}>{(id) => <TextInput id={id} value={name} onChange={setName} placeholder={c.placeholder} autoFocus={!item} />}</Field>
        <Field label={variable ? 'Usual amount' : 'Amount'} hint={variable ? 'Used for each due date unless you update that one from the bill\'s details.' : undefined}>
          {(id) => <MoneyInput id={id} value={Number.isFinite(amount) ? amount : null} onChange={setAmount} />}
        </Field>
      </div>
      {asks && <WhenChoice value={when} onChange={setWhen} start={start} old={item.amount} today={today} past={earlier} />}
      <EarlierAmounts list={earlier} today={today} onRemove={(p) => setEarlier((cur) => cur?.filter((x) => x !== p))} />
      {kind === 'bill' && (
        <div className="field"><span className="lbl">Amount type</span>
          <div className="chips" role="radiogroup" aria-label="Amount type">
            {(['fixed', 'variable'] as const).map((t) => (
              <button key={t} type="button" role="radio" aria-checked={amountType === t} className={`cp ${amountType === t ? 'on' : ''}`} onClick={() => setAmountType(t)}>{t === 'fixed' ? 'Fixed' : 'Variable'}</button>
            ))}
          </div>
          {variable && upcoming.length > 0 && (
            <div className="chips">
              {upcoming.map((o) => (
                <span key={o.date} className="cp on with-x">{fmtShort(parseISOToMs(o.date))}: {fmtMoney(o.amount)}
                  <button type="button" aria-label={`Use the usual amount on ${o.date}`} onClick={() => setOverrides((cur) => { const n = { ...cur }; delete n[o.date]; return n; })}><IconClose /></button>
                </span>
              ))}
            </div>
          )}
          {dropped > 0 && <p className="sub">Saving as Fixed drops the {dropped} due date{dropped === 1 ? '' : 's'} with {dropped === 1 ? 'its own amount' : 'their own amounts'}.</p>}
        </div>
      )}
      {kind === 'bill' && (
        <div className="field"><span className="lbl">Payment method</span>
          <div className="chips" role="radiogroup" aria-label="Payment method">
            {PAY_METHODS.map((m) => (
              <button key={m.value} type="button" role="radio" aria-checked={payMethod === m.value} className={`cp with-icon ${payMethod === m.value ? 'on' : ''}`} onClick={() => setPayMethod(m.value)}>
                <span className={`pay-tag ${m.value}`} aria-hidden="true">{m.letter}</span>{m.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {kind === 'bill' && (
        <div className="field"><span className="lbl">Payment account</span>
          {accounts.length > 0 ? (
            <div className="chips" role="group" aria-label="Payment account">
              {accounts.map((a) => (
                <button key={a.id} type="button" aria-pressed={payAccount === a.id} className={`cp with-icon ${payAccount === a.id ? 'on' : ''}`} onClick={() => setPayAccount(payAccount === a.id ? undefined : a.id)}>
                  <span className="acct-tag" aria-hidden="true">{payAccountShort(a)}</span>{a.name || payAccountShort(a)}
                </button>
              ))}
            </div>
          ) : null}
          <p className="sub">{accounts.length > 0 ? 'Optional. Tap the selected one again to clear it. Change the list in Settings.' : 'Add payment accounts in Settings to label bills with them.'}</p>
        </div>
      )}
      <div className="field"><span className="lbl">Repeats</span><RulePicker rule={rule} onChange={setRule} today={today} received={kind === 'income'} /></div>
      {kind === 'bill' && item && (
        <div className="field">
          <div className="row-between"><span className="lbl">Pause this bill</span><Switch checked={!!pause} label="Pause this bill" onChange={(on) => setPause(on ? { from: today } : null)} /></div>
          {pause && (
            <>
              <div className="fields two">
                <Field label="Paused from">{(id) => <DateInput id={id} value={pause.from} onChange={(from) => setPause({ ...pause, from })} />}</Field>
                <Field label="Starts again">{(id) => <DateInput id={id} value={pause.until ?? ''} min={pause.from} onChange={(until) => setPause({ ...pause, until })} />}</Field>
              </div>
              {pauseOk
                ? <p className="sub">{pause.until ? `No payments are planned until ${fmtMedium(parseISOToMs(pause.until))}.` : 'No payments are planned until you turn it back on.'}{pause.until && <> <button type="button" className="link-btn" onClick={() => setPause({ from: pause.from })}>Clear date</button></>}</p>
                : <p className="sub bad-t">Pick a day after the pause begins.</p>}
            </>
          )}
        </div>
      )}
      {switching && (
        <Note tone={ruleChanged ? 'warn' : 'info'}>
          {ruleChanged
            ? <>Saving a new schedule cancels the due-date switch you confirmed (the {fmtShort(parseISOToMs(switching.from))} payment on {fmtShort(parseISOToMs(switching.to))}).</>
            : <>Switching due dates: the payment due {fmtShort(parseISOToMs(switching.from))} is made on {fmtShort(parseISOToMs(switching.to))}, then this schedule takes over.</>}
        </Note>
      )}
      <Note tone="info">
        {describeRule(rule)}. {c.note}
        {next.length > 0 && <><br />Next: {next.map((ms) => fmtDow(ms)).join(' · ')}</>}
        {next.length === 0 && Number.isFinite(amount) && <><br />{pause && !pause.until ? 'Paused, so no upcoming dates.' : 'No upcoming dates.'}</>}
      </Note>
      <ImpactPreview impact={impact} />
      <SettledNote s={settled} />
      {item && onMove && (
        <div className="btn-row">
          <button type="button" className="btn ghost sm" onClick={() => onMove(item, -1)}><IconArrowUp />Move up</button>
          <button type="button" className="btn ghost sm" onClick={() => onMove(item, 1)}><IconArrowDown />Move down</button>
        </div>
      )}
      {kind === 'budget' && Number.isFinite(amount) && rule.type === 'perpay' && <p className="sub">{fmtMoney(amount)} from every paycheck.</p>}
    </Sheet>
  );
}
