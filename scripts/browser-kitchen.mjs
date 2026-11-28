// Real-browser run of the kitchen board (docs/kitchen-display-plan.md step 5) against the Docker stack on :8080, with
// installed Edge, at 1024x768, 820x1180 and 1920x1080. Two real pages in one run: a waiter's till and a kitchen tablet
// enrolled to K1. The waiter sends a table's order; the board shows it without a manual sync; the kitchen starts a line;
// the waiter lowers a sent quantity and notes a sent line, which flash on the board until tapped; Bump makes the counter
// show Ready; Recall takes it back; a voided order's sent food shows CANCELLED until cleared. Then ten tickets must fit
// without scrolling, no price is shown, and the NOT CONNECTED bar appears with the network cut.
// Usage: node scripts/browser-kitchen.mjs   (stack up on `up:fresh:test`). Writes .validation/browser-kitchen.log and
// screenshots. Dev data only: tenant A, staff PIN from scripts/seed-test.ts.
import http from 'node:http';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../apps/counter/package.json', import.meta.url));
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:8080';
const PIN = '482913';
const TENANT_A = '00000000-0000-4000-8000-00000000000a';
const OUTLET = 'School 1 Canteen';
const out = '.validation';
fs.mkdirSync(`${out}/screens`, { recursive: true });
const results = [];
const log = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); const l = `${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`; log.push(l); console.log(l); };

function api(method, path, body, auth) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ host: 'localhost', port: 8080, path: '/api' + path, method, headers: { host: 'tenant-a.localhost', 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) } },
      (res) => { let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => { try { resolve({ status: res.statusCode, json: s ? JSON.parse(s) : null }); } catch { resolve({ status: res.statusCode, json: null }); } }); });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
function sql(q) {
  const s = `BEGIN; SELECT set_config('app.tenant_id','${TENANT_A}',true); SELECT 'R|'||concat_ws('|', ${q}; COMMIT;`;
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'pos_owner', '-d', 'pos', '-tA', '-c', s]).toString()
    .split('\n').filter((l) => l.startsWith('R|')).map((l) => l.slice(2).split('|'));
}
async function until(f, ms = 12000, every = 200) {
  const end = Date.now() + ms; let v;
  for (;;) { try { v = await f(); } catch { v = undefined; } if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, every)); }
}

const mgr = `Bearer ${(await api('POST', '/login', { email: 'a1@example.test', password: 'dev-password-123' })).json.token}`;
const [[outletId, tillId, kitchenCounterId]] = sql(
  `o.id, (SELECT id FROM counter WHERE outlet_id=o.id AND code='C1'), (SELECT id FROM counter WHERE outlet_id=o.id AND code='K1')) FROM outlet o WHERE o.name='${OUTLET}'`);
const [[cookId, waiterId, teaId]] = sql(`(SELECT id FROM app_user WHERE name='${OUTLET} kitchen'), (SELECT id FROM app_user WHERE name='${OUTLET} waiter'), (SELECT id FROM item WHERE name='Tea'))`);
const code = async (counterId) => (await api('POST', '/enrolment-codes', { outletId, counterId }, mgr)).json.code;
const enrolDevice = async (counterId) => ({ cred: (await api('POST', '/enrol', { code: await code(counterId) })).json.credential, seq: 0 });
const pushAs = async (dev, payloads) => {
  const events = payloads.map((payload) => ({ eventId: crypto.randomUUID(), seq: ++dev.seq, createdAt: new Date().toISOString(), payload }));
  const r = await api('POST', '/sync/push', { events }, `Device ${dev.cred}`);
  return r.status === 200 && r.json.results.every((x) => x.status === 'applied');
};
// Helpers outside the browser: a till that sends tickets in bulk, and a kitchen that clears what a run leaves behind.
const till = await enrolDevice(tillId);
const sweeper = await enrolDevice(kitchenCounterId);
async function clearBoard() {
  const left = sql(`s.order_root_id, l.line_id) FROM sale_line l JOIN sale s ON s.id=l.sale_id JOIN order_visit v ON v.root_id=s.order_root_id
    WHERE v.outlet_id='${outletId}' AND l.fired_round IS NOT NULL AND l.ready_at IS NULL AND l.served_at IS NULL`);
  const at = new Date().toISOString();
  if (left.length) await pushAs(sweeper, left.map(([root, id]) => ({ type: 'kitchen.line_ready', schemaVersion: 3, saleId: root, lineId: id, by: cookId, at })));
}
async function bulkTickets(n) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const events = [];
  for (let i = 0; i < n; i++) {
    const tableCode = `B${Date.now().toString(36).slice(-4)}${i}`;
    const tableId = (await api('POST', `/outlets/${outletId}/tables`, { code: tableCode }, mgr)).json.id;
    const saleId = crypto.randomUUID(), lineId = crypto.randomUUID(), at = new Date(Date.now() - (n - i) * 1000).toISOString();
    events.push({ type: 'order.opened', schemaVersion: 3, saleId, tableId, createdBy: waiterId, businessDate: today, createdAtDevice: at, menuVersion: 1 },
      { type: 'order.line_added', schemaVersion: 3, saleId, lineId, itemId: teaId, name: 'Tea', unitPaise: 900, gstRateBp: 500, qty: 1 + (i % 3), ...(i % 2 ? { note: 'Less sugar' } : {}), by: waiterId, at },
      { type: 'order.fired', schemaVersion: 3, saleId, round: 1, lines: [{ lineId, qty: 1 + (i % 3), note: i % 2 ? 'Less sugar' : null }], by: waiterId, at });
  }
  return pushAs(till, events);
}

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const errors = [];

async function signIn(page, who) {
  const tile = page.locator('[data-testid^="staff-"]').filter({ hasText: new RegExp(`${OUTLET} ${who}(?! 2)`, 'i') }).first();
  await tile.waitFor({ timeout: 15000 });
  await tile.click();
  for (const d of PIN) await page.getByTestId(`key-${d}`).click();
  await page.getByTestId('pin-go').click();
}
async function tablet(name, counterId, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript(() => { window.print = () => {}; });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name} ${width}: ${e}`));
  await page.goto(BASE);
  await page.getByTestId('enrol-code').fill(await code(counterId)); await page.getByTestId('enrol-go').click();
  const T = (id) => page.getByTestId(id);
  return {
    ctx, page, T,
    noSideScroll: () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    shot: (n) => page.screenshot({ path: `${out}/screens/kitchen-${name}-${width}x${height}-${n}.png` }),
  };
}

async function run(width, height) {
  const tag = `${width}x${height}`;
  await clearBoard();
  const tableCode = `KB${width}`;
  await api('POST', `/outlets/${outletId}/tables`, { code: tableCode }, mgr);

  const k = await tablet('board', kitchenCounterId, width, height);
  await signIn(k.page, 'kitchen');
  await k.T('kds-recall').waitFor({ timeout: 15000 });
  check(`${tag}: a kitchen tablet opens the board, not the till`, (await k.T('tab-sell').count()) === 0 && /Kitchen K1/.test(await k.page.locator('header').innerText()));
  check(`${tag}: an empty board says so`, await k.T('kds-empty').isVisible());

  const w = await tablet('waiter', tillId, width, height);
  await signIn(w.page, 'waiter');
  await w.T(`table-${tableCode}`).waitFor({ timeout: 15000 });
  await w.T(`table-${tableCode}`).click();
  await w.T('item-Tea').click(); await w.T('item-Tea').click(); await w.T('item-Samosa').click();
  // Quick taps on a free table: one order, not a second one opened while the first was being saved (phase 12 bug, fixed here).
  check(`${tag}: quick taps on a free table make one order of 2 teas and a samosa`, await until(async () => (await w.T('qty-Tea').innerText()) === '2' && (await w.T('qty-Samosa').isVisible())) === true
    && await until(async () => { await w.T('sync-now').click(); return sql(`count(*)) FROM sale s JOIN dining_table d ON d.id=s.table_id WHERE d.code='${tableCode}' AND s.status='open'`)[0][0] === '1'; }) === true);
  await w.T('send-kitchen').click();

  const ticket = k.T(`ticket-${tableCode}-1`);
  check(`${tag}: the ticket appears on the board without a manual sync`, await until(() => ticket.isVisible(), 15000) === true);
  const lineText = async (n) => (await ticket.getByTestId(`kline-${n}`).innerText()).replace(/\s+/g, ' ');
  check(`${tag}: lines with quantities, fresh age, no prices`, /^2× Tea/.test(await lineText('Tea')) && /^1× Samosa/.test(await lineText('Samosa'))
    && (await ticket.getAttribute('data-age')) === 'fresh' && (await ticket.getByTestId('ticket-age').innerText()) === '0 min'
    && !(await k.page.locator('main').innerText()).includes('₹'));
  await ticket.getByTestId('kline-Tea').click();
  check(`${tag}: a tap starts the tea`, await until(async () => (await ticket.getByTestId('kline-Tea').getAttribute('data-stage')) === 'cooking') === true);
  check(`${tag}: the server holds it started`, !!(await until(() => sql(`count(*)) FROM sale_line WHERE line_id IN (SELECT (payload->>'lineId')::uuid FROM sync_event WHERE type='kitchen.line_started') AND started_at IS NOT NULL`)[0][0] !== '0')));

  // The waiter lowers the sent tea and notes the sent samosa: both flash on the board until the kitchen taps them.
  await w.page.getByRole('button', { name: 'less Tea' }).click();
  await w.T('note-Samosa').click();
  await w.T('note-text').fill('No onion');
  await w.T('note-save').click();
  const flashing = (n) => ticket.getByTestId(`kline-${n}`).evaluate((el) => el.classList.contains('flash'));
  check(`${tag}: CHANGED −1 flashes on the tea`, await until(async () => (await flashing('Tea')) && /CHANGED −1/.test(await lineText('Tea')), 15000) === true, await lineText('Tea').catch(() => ''));
  check(`${tag}: NOTE CHANGED flashes on the samosa, with the note in bold`, await until(async () => (await flashing('Samosa')) && /NOTE CHANGED/.test(await lineText('Samosa'))
    && (await ticket.getByTestId('kline-Samosa').getByTestId('kline-note').innerText()) === 'No onion', 15000) === true);
  await k.shot('flash');
  await ticket.getByTestId('kline-Tea').click();
  check(`${tag}: a tap acknowledges the change and leaves the tea cooking`, await until(async () => !(await flashing('Tea'))) === true
    && (await ticket.getByTestId('kline-Tea').getAttribute('data-stage')) === 'cooking' && (await flashing('Samosa')));
  check(`${tag}: lines and Bump are 44px or taller; no side scroll`,
    (await ticket.getByTestId('kline-Tea').evaluate((el) => el.offsetHeight >= 44)) && (await ticket.getByTestId('bump').evaluate((el) => el.offsetHeight >= 44)) && (await k.noSideScroll()));

  // Bump: the counter shows Ready by itself. Recall: it goes back.
  await ticket.getByTestId('bump').click();
  check(`${tag}: Bump takes the ticket off the board into Recall`, await until(async () => !(await ticket.isVisible()) && (await k.T(`recall-${tableCode}-1`).isVisible())) === true);
  check(`${tag}: the counter shows Ready`, await until(() => w.T('ready-badge').isVisible(), 15000) === true);
  await k.T(`recall-${tableCode}-1`).click();
  check(`${tag}: Recall puts the ticket back`, await until(() => ticket.isVisible()) === true);
  check(`${tag}: and the counter's Ready goes`, await until(async () => !(await w.T('ready-badge').isVisible()), 15000) === true);
  await ticket.getByTestId('bump').click();
  check(`${tag}: bumped again, Ready again; the waiter hands it over`, await until(() => w.T('ready-badge').isVisible(), 15000) === true);
  await w.T('serve').click();

  // Round 2, then the order is voided: the food already asked for shows CANCELLED until the kitchen clears it.
  await w.T('item-Tea').click();
  await w.T('send-kitchen').click();
  const r2 = k.T(`ticket-${tableCode}-2`);
  check(`${tag}: round 2 is its own ticket`, await until(() => r2.isVisible(), 15000) === true && /Round 2/.test(await r2.innerText()));
  await w.T('void-order').click(); await w.T('void-reason').fill('browser run'); await w.T('void-go').click();
  check(`${tag}: voided after the send: CANCELLED, flashing`, await until(async () => /CANCELLED/.test((await r2.getByTestId('kline-Tea').innerText())) && await r2.getByTestId('kline-Tea').evaluate((el) => el.classList.contains('flash')), 15000) === true);
  await k.shot('cancelled');
  check(`${tag}: a Round 2 header keeps "0 min" whole`, await r2.getByTestId('ticket-age').evaluate((x) => x.getClientRects().length === 1 && x.offsetHeight < 40));
  await r2.getByTestId('kline-Tea').click();
  check(`${tag}: one tap clears it, recorded as ready on the server (waste)`, await until(async () => !(await r2.isVisible())) === true
    && !!(await until(() => sql(`count(*)) FROM sale_line l JOIN sale s ON s.id=l.sale_id WHERE s.status='void' AND l.fired_round=2 AND l.ready_at IS NOT NULL`)[0][0] !== '0')));
  check(`${tag}: a cleared cancellation is not offered in Recall`, (await k.T(`recall-${tableCode}-2`).count()) === 0);
  await w.ctx.close();

  // Ten tickets fit on the screen with no scrolling; ages are on each.
  check(`${tag}: ten tickets sent by a till are applied`, await bulkTickets(10));
  check(`${tag}: all ten show, each with its new table's code`, await until(async () => (await k.page.locator('[data-testid^="ticket-B"][data-age]').count()) === 10, 15000) === true,
    `${await k.page.locator('[data-testid^="ticket-"][data-age]').count()} tickets`);
  check(`${tag}: a note sent with its line shows in bold, not as changed`, (await k.page.locator('[data-testid^="ticket-B"] [data-testid="kline-note"]').count()) === 5
    && (await k.page.locator('[data-testid^="ticket-B"] [data-testid="kline-change"]').count()) === 0);
  check(`${tag}: ticket headers stay on one line or wrap whole words (age never split)`,
    await k.page.locator('[data-testid="ticket-age"]').evaluateAll((xs) => xs.every((x) => x.getClientRects().length === 1 && x.offsetHeight < 40)));
  const fits = await k.page.locator('.kds-grid').evaluate((g) => g.scrollHeight <= g.clientHeight + 1);
  if (width >= 1000 && height < width) check(`${tag}: ten tickets without scrolling (landscape)`, fits);
  else check(`${tag}: portrait: the board scrolls up and down only`, await k.noSideScroll(), fits ? 'fits' : 'scrolls');
  await k.shot('ten');

  // The network goes: the loud bar. It comes back: the bar goes.
  await k.ctx.setOffline(true);
  check(`${tag}: NOT CONNECTED bar with the network cut`, await until(() => k.T('kds-offline').isVisible(), 15000) === true);
  await k.shot('offline');
  await k.ctx.setOffline(false);
  check(`${tag}: the bar goes when it is back`, await until(async () => !(await k.T('kds-offline').isVisible()), 20000) === true);
  await k.ctx.close();
}

try {
  await api('PUT', `/outlets/${outletId}/table-mode`, { mode: 'map' }, mgr);
  for (const [wd, ht] of [[1024, 768], [820, 1180], [1920, 1080]]) await run(wd, ht);
} catch (e) {
  check('run finished', false, String(e?.stack ?? e));
} finally {
  await clearBoard().catch(() => {});
  await api('PUT', `/outlets/${outletId}/table-mode`, { mode: 'default' }, mgr);
  await browser.close();
}
check('no page errors', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok).length;
const summary = `${results.length - failed}/${results.length} checks passed`;
console.log(summary);
fs.writeFileSync(`${out}/browser-kitchen.log`, [...log, summary].join('\n') + '\n');
process.exit(failed ? 1 : 0);
