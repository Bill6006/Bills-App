import { fmtShort } from '../../engine/dates';
import { fmtMoney, fmtSigned } from '../../engine/money';
import type { Impact } from '../../state/impact';
import { Note } from './bits';

/**
 * Live "what this does to Unassigned" for the coming pay periods: before → after, the change, and when a period
 * would go below zero, how much to cut and from where.
 */
export function ImpactPreview({ impact, title = 'Unassigned each pay period' }: { impact: Impact | null; title?: string }) {
  if (!impact) return null;
  const { rows, changed, shortBy, worst, suggestions } = impact;
  const covering = suggestions.filter((s) => s.covers);
  const partial = suggestions.filter((s) => !s.covers);
  return (
    <section className="impact" aria-live="polite">
      <div className="impact-head"><span className="lbl">{title}</span>{!changed && <span className="sub">No change</span>}</div>
      <div className="impact-rows">
        {rows.map((r) => (
          <div key={r.startMs} className="impact-row">
            <span className="sub impact-when">{fmtShort(r.startMs)} – {fmtShort(r.endMs)}</span>
            <span className="impact-vals">
              {changed && Math.abs(r.diff) >= 0.005 ? (
                <>
                  <span className="was">{fmtMoney(r.before)}</span>
                  <span aria-hidden="true">→</span>
                  <b className={r.after < 0 ? 'danger-t' : ''}>{fmtMoney(r.after)}</b>
                  <span className={`impact-diff ${r.diff < 0 ? 'neg' : 'pos'}`}>{fmtSigned(r.diff)}</span>
                </>
              ) : <b className={r.before < 0 ? 'danger-t' : ''}>{fmtMoney(r.before)}</b>}
            </span>
          </div>
        ))}
      </div>
      {worst && shortBy > 0 && (
        <Note tone="bad">
          <b>{fmtShort(worst.startMs)} – {fmtShort(worst.endMs)} would be {fmtMoney(shortBy)} short</b>
          {worst.before < 0 ? ` (it was already ${fmtMoney(-worst.before)} short before this change).` : '.'}{' '}
          {covering.length > 0 ? 'Any one of these makes it up:' : 'Cut that much somewhere to make it up:'}
          {covering.length > 0 && (
            <ul className="impact-fixes">
              {covering.map((s) => <li key={s.label}>{s.label}: {fmtMoney(s.amount)} less a {s.per}</li>)}
            </ul>
          )}
          {partial.length > 0 && <span className="impact-more">{covering.length ? 'Also helps, but not enough alone' : 'These help, but none covers it alone'}: {partial.map((s) => `${s.label} (up to ${fmtMoney(s.amount)} a ${s.per})`).join(', ')}.</span>}
          <span className="impact-more">Or lower or drop a bill. How much that frees depends on its due day; edit it to see.</span>
        </Note>
      )}
    </section>
  );
}
