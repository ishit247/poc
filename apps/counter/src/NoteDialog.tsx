import { useState } from 'react';
import { lineNote, LINE_NOTE_MAX } from '@pos/shared';
import { useT } from './i18n.ts';

/** The note as its comma-separated parts, so a quick pick can be tapped on and off ("No onion, Less oil"). */
const parts = (note: string) => note.split(',').map((x) => x.trim()).filter(Boolean);

/**
 * The kitchen note on one order line (docs/kitchen-display-plan.md rule 6): the manager's quick picks (Settings), toggled
 * on and off, or typed text. `onSave('')` clears it. Nothing is offered that the store (`noteLine`, `lineNote`) refuses.
 */
export function NoteDialog({ name, current, picks, onSave, onCancel }: {
  name: string; current: string | null; picks: readonly string[]; onSave: (note: string) => Promise<void>; onCancel: () => void;
}) {
  const t = useT();
  const [note, setNote] = useState(current ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const has = (p: string) => parts(note).some((x) => x.toLowerCase() === p.toLowerCase());
  const toggle = (p: string) => {
    setError('');
    setNote(has(p) ? parts(note).filter((x) => x.toLowerCase() !== p.toLowerCase()).join(', ') : [...parts(note), p].join(', '));
  };
  const valid = lineNote.safeParse(note).success;
  const why = !valid ? t('Keep the note to {n} letters of plain text.', { n: LINE_NOTE_MAX }) : note.trim() === (current ?? '') ? t('Nothing changed') : undefined;
  const run = async (n: string) => {
    setError(''); setBusy(true);
    try { await onSave(n); } catch (e) { setError(e instanceof Error ? e.message : t('Not allowed.')); setBusy(false); }
  };
  return (
    <div className="overlay" role="dialog" aria-label={t('Kitchen note')}>
      <div className="dialog pay">
        <h2>{t('Kitchen note')} · {name}</h2>
        {picks.length > 0 && (
          <div className="reason-picks">
            {picks.map((p) => (
              <button key={p} type="button" data-testid="note-pick" className={has(p) ? 'active' : ''} aria-pressed={has(p)} onClick={() => toggle(p)}>{p}</button>
            ))}
          </div>
        )}
        <input data-testid="note-text" aria-label={t('Kitchen note')} value={note} maxLength={LINE_NOTE_MAX} autoComplete="off"
          placeholder={t('Pick above or type, e.g. no onion')} onChange={(e) => { setNote(e.target.value); setError(''); }} />
        <p className="muted" style={{ margin: 0 }}>{t('Shown to the kitchen, not printed on the bill.')}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button data-testid="note-clear" onClick={() => void run('')} disabled={busy || !current} title={!current ? t('This line has no note.') : undefined}>{t('Remove note')}</button>
          <span className="spacer" />
          <button data-testid="note-cancel" onClick={onCancel} disabled={busy}>{t('Cancel')}</button>
          <button data-testid="note-save" className="primary" onClick={() => void run(note)} disabled={busy || !!why} title={why}>{t('Save')}</button>
        </div>
      </div>
    </div>
  );
}
