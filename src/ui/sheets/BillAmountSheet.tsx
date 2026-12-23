import { useMemo, useState } from 'react';
import { fmtDow, fmtShort, isoDate } from '../../engine/dates';
import { fmtMoney, round2 } from '../../engine/money';
import { amountOn } from '../../engine/amounts';
import { occurrenceAmount, setOccurrenceAmount } from '../../engine/variableBills';
import { unassignedImpact } from '../../state/impact';
import { openSheet } from '../../state/sheets';
import { update, useActive, useStore } from '../../state/store';
import { ImpactPreview } from '../components/ImpactPreview';
import { Sheet } from '../components/Sheet';
import { Field, MoneyInput } from '../components/controls';

/** Update one due date of a variable bill: only that payment changes, not the bill's usual amount or other dates. */
export function openBillAmount(billId: string, ms: number) {
  openSheet((close) => <BillAmountSheet billId={billId} ms={ms} onClose={close} />);
}

function BillAmountSheet({ billId, ms, onClose }: { billId: string; ms: number; onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const bill = data.bills.find((b) => b.id === billId);
  const iso = isoDate(ms);
  const own = bill ? occurrenceAmount(bill, iso) : undefined;
  const usual = bill ? amountOn(bill, iso) : 0;
  const current = own ?? usual;
  const [amount, setAmount] = useState<number>(current);
  const ok = Number.isFinite(amount) && amount >= 0;
  const changed = ok && Math.abs(round2(amount) - current) >= 0.005;

  const apply = (d: typeof data, value: number | null) => {
    const b = d.bills.find((x) => x.id === billId);
    if (b) setOccurrenceAmount(b, iso, value);
  };
  // Live: what this one payment does to Unassigned in the coming pay periods.
  const impact = useMemo(() => {
    if (!changed) return null;
    const after = structuredClone(data);
    apply(after, round2(amount));
    return unassignedImpact(data, after, today);
  }, [data, today, amount, changed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!bill) return <Sheet title="Bill" onClose={onClose}><p className="sub">This bill was deleted.</p></Sheet>;
  const save = () => {
    update((d) => apply(d, round2(amount)), { undo: `${bill.name} on ${fmtShort(ms)}: ${fmtMoney(amount)}` });
    onClose();
  };
  const backToUsual = () => {
    update((d) => apply(d, null), { undo: `${bill.name} on ${fmtShort(ms)} is back to ${fmtMoney(usual)}` });
    onClose();
  };
  return (
    <Sheet title={`Update ${bill.name}`} eyebrow={`Due ${fmtDow(ms)}`} onClose={onClose}
      footer={<>
        {own != null && <button type="button" className="btn ghost" onClick={backToUsual}>Use {fmtMoney(usual)}</button>}
        <button type="button" className="btn" disabled={!changed} onClick={save}>{!changed && own != null ? 'Saved' : 'Save'}</button>
      </>}>
      <Field label={`Amount due ${fmtShort(ms)}`}
        hint={`${own != null ? `Set to ${fmtMoney(own)} for this due date; usually` : 'Usually'} ${fmtMoney(usual)}. Only this due date changes; the others and the bill's usual amount stay.`}>
        {(id) => <MoneyInput id={id} value={Number.isFinite(amount) ? amount : null} onChange={setAmount} autoFocus />}
      </Field>
      {!ok && <p className="sub danger-t">Enter an amount of $0 or more.</p>}
      <ImpactPreview impact={impact} />
    </Sheet>
  );
}
