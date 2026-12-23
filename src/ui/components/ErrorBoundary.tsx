import { Component, type ReactNode } from 'react';
import { backupFileName, makeBackupText, saveTextFile } from '../../data/backup';
import { useStore } from '../../state/store';

/** Shown in place of a screen that stopped working, with a way to save the data and get back. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { console.error(error); }
  render() {
    if (!this.state.failed) return this.props.children;
    const s = useStore.getState();
    return (
      <div className="page page-narrow crash">
        <section className="card" role="alert">
          <h1 className="page-title">This screen stopped working</h1>
          <p className="sub body">Your data is still saved. Reload the app, or save a backup first to be safe.</p>
          <button type="button" className="btn block" onClick={() => { window.location.hash = '#/'; window.location.reload(); }}>Reload the app</button>
          {s.hydrated && !s.unreadable && (
            <button type="button" className="btn ghost block" onClick={() => void saveTextFile(makeBackupText(s.data), backupFileName(s.today)).catch(() => undefined)}>Save a backup</button>
          )}
        </section>
      </div>
    );
  }
}
