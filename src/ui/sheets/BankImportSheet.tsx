import { useMemo, useRef, useState } from 'react';
import { fmtRange, fmtShort, parseISOToMs } from '../../engine/dates';
import { fmtMoney, round2 } from '../../engine/money';
import { applyImport, overridePlanItem, planImport, type ImportPlan, type PlanItem } from '../../engine/bank/importer';
import { sideText } from '../../engine/bank/amountRules';
import { parseStatement, readCsvRows, type ParsedStatement } from '../../engine/bank/statement';
import { isPdfBytes } from '../../engine/bank/pdfItems';
import { describeMerchant } from '../../engine/bank/merchant';
import type { AppData, CsvProfile } from '../../engine/types';
import { openSheet } from '../../state/sheets';
import { update, useActive, useStore } from '../../state/store';
import { budgetOptions, displayName } from '../../state/spendingModels';
import { Sheet } from '../components/Sheet';
import { Amount, Chip, Note } from '../components/bits';
import { Segmented, Select } from '../components/controls';
import { IconChevronDown, IconFile, IconPaste } from '../icons';
import { openReview } from './ReviewSheet';
import { groupSkipped, skipReason, skipSummary } from './bankText';
import { quickActions } from './quickActions';

export function openBankImport() {
  openSheet((close) => <BankImportSheet onClose={close} />);
}

type Step = { kind: 'choose' } | { kind: 'check'; parsed: ParsedStatement; fileName?: string } | { kind: 'preview'; parsed: ParsedStatement; plan: ImportPlan; profileToSave?: CsvProfile };

async function looksLikePdf(f: File): Promise<boolean> {
  if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') return true;
  return isPdfBytes(new Uint8Array(await f.slice(0, 5).arrayBuffer()));
}


function BankImportSheet({ onClose }: { onClose: () => void }) {
  const data = useActive();
  const today = useStore((s) => s.today);
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [error, setError] = useState('');
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const toPreview = (parsed: ParsedStatement, profileToSave?: CsvProfile) => {
    setStep({ kind: 'preview', parsed, plan: planImport(data, parsed, today), profileToSave });
  };
  const read = (t: string, fileName?: string) => {
    setError('');
    try {
      const parsed = parseStatement(t, data.bank.profiles);
      if (parsed.format === 'csv' && parsed.needsCheck) setStep({ kind: 'check', parsed, fileName });
      else toPreview(parsed);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const readPdf = async (f: File) => {
    setError('');
    setBusy(true);
    try {
      const { readPdfStatement } = await import('../../engine/bank/pdfRead');
      toPreview(await readPdfStatement(await f.arrayBuffer()));
    } catch (e) {
      const msg = (e as Error)?.message || '';
      setError(/dynamically imported module|Failed to fetch|Importing a module/i.test(msg) ? "The PDF reader couldn't load. Check your connection and try again." : msg || "This PDF couldn't be read.");
    } finally {
      setBusy(false);
    }
  };
  const onFile = async (f: File) => {
    if (await looksLikePdf(f)) await readPdf(f);
    else read(await f.text(), f.name);
  };

  if (step.kind === 'check') {
    return <ColumnCheck parsed={step.parsed} onBack={() => setStep({ kind: 'choose' })} onClose={onClose}
      onOk={(profile) => {
        const { txns, skipped } = readCsvRows(step.parsed.rows || [], profile);
        if (!txns.length) { setError('With those columns no transactions could be read.'); setStep({ kind: 'choose' }); return; }
        toPreview({ ...step.parsed, txns, skippedRows: skipped, profile, needsCheck: false }, profile);
      }} />;
  }

  if (step.kind === 'preview') {
    return <Preview plan={step.plan} parsed={step.parsed} onBack={() => setStep({ kind: 'choose' })} onClose={onClose}
      onOverride={(txnId, choice) => setStep({ ...step, plan: overridePlanItem(step.plan, txnId, choice) })}
      onImport={() => {
        const n = (a: string) => step.plan.items.filter((i) => i.action === a).length;
        const review = n('review');
        const parts = [n('log') ? `${n('log')} filed` : '', n('match') ? `${n('match')} already logged` : '', review ? `${review} to review` : ''].filter(Boolean).join(', ');
        update((d) => {
          if (step.profileToSave) d.bank.profiles = [...d.bank.profiles.filter((p) => p.signature !== step.profileToSave!.signature), step.profileToSave];
          applyImport(d, step.plan, new Date().toISOString());
        }, { undo: `Imported: ${parts || 'nothing to file'}.` });
        onClose();
        if (review) window.setTimeout(() => openReview(), 260);
      }} />;
  }

  return (
    <Sheet title="Import from your bank" onClose={onClose}>
      <p className="sub body">Download your <b>monthly statement (PDF)</b> from your bank's app or website, or, if your bank offers it, <b>Download transactions</b> as <b>CSV</b>, <b>QFX</b> or <b>OFX</b>. Then pick that file here.</p>
      <input ref={fileRef} type="file" accept=".pdf,application/pdf,.csv,.qfx,.ofx,.txt,text/csv,text/plain,application/x-ofx,application/vnd.intu.qfx,application/octet-stream" hidden
        onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) await onFile(f); }} />
      <button type="button" className="btn block" disabled={busy} onClick={() => fileRef.current?.click()}><IconFile />{busy ? 'Reading your statement…' : 'Choose file'}</button>
      {!paste
        ? <button type="button" className="btn ghost block" onClick={() => setPaste(true)}><IconPaste />Paste text instead</button>
        : (
          <div className="stack">
            <textarea className="textarea" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste the file's text" aria-label="Statement text" />
            <button type="button" className="btn ghost" disabled={!text.trim()} onClick={() => read(text)}>Read pasted text</button>
          </div>
        )}
      {error && <Note tone="bad">{error}</Note>}
      <Note tone="info">Nothing is added twice: transactions from earlier imports are skipped, and purchases you already logged by hand are matched instead of added.</Note>
      {data.bank.lastImportAt && <p className="sub">Last import {fmtShort(Date.parse(data.bank.lastImportAt))}{data.bank.lastTxnDate ? `, with transactions through ${fmtShort(parseISOToMs(data.bank.lastTxnDate))}` : ''}.</p>}
    </Sheet>
  );
}

// ---------- first time with a CSV layout: confirm the columns ----------

function ColumnCheck({ parsed, onOk, onBack, onClose }: { parsed: ParsedStatement; onOk: (p: CsvProfile) => void; onBack: () => void; onClose: () => void }) {
  const [p, setP] = useState<CsvProfile>(parsed.profile!);
  const headers = parsed.headers?.length ? parsed.headers : (parsed.rows?.[0] || []).map((_, i) => `Column ${i + 1}`);
  const cols = headers.map((h, i) => ({ value: String(i), label: `${h || `Column ${i + 1}`}${parsed.rows?.[0]?.[i] ? ` (e.g. ${String(parsed.rows[0][i]).slice(0, 18)})` : ''}` }));
  const none = { value: '-1', label: 'None' };
  const sample = useMemo(() => readCsvRows((parsed.rows || []).slice(0, 6), p).txns, [parsed.rows, p]);
  const split = p.amount == null;
  const set = (patch: Partial<CsvProfile>) => setP((x) => ({ ...x, ...patch }));
  const num = (v: string) => (Number(v) >= 0 ? Number(v) : null);
  return (
    <Sheet title="Check your file" eyebrow="First import from this bank" onClose={onClose}
      footer={<><button type="button" className="btn ghost" onClick={onBack}>Back</button><button type="button" className="btn" disabled={!sample.length} onClick={() => onOk(p)}>Looks right</button></>}>
      <p className="sub body">Here's how the first few lines read. If something's off, fix it below. This bank's layout is remembered after this.</p>
      <div className="card flush"><div className="list">
        {sample.length ? sample.slice(0, 4).map((t, i) => (
          <div key={i} className="row no-lead">
            <span className="main-col"><span className="title">{describeMerchant(t.description).name || t.description}</span><span className="sub">{fmtShort(parseISOToMs(t.date))} · {t.description.slice(0, 42)}</span></span>
            <span className="trail"><Amount value={t.flow} signed tone={t.flow > 0 ? 'pos' : undefined} /><span className="sub">{t.flow < 0 ? 'money out' : 'money in'}</span></span>
          </div>
        )) : <p className="sub pad">No lines could be read with these settings.</p>}
      </div></div>
      {!split && p.indicator == null && (
        <div className="field"><span className="lbl">Purchases in this file show as</span>
          <Segmented label="How purchases show" value={p.outNegative ? 'neg' : 'pos'} onChange={(v) => set({ outNegative: v === 'neg' })}
            options={[{ value: 'neg', label: 'Minus (−45.10)' }, { value: 'pos', label: 'Plus (45.10)' }]} />
        </div>
      )}
      <details className="disclosure">
        <summary><span>Columns</span><IconChevronDown /></summary>
        <div className="fields">
          <label className="field"><span className="lbl">Date</span><Select value={String(p.date)} options={cols} onChange={(v) => set({ date: Number(v) })} /></label>
          <label className="field"><span className="lbl">Description</span><Select value={String(p.description)} options={cols} onChange={(v) => set({ description: Number(v) })} /></label>
          <Segmented size="sm" label="Amount columns" value={split ? 'two' : 'one'} onChange={(v) => set(v === 'one' ? { amount: p.debit ?? p.credit ?? 0, debit: null, credit: null } : { amount: null, debit: p.amount ?? 0, credit: (p.amount ?? 0) + 1 })}
            options={[{ value: 'one', label: 'One amount column' }, { value: 'two', label: 'Money out + money in' }]} />
          {!split
            ? <label className="field"><span className="lbl">Amount</span><Select value={String(p.amount)} options={cols} onChange={(v) => set({ amount: Number(v) })} /></label>
            : <>
              <label className="field"><span className="lbl">Money out</span><Select value={String(p.debit ?? -1)} options={[none, ...cols]} onChange={(v) => set({ debit: num(v) })} /></label>
              <label className="field"><span className="lbl">Money in</span><Select value={String(p.credit ?? -1)} options={[none, ...cols]} onChange={(v) => set({ credit: num(v) })} /></label>
            </>}
          <Segmented size="sm" label="Date order" value={p.dateOrder} onChange={(v) => set({ dateOrder: v })}
            options={[{ value: 'mdy', label: 'Month/Day' }, { value: 'dmy', label: 'Day/Month' }, { value: 'ymd', label: 'Year-Month-Day' }]} />
        </div>
      </details>
    </Sheet>
  );
}

// ---------- preview ----------

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why a purchase needs a look, in a few words. */
function attentionReason(data: AppData, i: PlanItem): string {
  const t = i.txn;
  const pre = i.refund ? 'Refund · ' : '';
  if (t.billGuess) return `${pre}Looks like your ${t.billGuess.name} bill, at a different amount`;
  if (t.maybeSameAs) return `${pre}Maybe one you already logged`;
  if (i.amountRule) return `${pre}Your rule says ${displayName(data, i.amountRule.extraId)}; check it`;
  if (t.kind === 'fee') return `${pre}A bank fee`;
  if (t.kind === 'p2p') return `${pre}A payment to a person`;
  const s = t.suggest?.[0];
  if (s) return `${pre}Probably ${displayName(data, s.extraId)}`;
  return t.kind === 'atm' ? `${pre}Cash: where does it go?` : `${pre}First time at this store`;
}

/** "Amazon ×6, Kroger ×2, Walmart". */
function storesLine(items: PlanItem[], max = 4): string {
  const by = new Map<string, number>();
  for (const i of items) by.set(i.txn.merchant, (by.get(i.txn.merchant) || 0) + 1);
  const list = [...by].sort((a, b) => b[1] - a[1]);
  const parts = list.slice(0, max).map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  return list.length > max ? `${parts.join(', ')} +${list.length - max} more` : parts.join(', ');
}

const FIRST_LOOKS = 5;

function Preview({ plan, parsed, onImport, onBack, onClose, onOverride }: { plan: ImportPlan; parsed: ParsedStatement; onImport: () => void; onBack: () => void; onClose: () => void; onOverride: (txnId: string, choice: string) => void }) {
  const data = useActive();
  // Purchases an amount rule covers: each can be changed here, just for this import.
  const ruled = plan.items.filter((i) => i.amountRule && (i.action === 'log' || i.action === 'review'));
  const choices = [...budgetOptions(data).filter((o) => !o.archived).map((o) => ({ value: o.id, label: o.name })), { value: 'review', label: 'Look at it after importing' }];
  const pdf = parsed.pdf;
  const log = plan.items.filter((i) => i.action === 'log');
  const match = plan.items.filter((i) => i.action === 'match');
  const review = plan.items.filter((i) => i.action === 'review');
  const skip = plan.items.filter((i) => i.action === 'skip');
  const byBudget = new Map<string, { total: number; items: PlanItem[] }>();
  for (const i of log) {
    const g = byBudget.get(i.extraId!) || { total: 0, items: [] };
    g.total = round2(g.total + (i.refund ? -1 : 1) * Math.abs(i.txn.amount));
    g.items.push(i);
    byBudget.set(i.extraId!, g);
  }
  // Spending in this file: every purchase filed, matched to your logs or waiting for a look, less refunds.
  const spendItems = [...log, ...match, ...review];
  const buys = spendItems.filter((i) => !i.refund), refunds = spendItems.filter((i) => i.refund);
  const sum = (xs: PlanItem[]) => round2(xs.reduce((t, i) => t + Math.abs(i.txn.amount), 0));
  const logTotal = round2(sum(log.filter((i) => !i.refund)) - sum(log.filter((i) => i.refund)));
  const howOf = (i: PlanItem) => i.txn.how;
  const nothing = !plan.items.length;
  const [allLooks, setAllLooks] = useState(false);
  return (
    <Sheet title="Ready to import" eyebrow={plan.from && plan.to ? fmtRange(parseISOToMs(plan.from), parseISOToMs(plan.to)) : 'Bank import'} onClose={onClose}
      footer={<><button type="button" className="btn ghost" onClick={onBack}>Back</button><button type="button" className="btn" disabled={nothing} onClick={onImport}>{nothing ? 'Nothing new' : `Import ${plan.items.length}`}</button></>}>
      {pdf && (
        pdf.checked > 0 && pdf.matched === pdf.checked
          ? <Note tone="ok">Read {parsed.txns.length} transactions from your {pdf.bank ? `${pdf.bank} ` : ''}statement{pdf.accounts.length > 1 ? ` (${pdf.accounts.length} accounts: ${pdf.accounts.map((a) => `…${a}`).join(', ')})` : ''}. They add up to the statement's own totals.</Note>
          : pdf.checked > 0
            ? <Note tone="warn">Read {parsed.txns.length} transactions, but {pdf.checked - pdf.matched} of the statement's totals don't match what was read, so a line may have been missed or misread. Look over the list before importing.</Note>
            : <Note tone="info">Read {parsed.txns.length} transactions from this PDF. It has no totals to check them against, so look over the list before importing.</Note>
      )}
      {nothing ? <Note tone="ok">Everything in this file is already in the app.</Note> : (
        <section className="card bi-summary">
          <div className="bi-stats">
            <div className="bi-stat">
              <span className="bi-stat-label">Spending</span>
              <span className="bi-stat-value">{fmtMoney(round2(sum(buys) - sum(refunds)))}</span>
              <span className="bi-stat-sub">{plural(buys.length, 'purchase')}{refunds.length ? ` · ${fmtMoney(sum(refunds))} back in ${plural(refunds.length, 'refund')}` : ''}</span>
            </div>
            <div className={`bi-stat${review.length ? ' attention' : ''}`}>
              <span className="bi-stat-label">Need a look</span>
              <span className="bi-stat-value">{review.length}</span>
              <span className="bi-stat-sub">{review.length ? "You'll pick right after importing" : 'Nothing to check'}</span>
            </div>
          </div>
          {skip.length > 0 && <p className="bi-note">{plural(skip.length, 'transaction')} not counted as spending: {skipSummary(skip, howOf)}.</p>}
        </section>
      )}
      {review.length > 0 && (
        <section className="card flush bi-group">
          <div className="bi-head"><span className="bi-title">Needs a look</span><span className="bi-count">{review.length}</span></div>
          <div className="list">{(allLooks ? review : review.slice(0, FIRST_LOOKS)).map((i) => <TxnLine key={i.txn.id} item={i} sub={attentionReason(data, i)} />)}</div>
          {review.length > FIRST_LOOKS && (
            <button type="button" className="link-btn pad" onClick={() => setAllLooks((v) => !v)}>{allLooks ? 'Show fewer' : `Show ${review.length - FIRST_LOOKS} more`}</button>
          )}
        </section>
      )}
      {byBudget.size > 0 && (
        <details className="disclosure card flush bi-group" open>
          <summary className="bi-head"><span className="bi-sum"><span className="bi-title">Filed into budgets</span><span className="bi-sub">{plural(log.length, 'transaction')} · {fmtMoney(logTotal)}</span></span><IconChevronDown /></summary>
          <div className="list">
            {[...byBudget.entries()].map(([id, g]) => (
              <div key={id} className="row no-lead">
                <span className="main-col"><span className="title">{displayName(data, id)}</span><span className="sub">{storesLine(g.items)}</span></span>
                <span className="trail"><Amount value={g.total} /><span className="sub">{countText(g.items)}</span></span>
              </div>
            ))}
          </div>
        </details>
      )}
      {ruled.length > 0 && (
        <details className="disclosure card flush bi-group" open>
          <summary className="bi-head"><span className="bi-sum"><span className="bi-title">Filed by your amount rules</span><span className="bi-sub">{plural(ruled.length, 'purchase')} · change one here if needed</span></span><IconChevronDown /></summary>
          <div className="list">
            {ruled.map((i) => {
              const h = i.amountRule!;
              const note = i.overridden ? 'changed by you' : i.action === 'review' ? `needs a look (rule says ${displayName(data, h.extraId)})` : `${h.rule.name} ${sideText(h.rule, h.side)}`;
              return (
                <div key={i.txn.id} className="row no-lead ruled-row">
                  <span className="main-col">
                    <span className="title">{i.txn.merchant}</span>
                    <span className="sub">{fmtShort(parseISOToMs(i.txn.date))} · {fmtMoney(Math.abs(i.txn.amount))}{i.refund ? ' refund' : ''} · {note}</span>
                  </span>
                  <span className="trail"><Select value={i.action === 'review' ? 'review' : i.extraId!} options={choices} onChange={(v) => onOverride(i.txn.id, v)} /></span>
                </div>
              );
            })}
          </div>
          <p className="sub pad">Change one here and only that purchase changes; your rule stays the same.</p>
        </details>
      )}
      {match.length > 0 && (
        <details className="disclosure card flush bi-group">
          <summary className="bi-head"><span className="bi-sum"><span className="bi-title">Already logged by you</span><span className="bi-sub">{plural(match.length, 'purchase')} · linked to your logs, not added again</span></span><IconChevronDown /></summary>
          <div className="list">{match.map((i) => <TxnLine key={i.txn.id} item={i} right={<Chip tone="good">Matched</Chip>} />)}</div>
        </details>
      )}
      {skip.length > 0 && (
        <details className="disclosure card flush bi-group">
          <summary className="bi-head"><span className="bi-sum"><span className="bi-title">Not spending <span className="bi-count">{skip.length}</span></span><span className="bi-sub">{skipSummary(skip, howOf)}</span></span><IconChevronDown /></summary>
          {groupSkipped(skip, howOf).map(({ group, items }) => (
            <div key={group.key} className="bi-skip-group">
              <div className="bi-group-head"><span>{group.title}</span><span>{items.length}</span></div>
              <div className="list">{items.map((i) => <TxnLine key={i.txn.id} item={i} neutral sub={group.key === 'bill' ? skipReason(i.txn.how) : undefined} />)}</div>
            </div>
          ))}
          <p className="sub pad">None of these change your spending, income or bills. If one is spending, mark it in To review after importing.</p>
        </details>
      )}
      {(plan.alreadyImported > 0 || plan.pending > 0) && (
        <p className="sub bi-foot">
          {plan.alreadyImported > 0 ? `${plural(plan.alreadyImported, 'transaction')} already imported before, left out. ` : ''}
          {plan.pending > 0 ? `${plural(plan.pending, 'pending charge')} left out until ${plan.pending === 1 ? 'it posts' : 'they post'} (holds and tips can still change).` : ''}
        </p>
      )}
    </Sheet>
  );
}

function countText(items: PlanItem[]): string {
  const refunds = items.filter((i) => i.refund).length, buys = items.length - refunds;
  return [buys ? `${buys} purchase${buys === 1 ? '' : 's'}` : '', refunds ? `${refunds} refund${refunds === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
}

/** One transaction: store, date, why, and the amount (money in isn't tinted when it isn't a refund, like a transfer). */
function TxnLine({ item, right, sub, neutral }: { item: PlanItem; right?: React.ReactNode; sub?: string; neutral?: boolean }) {
  const money = item.txn.amount > 0;
  return (
    <div className="row no-lead">
      <span className="main-col"><span className="title">{item.txn.merchant}</span><span className="sub">{fmtShort(parseISOToMs(item.txn.date))}{sub ? ` · ${sub}` : ''}</span></span>
      <span className="trail">{right ?? <Amount value={money ? Math.abs(item.txn.amount) : -Math.abs(item.txn.amount)} signed tone={money && !neutral ? 'pos' : undefined} />}</span>
    </div>
  );
}

quickActions.bankImport = openBankImport;
