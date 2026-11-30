import { useState } from 'react';
import { AMOUNT_RULE_KINDS, removeAmountRule, saveAmountRule, sideText, validAmountRules } from '../../../engine/bank/amountRules';
import { sameStore } from '../../../engine/bank/merchant';
import { newId } from '../../../engine/loans';
import { fmtMoney, round2 } from '../../../engine/money';
import type { AmountRule, AmountRuleKind } from '../../../engine/types';
import { openSheet } from '../../../state/sheets';
import { update, useActive } from '../../../state/store';
import { budgetOptions, displayName } from '../../../state/spendingModels';
import { Sheet } from '../../components/Sheet';
import { Note } from '../../components/bits';
import { Field, MoneyInput, Select } from '../../components/controls';
import { IconPlus, IconTrash } from '../../icons';

export interface KnownStore { key: string; name: string }

/** "Under $20.00: Fast Food · $20.00 or more: Gas" (a side left out reads "decided as usual"). */
export function ruleSummary(data: ReturnType<typeof useActive>, r: AmountRule): string {
  const side = (s: 'under' | 'over') => `${sideText(r, s).replace(/^u/, 'U')}: ${r[s] ? displayName(data, r[s]!) : 'decided as usual'}`;
  return `${side('under')} · ${side('over')}`;
}

/** Plan › Bank import: the amount rules, with add and edit. */
export function AmountRulesCard({ stores }: { stores: KnownStore[] }) {
  const data = useActive();
  const rules = validAmountRules(data.bank.amountRules);
  return (
    <section className="card flush">
      <div className="card-head pad"><span className="lbl">Amount rules</span>
        <button type="button" className="link-btn" onClick={() => openAmountRule({ stores })}><IconPlus />Add</button>
      </div>
      {rules.length ? (
        <div className="list">
          {rules.map((r) => (
            <button key={r.id} type="button" className="row no-lead" onClick={() => openAmountRule({ stores, rule: r })}>
              <span className="main-col"><span className="title">{r.name}</span><span className="sub">{ruleSummary(data, r)}</span></span>
            </button>
          ))}
        </div>
      ) : (
        <p className="sub pad">File purchases by amount at a kind of store or one store, like gas stations: under $20 is Fast Food, $20 or more is Gas. Rules come before what the app has learned, and only apply to new imports.</p>
      )}
    </section>
  );
}

export function openAmountRule(opts: { stores: KnownStore[]; rule?: AmountRule; store?: KnownStore }) {
  openSheet((close) => <AmountRuleSheet {...opts} onClose={close} />);
}

type Target = `kind:${AmountRuleKind}` | `store:${string}`;

function AmountRuleSheet({ stores, rule, store, onClose }: { stores: KnownStore[]; rule?: AmountRule; store?: KnownStore; onClose: () => void }) {
  const data = useActive();
  const budgets = budgetOptions(data).filter((o) => !o.archived);
  const existingForStore = store ? validAmountRules(data.bank.amountRules).find((r) => r.key && sameStore(r.key, store.key)) : undefined;
  const start = rule ?? existingForStore;
  const [target, setTarget] = useState<Target>(start ? (start.key ? `store:${start.key}` : `kind:${start.kind!}`) : store ? `store:${store.key}` : 'kind:gas');
  const [threshold, setThreshold] = useState<number>(start ? start.threshold : 20);
  const [under, setUnder] = useState<string>(start?.under ?? '');
  const [over, setOver] = useState<string>(start?.over ?? '');

  // Stores to pick from: the ones the app knows, plus the rule's own store if it's no longer in that list.
  const storeList = [...stores];
  for (const s of [start?.key ? { key: start.key, name: start.name } : null, store].filter(Boolean) as KnownStore[]) {
    if (!storeList.some((x) => x.key === s.key)) storeList.unshift(s);
  }
  const targets = [
    ...AMOUNT_RULE_KINDS.map((k) => ({ value: `kind:${k.kind}` as Target, label: k.any })),
    ...storeList.map((s) => ({ value: `store:${s.key}` as Target, label: s.name })),
  ];
  const isStore = target.startsWith('store:');
  const key = isStore ? target.slice(6) : '';
  const kind = isStore ? undefined : (target.slice(5) as AmountRuleKind);
  const name = isStore ? storeList.find((s) => s.key === key)?.name || key : AMOUNT_RULE_KINDS.find((k) => k.kind === kind)!.name;
  const budgetChoices = [{ value: '', label: 'Decide as usual' }, ...budgets.map((o) => ({ value: o.id, label: o.name }))];

  const amountOk = Number.isFinite(threshold) && threshold > 0;
  const valid = amountOk && (!!under || !!over);
  // A rule for this store or kind already exists (and isn't the one being edited): saving replaces it.
  const clash = validAmountRules(data.bank.amountRules).find((r) => r.id !== start?.id && (isStore ? !!r.key && sameStore(r.key, key) : !r.key && r.kind === kind));
  const draft: AmountRule = { id: start?.id ?? newId('ar'), name, threshold: round2(threshold), ...(isStore ? { key } : { kind }), ...(under ? { under } : {}), ...(over ? { over } : {}) };

  const save = () => {
    update((d) => saveAmountRule(d.bank, draft), { real: true, undo: start ? 'Amount rule saved' : 'Amount rule added' });
    onClose();
  };
  const remove = () => {
    if (!start) return;
    update((d) => removeAmountRule(d.bank, start.id), { real: true, undo: 'Amount rule removed' });
    onClose();
  };
  const example = amountOk && valid
    ? `A ${fmtMoney(round2(Math.max(0.01, threshold / 2)))} purchase goes to ${under ? displayName(data, under) : 'the usual guess'}; ${fmtMoney(threshold)} or more goes to ${over ? displayName(data, over) : 'the usual guess'}.`
    : '';

  return (
    <Sheet title={start ? 'Edit amount rule' : 'New amount rule'} eyebrow="Bank import" onClose={onClose}
      footer={<>
        {start && <button type="button" className="btn danger" style={{ flex: '0 0 auto' }} aria-label="Remove rule" onClick={remove}><IconTrash /></button>}
        <button type="button" className="btn" disabled={!valid} onClick={save}>{start ? 'Save' : 'Add rule'}</button>
      </>}>
      <Field label="Applies to">{(id) => <Select id={id} value={target} options={targets} onChange={setTarget} />}</Field>
      <Field label="Amount" hint="Purchases under this go one way; this much or more the other.">
        {(id) => <MoneyInput id={id} value={Number.isFinite(threshold) ? threshold : null} onChange={setThreshold} />}
      </Field>
      <Field label={amountOk ? `Under ${fmtMoney(threshold)}` : 'Under the amount'}>{(id) => <Select id={id} value={under} options={budgetChoices} onChange={setUnder} />}</Field>
      <Field label={amountOk ? `${fmtMoney(threshold)} or more` : 'The amount or more'}>{(id) => <Select id={id} value={over} options={budgetChoices} onChange={setOver} />}</Field>
      {!amountOk && <p className="sub danger-t">Enter an amount above $0.</p>}
      {amountOk && !under && !over && <p className="sub danger-t">Pick a budget for at least one side.</p>}
      {example && <Note tone="info">{example} It comes before what the app has learned about {isStore ? 'this store' : 'these stores'}{isStore ? '' : ', and a rule for one store comes before this one'}. Only new imports use it; you can still change any purchase.</Note>}
      {clash && <p className="sub">This replaces your other rule for {clash.name}.</p>}
    </Sheet>
  );
}
