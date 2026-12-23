import { useEffect, useMemo, useState } from 'react';
import { fmtMedium } from '../../engine/dates';
import { openSheet } from '../../state/sheets';
import { forgetLeftovers, leftoversDecided, useFoundCopies, type FoundCopies } from '../../state/leftovers';
import { replaceAll, useStore } from '../../state/store';
import { toast } from '../../state/toast';
import { connectWith, fmtWhen, lookInCloud, summarizeCopy, useSync, type CopySummary } from '../../sync/sync';
import { navigate } from '../../app/router';
import { Chip, Note } from '../components/bits';
import { Sheet } from '../components/Sheet';
import { copyLine } from '../screens/plan/SyncPage';

const when = (found: FoundCopies) => (found.data?.meta.updatedAt ? ` from ${fmtMedium(Date.parse(found.data.meta.updatedAt))}` : '');

/** On Home and the welcome screen until it's been looked at. */
export function LeftoverNote() {
  const found = useFoundCopies();
  if (!found || found.seen) return null;
  return (
    <Note tone="info" action={<button type="button" className="btn sm" onClick={openLeftovers}>Compare</button>}>
      {found.data ? <><b>Found a copy of your data{when(found)}</b>, saved when this phone was full. Compare it with what's here.</>
        : <><b>Found your cloud sync connection.</b> You can see what's in your cloud copy without the password.</>}
    </Note>
  );
}

/** On Backup & import for as long as the copy is on the phone. */
export function LeftoverCard() {
  const found = useFoundCopies();
  const [sure, setSure] = useState(false);
  if (!found) return null;
  return (
    <section className="card">
      <span className="lbl">Found on this phone</span>
      <p className="sub body">{found.data ? `A copy of your data${when(found)}, saved when this phone was full.` : 'Your earlier cloud sync connection.'}</p>
      <div className="btn-row">
        <button type="button" className="btn ghost" onClick={openLeftovers}>Compare</button>
        <button type="button" className="btn ghost" onClick={() => { if (sure) { forgetLeftovers(); toast('Deleted.'); } else setSure(true); }}>{sure ? 'Tap again to delete' : 'Delete it'}</button>
      </div>
    </section>
  );
}

export const openLeftovers = () => openSheet((close) => <LeftoverSheet onClose={close} />);

type Cloud = Awaited<ReturnType<typeof lookInCloud>> | 'loading' | 'failed' | null;

function LeftoverSheet({ onClose }: { onClose: () => void }) {
  // What was found when the sheet opened, so using one of the copies doesn't change the list underneath.
  const live = useFoundCopies();
  const [found] = useState(live);
  const current = useStore((s) => s.data);
  const syncOff = useSync((s) => !s.name);
  const [cloud, setCloud] = useState<Cloud>(found?.connection ? 'loading' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (found?.connection) lookInCloud(found.connection).then(setCloud).catch(() => setCloud('failed'));
  }, [found]);

  const here = useMemo(() => summarizeCopy(current), [current]);
  const phone = useMemo(() => (found?.data ? summarizeCopy(found.data) : null), [found]);
  const seen = cloud && typeof cloud === 'object' ? cloud : null;
  if (!found) return null;
  const connection = found.connection;

  const done = () => { leftoversDecided(); onClose(); navigate('/'); };
  const usePhone = async () => {
    replaceAll(found.data!, 'Restored the copy found on this phone.');
    // Its older cloud copy was on this screen too, so this choice settles both; otherwise sync compares and asks.
    if (connection && syncOff) { setBusy(true); const r = await connectWith(connection, seen ? 'push' : 'ask'); if (!r.ok) toast(r.message); }
    done();
  };
  const useCloud = async () => {
    if (!seen || !connection) return;
    if (!syncOff) { replaceAll(seen.data, 'Restored from your earlier cloud copy.'); done(); return; }
    setBusy(true);
    const r = await connectWith(connection, 'pull');
    setBusy(false);
    if (r.ok) done(); else setError(r.message);
  };

  const all: Array<CopySummary | null> = [here, phone, seen?.summary ?? null];
  const newest = all.reduce((m, c) => (c?.lastLog && c.lastLog > m ? c.lastLog : m), '');
  const tag = (c: CopySummary) => (newest && c.lastLog === newest && all.some((x) => x && x.lastLog !== newest) ? <Chip tone="good">Newest log</Chip> : null);
  return (
    <Sheet title="Which data do you want?" onClose={onClose}
      footer={<button type="button" className="btn ghost block" disabled={busy} onClick={() => { leftoversDecided(); onClose(); }}>Keep what's on this phone now</button>}>
      <p className="sub" style={{ fontSize: 14 }}>Nothing changes until you choose, and you can undo right after.</p>
      <div className="card copy-choice">
        <div className="card-head"><span className="strong">On this phone now</span>{tag(here)}</div>
        <p className="sub body">{copyLine(here)}</p>
      </div>
      {phone && (
        <div className="card copy-choice">
          <div className="card-head"><span className="strong">Saved when the phone was full</span>{tag(phone)}</div>
          <p className="sub body">{phone.changedAt ? `Last changed ${fmtMedium(Date.parse(phone.changedAt))}. ` : ''}{copyLine(phone)}</p>
          <button type="button" className="btn" disabled={busy || cloud === 'loading'} onClick={() => void usePhone()}>Use this copy</button>
        </div>
      )}
      {connection && (
        <div className="card copy-choice">
          <div className="card-head"><span className="strong">In your cloud</span>{seen && tag(seen.summary)}</div>
          {cloud === 'loading' && <p className="sub body">Checking what it holds…</p>}
          {cloud === 'failed' && <p className="sub body">It can't be opened right now. Check your connection and try again later; it stays on Backup &amp; import.</p>}
          {seen && <p className="sub body">Saved {fmtWhen(seen.savedAt)}. {copyLine(seen.summary)}</p>}
          {seen && <button type="button" className="btn" disabled={busy} onClick={() => void useCloud()}>{busy ? 'Restoring…' : 'Use the cloud copy'}</button>}
        </div>
      )}
      {error && <Note tone="bad">{error}</Note>}
      {connection && syncOff && seen && <p className="sub">Using either of these also turns cloud sync back on ({connection.name}). Earlier cloud versions stay for 30 days.</p>}
    </Sheet>
  );
}
