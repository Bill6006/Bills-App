import { dismissToast, useToasts } from '../../state/toast';
import { IconClose } from '../icons';

export function ToastHost() {
  const toasts = useToasts((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div className="toast" key={t.id}>
          <span>{t.text}</span>
          {t.action && (
            <button
              type="button"
              onClick={() => {
                dismissToast(t.id);
                t.action!.run();
              }}
            >
              {t.action.label}
            </button>
          )}
          {t.duration === 0 && <button type="button" className="toast-close" aria-label="Close" onClick={() => dismissToast(t.id)}><IconClose /></button>}
        </div>
      ))}
    </div>
  );
}
