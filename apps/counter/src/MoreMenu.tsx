import { useEffect, useRef, useState } from 'react';
import type { Actor } from './sale.ts';
import { getFont, getTheme, setFont, setTheme, type FontSize, type Theme } from './prefs.ts';
import { LANGS, setLang, useLang, useT } from './i18n.ts';

/** The ⋮ menu: who is signed in (staff or manager), text size, theme, the drawer (Shift) and, set apart in red, Sign out. Closes on any tap outside it. */
export function MoreMenu({ actor, manager, onShift, onSignOut, onManager }: { actor?: Actor; manager?: { name: string; signedIn: boolean }; onShift?: () => void; onSignOut?: () => void; onManager?: () => void }) {
  const t = useT();
  const lang = useLang();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [font, setFontState] = useState<FontSize>(getFont);
  const [theme, setThemeState] = useState<Theme>(getTheme);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const who = actor ? { name: actor.name, role: actor.role } : manager?.signedIn ? { name: manager.name || t('Manager'), role: 'manager' } : null;
  return (
    <div className="more" ref={ref}>
      <button data-testid="more-menu" className="iconbtn" aria-label={t('More')} aria-expanded={open} onClick={() => setOpen(!open)}>⋮</button>
      {open && (
        <div className="popmenu" role="menu">
          {who && <div className="profile" data-testid="who"><span className="avatar">{who.name.charAt(0).toUpperCase()}</span><span style={{ display: 'flex', flexDirection: 'column' }}><b>{who.name}</b><small>{t(who.role)}</small></span></div>}
          {who && <hr className="sep" />}
          <div className="prefrow"><span>{t('Text')}</span>
            <div className="seg">
              {(['s', 'm', 'l'] as const).map((f) => <button key={f} data-testid={`font-${f}`} className={font === f ? 'active' : ''} aria-pressed={font === f} onClick={() => { setFont(f); setFontState(f); }}>{f.toUpperCase()}</button>)}
            </div>
          </div>
          <div className="prefrow"><span>{t('Theme')}</span>
            <div className="seg">
              {([['dark', 'D'], ['light', 'L']] as const).map(([th, label]) => <button key={th} data-testid={`theme-${th}`} className={theme === th ? 'active' : ''} aria-pressed={theme === th} aria-label={t(`${th} theme`)} onClick={() => { setTheme(th); setThemeState(th); }}>{label}</button>)}
            </div>
          </div>
          <div className="prefrow"><span>{t('Language')}</span>
            <div className="seg">
              {LANGS.map((l) => <button key={l.code} data-testid={`lang-${l.code}`} lang={l.code} className={lang === l.code ? 'active' : ''} aria-pressed={lang === l.code} onClick={() => setLang(l.code)}>{l.label}</button>)}
            </div>
          </div>
          {(onShift || onManager) && <hr className="sep" />}
          {onShift && <button role="menuitem" data-testid="tab-shift" onClick={() => { setOpen(false); onShift(); }}>{t('Shift')}</button>}
          {onManager && <button role="menuitem" data-testid="mgr-open" onClick={() => { setOpen(false); onManager(); }}>{t('Manager tools')}</button>}
          {onSignOut && <hr className="sep" />}
          {onSignOut && <button role="menuitem" className="danger" data-testid={manager ? 'mgr-exit' : 'sign-out'} onClick={() => { setOpen(false); onSignOut(); }}>{t('Sign out')}</button>}
        </div>
      )}
    </div>
  );
}
