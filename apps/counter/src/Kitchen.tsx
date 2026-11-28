// The kitchen board (phase 13 step 5, docs/kitchen-display-plan.md): what a tablet enrolled to a kitchen counter shows.
// Online only, and it says so loudly when it is not (Q-K3). No prices anywhere. The store is kitchen.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { KITCHEN_LATE_MIN } from '@pos/shared';
import { db, type DeviceInfo } from './db.ts';
import { loadMenu, type MenuView } from './menu.ts';
import { pull, pullOrders, push, watchOrders } from './sync.ts';
import { tables, type LocalTable } from './order.ts';
import { board, bumpTicket, recallTicket, tapLine, type BoardLine, type Ticket } from './kitchen.ts';
import type { Actor } from './sale.ts';
import { PinScreen } from './PinScreen.tsx';
import { MoreMenu } from './MoreMenu.tsx';
import { chime } from './chime.ts';
import { getKitchenSound, setKitchenSound } from './prefs.ts';
import { useT } from './i18n.ts';

/** Ticket age colours, in minutes from the send (plan default 5 and 10; no manager setting until a kitchen asks for one). */
const WARN_MIN = 5;
const LATE_MIN = KITCHEN_LATE_MIN;
/** The board's clock: ages and the recall window move on this often. */
const TICK_MS = 10_000;
/** A pull now and then even while the stream is up, in case a nudge was lost. */
const POLL_MS = 30_000;

function useLive<T>(query: () => Promise<T>, initial: T, deps: unknown[]): T {
  const [v, setV] = useState(initial);
  useEffect(() => {
    const sub = liveQuery(query).subscribe({ next: setV, error: (e) => console.error(e) });
    return () => sub.unsubscribe();
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return v;
}

export function KitchenApp({ device }: { device: DeviceInfo }) {
  const t = useT();
  const [menu, setMenu] = useState<MenuView | null>(null);
  const [actor, setActor] = useState<Actor | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [live, setLive] = useState<boolean | null>(null); // the change stream; null until it first answers
  const [sound, setSound] = useState(getKitchenSound);
  const pending = useLive(() => db.outbox.filter((r) => !r.rejected).count(), 0, []);
  const parked = useLive(() => db.outbox.filter((r) => !!r.rejected).count(), 0, []);

  const running = useRef<Promise<void> | null>(null);
  const sync = useCallback((): Promise<void> => {
    running.current ??= (async () => {
      try { await push(device); } catch { /* retried; the count in the header says what is waiting */ }
      try {
        await pull(device);
        await pullOrders(device);
        setOnline(navigator.onLine);
      } catch {
        setOnline(false);
      }
      setMenu(await loadMenu());
    })().finally(() => { running.current = null; });
    return running.current;
  }, [device]);

  // A bump or a tap is in the outbox: send it at once, so the counter sees Ready within a second or two.
  useEffect(() => {
    if (pending === 0 || !navigator.onLine) return;
    const h = setTimeout(() => { void sync(); }, 300);
    return () => clearTimeout(h);
  }, [pending, sync]);
  useEffect(() => watchOrders(device, setLive), [device]);
  useEffect(() => {
    void loadMenu().then(setMenu);
    void sync();
    const on = () => { setOnline(true); void sync(); };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    const h = setInterval(() => { if (navigator.onLine) void sync(); }, POLL_MS);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); clearInterval(h); };
  }, [sync]);

  const down = !online || live === false;
  // The bar is the warning that matters; the sound is for a kitchen that is not looking at the screen.
  const wasDown = useRef(false);
  useEffect(() => {
    if (down && !wasDown.current && sound) chime([440, 330]);
    wasDown.current = down;
  }, [down, sound]);

  if (!menu) return <main className="center">{t('Loading…')}</main>;
  const toggleSound = () => { setKitchenSound(!sound); setSound(!sound); };
  return (
    <div className="shell">
      <header>
        <strong>{device.outletName}</strong> <span className="muted">· {t('Kitchen')} {device.counterCode}</span>
        <span className="spacer" />
        <span data-testid="sync-status" className={down ? 'warn' : 'ok'} aria-label={down ? t('Offline') : t('Online')} title={down ? t('Offline') : t('Online')}>●</span>
        <span data-testid="pending" className="muted" title={t('Taps waiting to reach the server')}>{pending}</span>
        <button data-testid="kds-sound" className="iconbtn" aria-pressed={sound} aria-label={sound ? t('Sound on') : t('Sound off')} title={sound ? t('Sound on') : t('Sound off')} onClick={toggleSound}>{sound ? '🔔' : '🔕'}</button>
        <button data-testid="sync-now" className="iconbtn" aria-label={t('Sync now')} title={t('Sync now')} onClick={() => void sync()}>⟳</button>
        <MoreMenu actor={actor ?? undefined} onSignOut={actor ? () => setActor(null) : undefined} />
      </header>
      {down && <div data-testid="kds-offline" className="kds-down" role="alert">{t('NOT CONNECTED — new orders will not appear. Check the internet.')}</div>}
      {parked > 0 && <div data-testid="parked" className="banner" role="alert">{t(parked === 1 ? '{n} record was not accepted by the server. Tell your manager; do not clear this tablet.' : '{n} records were not accepted by the server. Tell your manager; do not clear this tablet.', { n: parked })}</div>}
      {actor ? <Board device={device} actor={actor} menu={menu} sound={sound} onMissing={() => void sync()} /> : <PinScreen staff={menu.staff} onSignedIn={setActor} />}
    </div>
  );
}

const ageMin = (firedAt: string, now: number) => Math.max(0, Math.floor((now - Date.parse(firedAt)) / 60_000));

/**
 * The ticket's clock: an online order with a promised time counts down to it (late once past, warned in its last
 * WARN_MIN minutes); any other ticket counts up from the send. One slot, so the header does not change shape.
 */
function clockOf(ticket: Ticket, now: number, t: ReturnType<typeof useT>): { level: 'fresh' | 'warn' | 'late'; text: string } {
  const readyBy = ticket.online?.readyBy;
  if (readyBy) {
    const left = Date.parse(readyBy) - now;
    if (left <= 0) return { level: 'late', text: t('{n} min late', { n: Math.max(1, Math.ceil(-left / 60_000)) }) };
    // Rounded, not up: a server clock a second ahead of the tablet's must not show 16 for a 15-minute promise.
    return { level: left <= WARN_MIN * 60_000 ? 'warn' : 'fresh', text: t('Due in {n} min', { n: Math.max(1, Math.round(left / 60_000)) }) };
  }
  const age = ageMin(ticket.firedAt, now);
  return { level: age >= LATE_MIN ? 'late' : age >= WARN_MIN ? 'warn' : 'fresh', text: t('{n} min', { n: age }) };
}

function Board({ device, actor, menu, sound, onMissing }: { device: DeviceInfo; actor: Actor; menu: MenuView; sound: boolean; onMissing: () => void }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const h = setInterval(() => setNow(Date.now()), TICK_MS); return () => clearInterval(h); }, []);
  const view = useLive(() => board(device, new Date(now)), null as Awaited<ReturnType<typeof board>> | null, [now]);
  const tableList = useLive(tables, [] as LocalTable[], []);
  const codeOf = useMemo(() => new Map(tableList.map((x) => [x.id, x.code])), [tableList]);
  const [error, setError] = useState('');
  const busy = useRef(false);

  // A new ticket: a chime (not for those on the board when it opened).
  const known = useRef<Set<string> | null>(null);
  const keys = useMemo(() => (view?.tickets ?? []).map((x) => x.key), [view]);
  useEffect(() => {
    if (!view) return;
    if (known.current && sound && keys.some((k) => !known.current!.has(k))) chime([660, 990, 1320]);
    known.current = new Set(keys);
  }, [keys]); // eslint-disable-line react-hooks/exhaustive-deps

  // A ticket on a table this tablet has not pulled yet (made a moment before its order): the stream only refreshes
  // orders, so fetch the rest now rather than show "?" until the next poll. Once per new set of unknown tables.
  const missing = useMemo(() => [...new Set((view?.tickets ?? []).flatMap((x) => (x.tableId && !codeOf.has(x.tableId) ? [x.tableId] : [])))].sort().join(','), [view, codeOf]);
  useEffect(() => { if (missing) onMissing(); }, [missing]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = (f: () => Promise<void>) => {
    if (busy.current) return; // one tap at a time: a double tap must not start and finish a line at once
    busy.current = true;
    setError('');
    void f().catch((e) => setError(e instanceof Error ? e.message : String(e))).finally(() => { busy.current = false; });
  };
  if (!view) return <main className="center">{t('Loading…')}</main>;
  const label = (x: Ticket) => x.online?.externalOrderId ?? ((x.tableId && codeOf.get(x.tableId)) || '?');
  return (
    <main className="kds">
      {error && <div className="banner" role="alert" data-testid="kds-error">{t(error)}</div>}
      {view.tickets.length === 0
        ? <p className="kds-empty muted" data-testid="kds-empty">{t('No orders waiting.')}</p>
        : (
          <div className="kds-grid">
            {view.tickets.map((x) => (
              <TicketCard key={x.key} ticket={x} code={label(x)} now={now} menu={menu}
                onTap={(l) => run(() => tapLine({ device, actor, rootId: x.rootId, ticket: x.key, lineId: l.lineId }))}
                onBump={() => run(() => bumpTicket({ device, actor, rootId: x.rootId, ticket: x.key }))} />
            ))}
          </div>
        )}
      <div className="kds-recall" data-testid="kds-recall">
        <span className="muted">{t('Recall')}</span>
        {view.recall.length === 0 && <span className="muted">{t('Bumped tickets can be taken back here for 2 minutes.')}</span>}
        {view.recall.map((x) => (
          <button key={x.key} data-testid={`recall-${label(x)}-${x.round}`} className="chipbtn"
            onClick={() => run(() => recallTicket({ device, actor, rootId: x.rootId, ticket: x.key }))}>⟲ {label(x)}{x.round > 1 ? ` · ${t('R{n}', { n: x.round })}` : ''}</button>
        ))}
      </div>
    </main>
  );
}

function TicketCard({ ticket, code, now, menu, onTap, onBump }: { ticket: Ticket; code: string; now: number; menu: MenuView; onTap: (l: BoardLine) => void; onBump: () => void }) {
  const t = useT();
  const { level, text } = clockOf(ticket, now, t);
  const channel = ticket.online?.channel;
  return (
    <section className={`ticket ${level}`} data-testid={`ticket-${code}-${ticket.round}`} data-age={level}>
      <header>
        {channel && <span className={`tchan ${channel}`} data-testid="ticket-channel">{channel === 'zomato' ? 'Zomato' : 'Swiggy'}</span>}
        <b className="tcode">{code}</b>
        {ticket.round > 1 && <span className="tround">{t('Round {n}', { n: ticket.round })}</span>}
        <span className="tage" data-testid="ticket-age">{text}</span>
      </header>
      <ul>
        {ticket.lines.map((l) => <LineRow key={l.lineId} line={l} diet={menu.extras[l.itemId]?.diet ?? null} onTap={() => onTap(l)} />)}
      </ul>
      <button className="primary block bump" data-testid="bump" onClick={onBump}>{t('Bump')}</button>
    </section>
  );
}

function LineRow({ line: l, diet, onTap }: { line: BoardLine; diet: string | null; onTap: () => void }) {
  const t = useT();
  const change = l.cancelled ? t('CANCELLED')
    : [l.qtyDelta !== 0 ? t('CHANGED {d}', { d: l.qtyDelta > 0 ? `+${l.qtyDelta}` : `−${-l.qtyDelta}` }) : '', l.noteChanged ? t('NOTE CHANGED') : ''].filter(Boolean).join(' · ');
  const hint = l.flashing ? (l.cancelled ? t('Tap to clear') : t('Tap to confirm'))
    : l.stage === 'sent' ? t('Tap to start') : l.stage === 'cooking' ? t('Cooking · tap when ready') : l.stage === 'ready' ? (l.recallable ? t('Ready · tap to take back') : t('Ready')) : t('Served');
  // What was sent, for a cancelled line (it has nothing left to cook); otherwise what to cook now.
  const qty = l.cancelled ? l.qty - l.qtyDelta : l.qty;
  return (
    <li>
      <button className={`kline ${l.stage}${l.flashing ? ' flash' : ''}${l.cancelled ? ' cancelled' : ''}`} data-testid={`kline-${l.name}`} data-stage={l.stage}
        aria-label={`${qty} ${l.name}${l.note ? `, ${l.note}` : ''}${change ? `, ${change}` : ''}. ${hint}`} onClick={onTap}>
        <span className="kq">{qty}×</span>
        <span className="kname">
          <span>{diet && <i className={`diet ${diet}`} aria-hidden />}{l.name}</span>
          {l.note && <b className="knote" data-testid="kline-note">{l.note}</b>}
          {change && <b className="kchange" data-testid="kline-change">{change}</b>}
          <small className="khint">{hint}</small>
        </span>
      </button>
    </li>
  );
}
