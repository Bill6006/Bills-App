import { useState } from 'react';
import { newId } from '../../../engine/loans';
import { PAY_ACCOUNT_SHORT_MAX, payAccountShort, type AppData, type PayAccount } from '../../../engine/types';
import { update, useActive, useStore } from '../../../state/store';
import { TextInput } from '../../components/controls';
import { IconPlus, IconTrash } from '../../icons';

/**
 * Payment-account labels apply to your real data and, during What-if, to the what-if copy too, so a rename shows
 * on your bills either way. Undo (when given) restores both.
 */
function editAccounts(recipe: (d: AppData) => void, undo?: string) {
  update(recipe, { real: true, undo });
  if (useStore.getState().whatIf) update(recipe);
}

const initials = (name: string) => payAccountShort({ id: '', name, short: '' });

/** Settings › Payment accounts: the places a bill can be labeled as paid from, with their short forms. */
export function PayAccountsCard() {
  const accounts = useActive().prefs.payAccounts;
  const [name, setName] = useState('');
  const [short, setShort] = useState('');

  const change = (id: string, patch: Partial<PayAccount>) => editAccounts((d) => {
    d.prefs.payAccounts = d.prefs.payAccounts.map((a) => (a.id === id ? { ...a, ...patch } : a));
  });
  const remove = (a: PayAccount) => {
    const used = useStore.getState().data.bills.filter((b) => b.payAccount === a.id).length;
    editAccounts((d) => {
      d.prefs.payAccounts = d.prefs.payAccounts.filter((x) => x.id !== a.id);
      for (const b of d.bills) if (b.payAccount === a.id) delete b.payAccount;
    }, `${a.name || payAccountShort(a) || 'Account'} removed${used ? ` from ${used} bill${used === 1 ? '' : 's'}` : ''}`);
  };
  const add = () => {
    const n = name.trim();
    if (!n) return;
    const a: PayAccount = { id: newId('pa'), name: n, short: short.trim() || initials(n) };
    editAccounts((d) => { d.prefs.payAccounts = [...d.prefs.payAccounts, a]; });
    setName(''); setShort('');
  };

  return (
    <section className="card">
      <span className="lbl">Payment accounts</span>
      <p className="sub body">Label a bill with where it's paid from. Its short form shows under the amount in your Bills list, like CC · A. Labels only: nothing in your plan changes.</p>
      {accounts.length > 0 && (
        <div className="acct-list">
          <div className="acct-row acct-head" aria-hidden="true"><span className="sub">Name</span><span className="sub">Short</span><span /></div>
          {accounts.map((a) => (
            <div key={a.id} className="acct-row">
              <TextInput value={a.name} onChange={(v) => change(a.id, { name: v })} ariaLabel="Account name" maxLength={40} />
              <TextInput value={a.short} onChange={(v) => change(a.id, { short: v })} ariaLabel={`Short form for ${a.name || 'this account'}`} maxLength={PAY_ACCOUNT_SHORT_MAX} placeholder={initials(a.name)} className="acct-short" />
              <button type="button" className="icon-btn" aria-label={`Remove ${a.name || 'account'}`} onClick={() => remove(a)}><IconTrash /></button>
            </div>
          ))}
        </div>
      )}
      <div className="acct-row acct-add">
        <TextInput value={name} onChange={setName} ariaLabel="New account name" placeholder="Add an account" maxLength={40} />
        <TextInput value={short} onChange={setShort} ariaLabel="New account short form" placeholder={initials(name) || 'Short'} maxLength={PAY_ACCOUNT_SHORT_MAX} className="acct-short" />
        <button type="button" className="icon-btn" aria-label="Add account" disabled={!name.trim()} onClick={add}><IconPlus /></button>
      </div>
      <p className="sub">Short forms are up to {PAY_ACCOUNT_SHORT_MAX} characters. Removing an account clears it from any bills that use it.</p>
    </section>
  );
}
