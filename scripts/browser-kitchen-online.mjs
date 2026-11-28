// Real-browser run of online orders on the kitchen board (docs/kitchen-display-plan.md step 6) against the Docker stack on
// :8080, with installed Edge, at 1024x768 and 820x1180. Two real pages: a cashier's till with the online queue, and a
// kitchen tablet enrolled to K1. The cashier keys a Zomato order: not on the board until accepted. Accept puts it on the
// board without a manual sync, with the platform and a countdown and no price; the kitchen's first tap moves it to
// Preparing and Bump to Ready on the cashier's queue (the stream, no tap there); a ready online ticket is not offered back.
// A second order cancelled after the accept shows CANCELLED until the kitchen clears it.
// Usage: node scripts/browser-kitchen-online.mjs   (stack up on `up:fresh:test`). Writes .validation/browser-kitchen-online.log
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
const OUTLET = 'School 1 Canteen';
const out = '.validation';
fs.mkdirSync(`${out}/screens`, { recursive: true });
const results = [];
const log = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); const l = `${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`; log.push(l); console.log(l); };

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
const code = async (counterId) => (await api('POST', '/enrolment-codes', { outletId, counterId }, mgr)).json.code;
const status = (ext) => sql(`status) FROM online_order WHERE external_order_id='${ext}'`)[0]?.[0];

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
    shot: (n) => page.screenshot({ path: `${out}/screens/kitchen-online-${name}-${width}x${height}-${n}.png` }),
  };
}

async function run(width, height) {
  const tag = `${width}x${height}`;
  const k = await tablet('board', kitchenCounterId, width, height);
  await signIn(k.page, 'kitchen');
  await k.T('kds-recall').waitFor({ timeout: 15000 });

  const c = await tablet('cashier', tillId, width, height);
  await signIn(c.page, 'cashier');
  if (await until(() => c.T('opening-cash').isVisible(), 5000)) { await c.T('opening-cash').fill('500'); await c.T('open-shift').click(); }
  await c.T('tab-orders').click(); await c.T('tab-online').click();
  if (await until(() => c.T('online-pin').isVisible().then((v) => v || c.T('online-add').isVisible()), 8000) && (await c.T('online-pin').isVisible())) {
    await c.T('online-pin').fill(PIN); await c.T('online-connect-go').click();
  }
  const row = (ext) => c.page.locator('[data-testid="online-order"]').filter({ hasText: ext });
  const keyOrder = async (ext) => {
    await c.T('online-add').click();
    await c.T('online-ext').fill(ext);
    await c.T('online-item').selectOption({ label: 'Samosa' }); // the fixture prices Samosa on Zomato
    await c.T('online-add-line').click();
    await c.T('online-save').click();
    return until(async () => (await row(ext).getAttribute('data-status')) === 'received', 8000);
  };

  // 1. Keyed, not yet accepted: nothing to cook.
  const ext = `KO-${width}`;
  check(`${tag}: the cashier keys a Zomato order`, await keyOrder(ext));
  await k.T('sync-now').click();
  await k.page.waitForTimeout(1500);
  const ticket = k.T(`ticket-${ext}-1`);
  check(`${tag}: not accepted, not on the board`, (await ticket.count()) === 0);

  // 2. Accepted: on the board by itself, with the platform, the countdown, and no price.
  await row(ext).getByTestId('online-accept').click();
  check(`${tag}: accepted, the ticket appears without a manual sync`, await until(() => ticket.isVisible(), 8000));
  const head = await ticket.locator('header').innerText();
  check(`${tag}: the ticket shows Zomato, the order number and "Due in 15 min"`, /Zomato/.test(head) && head.includes(ext) && /Due in 1[45] min/.test(head), head.replace(/\s+/g, ' '));
  check(`${tag}: no price on the board`, !/₹/.test(await k.page.locator('main').innerText()));
  check(`${tag}: no sideways scroll on the board`, await k.noSideScroll());
  await k.shot('1-accepted');

  // 3. The first tap starts it: Preparing on the counter's queue, through the stream.
  await ticket.getByTestId('kline-Samosa').click();
  check(`${tag}: the kitchen's first tap moves the order to preparing`, await until(() => status(ext) === 'preparing', 8000));
  check(`${tag}: the cashier's queue shows it preparing without a tap`, await until(async () => (await row(ext).getAttribute('data-status')) === 'preparing', 8000));

  // 4. Bump: Ready on the counter, the platform told, and the ticket is not offered back.
  await ticket.getByTestId('bump').click();
  check(`${tag}: Bump moves the order to ready`, await until(() => status(ext) === 'ready', 8000));
  check(`${tag}: the cashier's queue shows Ready without a tap`, await until(async () => (await row(ext).getAttribute('data-status')) === 'ready', 8000));
  check(`${tag}: the platform message is queued`, sql(`count(*)) FROM integration_outbox x JOIN online_order o ON o.id=x.online_order_id WHERE o.external_order_id='${ext}' AND x.action='ready'`)[0][0] === '1');
  check(`${tag}: bumped, off the board`, await until(async () => (await ticket.count()) === 0, 5000));
  check(`${tag}: a ready online order is not in the Recall strip`, (await k.T('kds-recall').locator(`[data-testid^="recall-${ext}"]`).count()) === 0);
  await c.shot('2-ready');
  await row(ext).getByTestId('online-handover').click();
  check(`${tag}: handed over`, await until(() => status(ext) === 'handed_over', 8000));

  // 5. Cancelled after the accept: CANCELLED on the board until the kitchen clears it.
  const ext2 = `KC-${width}`;
  await keyOrder(ext2);
  await row(ext2).getByTestId('online-accept').click();
  const t2 = k.T(`ticket-${ext2}-1`);
  await until(() => t2.isVisible(), 8000);
  await row(ext2).getByTestId('online-cancel').click();
  await row(ext2).getByTestId('online-reason').first().click();
  check(`${tag}: cancelled after the accept, the ticket shows CANCELLED`, await until(async () => /CANCELLED/.test(await t2.innerText()), 8000));
  await k.shot('3-cancelled');
  await t2.getByTestId('bump').click();
  check(`${tag}: Bump clears it, and the order stays cancelled`, await until(async () => (await t2.count()) === 0, 8000) && status(ext2) === 'cancelled');
  check(`${tag}: no sideways scroll on the till`, await c.noSideScroll());

  await k.ctx.close(); await c.ctx.close();
}

for (const [w, h] of [[1024, 768], [820, 1180]]) await run(w, h);
await browser.close();
check('no page errors', errors.length === 0, errors.join(' | '));
const failed = results.filter((r) => !r.ok).length;
const summary = `${results.length - failed}/${results.length} checks passed`;
console.log(summary);
fs.writeFileSync(`${out}/browser-kitchen-online.log`, [...log, summary].join('\n') + '\n');
process.exit(failed ? 1 : 0);
