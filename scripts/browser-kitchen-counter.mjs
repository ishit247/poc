// Real-browser run of the kitchen's counter side (docs/kitchen-display-plan.md step 4) against the Docker stack on :8080,
// with installed Edge, at 1024x768 and 820x1180. A cashier in a cafe (default table) sends a draft cart to the kitchen,
// notes a line from the manager's quick picks, adds the same item again (a separate, unnoted line) and sends round 2; a
// real kitchen device then marks both lines ready through /sync/push, the counter shows Ready and marks them served.
// A waiter at a restaurant table (map mode) sends from the table, with Send as the big button. The board itself is step 5.
// Usage: node scripts/browser-kitchen-counter.mjs   (stack up on `up:fresh:test`). Writes .validation/browser-kitchen-counter.log
// and screenshots. Dev data only: tenant A, staff PIN from scripts/seed-test.ts.
import http from 'node:http';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../apps/counter/package.json', import.meta.url));
const { chromium } = require('playwright-core');

const BASE = 'http://localhost:8080';
const PIN = '482913';
const TENANT_A = '00000000-0000-4000-8000-00000000000a';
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

const mgrToken = (await api('POST', '/login', { email: 'a1@example.test', password: 'dev-password-123' })).json.token;
const mgr = `Bearer ${mgrToken}`;
const [[outletId, tillId, kitchenCounterId]] = sql(
  "o.id, (SELECT id FROM counter WHERE outlet_id=o.id AND code='C1'), (SELECT id FROM counter WHERE outlet_id=o.id AND code='K1')) FROM outlet o WHERE o.name='School 1 Canteen'");
const [[cookId]] = sql("id) FROM app_user WHERE name='School 1 Canteen kitchen'");
const before = (await api('GET', '/settings', null, mgr)).json;
await api('PUT', '/settings', { ...before, lineNotes: [...before.lineNotes.filter((n) => n !== 'Jain'), 'Jain'] }, mgr);

// A real kitchen device: enrolled to K1, pushing what its board will push in step 5.
const kitchen = { cred: (await api('POST', '/enrol', { code: (await api('POST', '/enrolment-codes', { outletId, counterId: kitchenCounterId }, mgr)).json.code })).json.credential, seq: 0 };
async function kitchenReady(lineIds) {
  const at = new Date().toISOString();
  const events = lineIds.map((lineId) => ({ eventId: crypto.randomUUID(), seq: ++kitchen.seq, createdAt: at, payload: { type: 'kitchen.line_ready', schemaVersion: 3, saleId: lineId.root, lineId: lineId.id, by: cookId, at } }));
  const r = await api('POST', '/sync/push', { events }, `Device ${kitchen.cred}`);
  return r.status === 200 && r.json.results.every((x) => x.status === 'applied');
}
/** The fired, not yet ready lines of the order sent last (API suites leave other sent orders on this outlet), as the server holds them. */
const firedLines = () => sql(`s.order_root_id, l.line_id, coalesce(l.note,''), l.fired_round) FROM sale_line l JOIN sale s ON s.id=l.sale_id
  WHERE s.order_root_id = (SELECT x.order_root_id FROM sale x WHERE x.id = (SELECT entity_id FROM sync_event WHERE type='order.fired' ORDER BY received_at DESC LIMIT 1))
    AND s.status='open' AND l.fired_round IS NOT NULL AND l.ready_at IS NULL ORDER BY l.fired_round`);

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const errors = [];

async function tablet(role, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript(() => { window.print = () => {}; });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${role} ${width}: ${e}`));
  const code = (await api('POST', '/enrolment-codes', { outletId, counterId: tillId }, mgr)).json.code;
  await page.goto(BASE);
  await page.getByTestId('enrol-code').fill(code); await page.getByTestId('enrol-go').click();
  const who = page.locator('[data-testid^="staff-"]').filter({ hasText: new RegExp(`School 1 Canteen ${role}(?! 2)`, 'i') }).first();
  await who.waitFor({ timeout: 10000 });
  await who.click();
  for (const d of PIN) await page.getByTestId(`key-${d}`).click();
  await page.getByTestId('pin-go').click();
  const opening = page.getByTestId('opening-cash');
  await Promise.race([opening.waitFor({ timeout: 5000 }).catch(() => {}), page.getByTestId('tab-sell').waitFor({ timeout: 5000 }).catch(() => {})]);
  if (await opening.isVisible().catch(() => false)) { await opening.fill('500'); await page.getByTestId('open-shift').click(); }
  await page.getByTestId('tab-sell').click();
  const T = (id) => page.getByTestId(id);
  return {
    ctx, page, T,
    stages: () => page.locator('[data-testid="line-stage"]').evaluateAll((xs) => xs.map((x) => x.dataset.stage)),
    lines: () => page.locator('[data-testid="cart-lines"] li:not(.muted)').count(),
    noSideScroll: () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    // CSS px, before the text-size zoom (S/M/L acts like browser zoom), as the other browser scripts measure.
    tall: (id) => T(id).evaluate((el) => el.offsetHeight >= 44),
    shot: (n) => page.screenshot({ path: `${out}/screens/kitchen-counter-${role}-${width}x${height}-${n}.png` }),
  };
}

async function cashierRun(width, height) {
  const tag = `cashier ${width}x${height}`;
  await api('PUT', `/outlets/${outletId}/table-mode`, { mode: 'default' }, mgr);
  const c = await tablet('cashier', width, height);
  await c.T('item-Tea').waitFor({ timeout: 15000 });
  await c.T('send-kitchen').waitFor({ timeout: 10000 });
  check(`${tag}: Send and Served are there with an empty cart, disabled with why`,
    !(await c.T('send-kitchen').isEnabled()) && (await c.T('send-kitchen').getAttribute('title')) === 'Add items first.'
    && !(await c.T('serve').isEnabled()) && /ready/.test(await c.T('serve').getAttribute('title')));
  check(`${tag}: for a cashier Pay stays the big button, Send is plain`, !(await c.T('send-kitchen').getAttribute('class')).includes('primary'));

  await c.T('item-Tea').click();
  await c.T('send-kitchen').click();
  check(`${tag}: a draft cart is saved and sent`, await until(async () => (await c.T('sell-message').innerText()) === 'Sent to the kitchen.') === true);
  check(`${tag}: the line shows as sent; nothing new to send`, await until(async () => JSON.stringify(await c.stages()) === '["sent"]') === true
    && !(await c.T('send-kitchen').isEnabled()) && /Nothing new/.test(await c.T('send-kitchen').getAttribute('title')));

  // A note from the manager's quick picks (including one just added in Settings), on a line already sent.
  await c.T('note-Tea').click();
  const picks = await c.page.locator('[data-testid="note-pick"]').allInnerTexts();
  check(`${tag}: the note dialog offers the manager's list`, picks.includes('No onion') && picks.includes('Jain'), picks.join(', '));
  check(`${tag}: Remove note is disabled on an unnoted line`, !(await c.T('note-clear').isEnabled()));
  await c.page.locator('[data-testid="note-pick"]', { hasText: 'Jain' }).click();
  await c.page.locator('[data-testid="note-pick"]', { hasText: 'Less oil' }).click();
  check(`${tag}: two picks make one note`, (await c.T('note-text').inputValue()) === 'Jain, Less oil');
  await c.page.locator('[data-testid="note-pick"]', { hasText: 'Less oil' }).click();
  await c.T('note-save').click();
  check(`${tag}: the note shows under the line`, await until(async () => (await c.T('line-note').innerText()) === 'Jain') === true);

  // The same item again: a new, unnoted line (rule 6), sent as round 2.
  await c.T('item-Tea').click();
  check(`${tag}: a noted line stays apart from the next add`, await until(async () => (await c.lines()) === 2) === true
    && (await c.page.locator('[data-testid="line-note"]').count()) === 1);
  check(`${tag}: Send counts the one new line`, /\(1\)$/.test(await c.T('send-kitchen').innerText()));
  await c.T('send-kitchen').click();
  await c.T('sync-now').click();
  const fired = await until(async () => { const r = firedLines(); return r.length === 2 ? r : undefined; });
  check(`${tag}: the server holds round 1 (noted) and round 2 (unnoted)`, !!fired && fired[0][2] === 'Jain' && fired[0][3] === '1' && fired[1][2] === '' && fired[1][3] === '2', JSON.stringify(fired));
  await c.shot('sent');

  // The kitchen marks both ready; the counter shows Ready without pressing sync, then hands them over.
  check(`${tag}: the kitchen device's ready is applied`, await kitchenReady(fired.map(([root, id]) => ({ root, id }))));
  check(`${tag}: Ready shows on the order`, await until(() => c.T('ready-badge').isVisible()) === true);
  check(`${tag}: both lines show ready`, JSON.stringify(await c.stages()) === '["ready","ready"]');
  check(`${tag}: Send, Served, Pay are 44px or taller; no side scroll`,
    (await c.tall('send-kitchen')) && (await c.tall('serve')) && (await c.tall('pay-cash')) && (await c.noSideScroll()));
  await c.shot('ready');
  await c.T('serve').click();
  check(`${tag}: Served hands both over; Ready is gone`, await until(async () => JSON.stringify(await c.stages()) === '["served","served"]') === true
    && !(await c.T('ready-badge').isVisible()));
  await c.T('sync-now').click();
  check(`${tag}: the server holds both served`, !!(await until(() => sql(`count(*)) FROM sale_line l JOIN sale s ON s.id=l.sale_id WHERE s.order_root_id='${fired[0][0]}' AND l.served_at IS NOT NULL`)[0][0] === '2')));

  // Paid as usual: the kitchen state never moved the money.
  check(`${tag}: the total is two teas`, (await c.T('total').innerText()).includes('21.00'), await c.T('total').innerText());
  await c.T('pay-cash').click(); await c.T('confirm-pay').click();
  await c.ctx.close();
}

async function waiterRun(width, height) {
  const tag = `waiter ${width}x${height}`;
  await api('PUT', `/outlets/${outletId}/table-mode`, { mode: 'map' }, mgr);
  const code = `K${width}`;
  await api('POST', `/outlets/${outletId}/tables`, { code }, mgr);
  const w = await tablet('waiter', width, height);
  await w.T(`table-${code}`).waitFor({ timeout: 15000 });
  check(`${tag}: no Pay; Send is the big button`, !(await w.T('pay-cash').isVisible()) && (await w.T('send-kitchen').getAttribute('class')).includes('primary'));
  await w.T(`table-${code}`).click();
  await w.T('item-Tea').click();
  check(`${tag}: the table's line is not sent yet`, await until(async () => JSON.stringify(await w.stages()) === '["new"]') === true);
  await w.T('send-kitchen').click();
  check(`${tag}: sent from the table`, await until(async () => JSON.stringify(await w.stages()) === '["sent"]') === true);
  check(`${tag}: Send, Served 44px or taller; no side scroll`, (await w.tall('send-kitchen')) && (await w.tall('serve')) && (await w.noSideScroll()));
  await w.shot('sent');
  // Leave nothing open for the next run: the waiter voids their own order.
  await w.T('void-order').click(); await w.T('void-reason').fill('browser run'); await w.T('void-go').click();
  await w.ctx.close();
}

try {
  for (const [wd, ht] of [[1024, 768], [820, 1180]]) { await cashierRun(wd, ht); await waiterRun(wd, ht); }
} catch (e) {
  check('run finished', false, String(e?.stack ?? e));
} finally {
  await api('PUT', '/settings', before, mgr);
  await api('PUT', `/outlets/${outletId}/table-mode`, { mode: 'default' }, mgr);
  await browser.close();
}
check('no page errors', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok).length;
const summary = `${results.length - failed}/${results.length} checks passed`;
console.log(summary);
fs.writeFileSync(`${out}/browser-kitchen-counter.log`, [...log, summary].join('\n') + '\n');
process.exit(failed ? 1 : 0);
