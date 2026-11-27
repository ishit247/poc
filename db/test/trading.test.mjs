// Trading invariants (PLAN section 8), against real Postgres as the app role.
// Each test runs in a rolled-back transaction as tenant A. A statement that must fail runs under a
// SAVEPOINT so the transaction survives to run the next one.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const A = '00000000-0000-4000-8000-00000000000a';
const pool = new pg.Pool({ connectionString: process.env.APP_DATABASE_URL ?? 'postgres://pos_app:pos_app@localhost:55432/pos' });
test.after(() => pool.end());

async function inTx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
    const ctx = (await c.query(
      `SELECT d.id AS device, d.outlet_id AS outlet,
              (SELECT id FROM app_user WHERE role = 'cashier' AND name = 'School 1 Canteen cashier') AS cashier,
              (SELECT id FROM item LIMIT 1) AS item
         FROM device d JOIN outlet o ON o.id = d.outlet_id WHERE o.name = 'School 1 Canteen' LIMIT 1`)).rows[0];
    return await fn(c, ctx);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}
let n = 0;
async function fails(c, sql, params, pattern) {
  await c.query(`SAVEPOINT s${++n}`);
  await assert.rejects(c.query(sql, params), pattern, sql.slice(0, 80));
  await c.query(`ROLLBACK TO s${n}`);
}
const newSale = (c, x, { status = 'open', total = 1050, seq = null, no = null, date = '2026-03-01' } = {}) =>
  c.query(
    `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, status, receipt_no, receipt_seq, menu_version,
                       subtotal_paise, tax_paise, total_paise, created_at_device, void_reason)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 1, $9, 0, $9, now(), CASE WHEN $6 = 'void' THEN 'x' END) RETURNING id`,
    [A, x.outlet, date, x.device, x.cashier, status, no, seq, total]).then((r) => r.rows[0].id);
const pay = (c, sale, amount, { method = 'cash', tendered = null, change = 0 } = {}) =>
  c.query('INSERT INTO payment (tenant_id, sale_id, method, amount_paise, tendered_paise, change_paise) VALUES ($1,$2,$3,$4,$5,$6)', [A, sale, method, amount, tendered, change]);

test('payments must sum to the total of a paid sale (invariant 3), checked at commit', async () => {
  await inTx(async (c, x) => {
    // Underpaid: refuses at COMMIT time, so force the deferred check.
    const short = await newSale(c, x, { status: 'paid', seq: 10, no: 'C1-20260301-0010' });
    await pay(c, short, 1000);
    await c.query('SAVEPOINT chk');
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not equal its total/);
    await c.query('ROLLBACK TO chk');
  });
  await inTx(async (c, x) => {
    const over = await newSale(c, x, { status: 'paid', seq: 11, no: 'C1-20260301-0011' });
    await pay(c, over, 1100);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not equal its total/, 'overpaid');
  });
  await inTx(async (c, x) => {
    // Marked paid with NO payment at all: no payment row ever queues a check, so the sale's own trigger must catch it.
    const s = await newSale(c, x, { status: 'open' });
    await c.query("UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-0014', receipt_seq = 14 WHERE id = $1", [s]);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not equal its total/, 'open->paid with no payments');
  });
  await inTx(async (c, x) => {
    // A correct paid sale, then one more payment slipped in: only the payment's own trigger is queued for it.
    const s = await newSale(c, x, { status: 'paid', seq: 15, no: 'C1-20260301-0015' });
    await pay(c, s, 1050);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    await pay(c, s, 100);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not equal its total/, 'extra payment on a paid sale');
  });
  await inTx(async (c, x) => {
    // Cash tendered 2000 for 1050: the payment is 1050 and the change is 950; split cash+UPI also sums.
    const ok = await newSale(c, x, { status: 'paid', seq: 12, no: 'C1-20260301-0012' });
    await pay(c, ok, 1050, { tendered: 2000, change: 950 });
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED'); // the next paid insert comes before its payments
    const split = await newSale(c, x, { status: 'paid', seq: 13, no: 'C1-20260301-0013' });
    await pay(c, split, 500, { method: 'upi' });
    await pay(c, split, 550, { tendered: 600, change: 50 });
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
  });
});

test('7b: the paying device is one of the sale\'s outlet, and receipt numbers are unique per PAYING device per day', async () => {
  await inTx(async (c, x) => {
    const second = (await c.query(
      `INSERT INTO device (tenant_id, outlet_id, counter_id, credential_hash) SELECT $1, $2, counter_id, 'x' FROM device WHERE id = $3 RETURNING id`,
      [A, x.outlet, x.device])).rows[0].id;
    const far = (await c.query('SELECT id FROM device WHERE outlet_id <> $1 LIMIT 1', [x.outlet])).rows[0].id;
    const paidBy = async (device, seq) => {
      const s = await newSale(c, x);
      await c.query("UPDATE sale SET status = 'paid', receipt_no = $3, receipt_seq = $4, paid_device_id = $2 WHERE id = $1", [s, device, `C1-20260301-${seq}`, seq]);
    };
    await fails(c, "UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-40', receipt_seq = 40, paid_device_id = $2 WHERE id = $1",
      [await newSale(c, x), far], /foreign key/);
    await paidBy(second, 41);                                        // rung up on x.device, paid on `second`: second's #41
    await newSale(c, x, { status: 'paid', seq: 41, no: 'C1-20260301-41' }); // x.device's own #41: another series, accepted
    await c.query('SAVEPOINT dup');
    await assert.rejects(paidBy(second, 41), /sale_receipt_uq/);     // second's #41 twice
    await c.query('ROLLBACK TO dup');
  });
});

test('payment rows: change only on cash, tendered = amount + change', async () => {
  await inTx(async (c, x) => {
    const s = await newSale(c, x);
    await fails(c, 'INSERT INTO payment (tenant_id, sale_id, method, amount_paise, change_paise) VALUES ($1,$2,$3,$4,$5)', [A, s, 'upi', 1050, 50], /check constraint/);
    await fails(c, 'INSERT INTO payment (tenant_id, sale_id, method, amount_paise, tendered_paise, change_paise) VALUES ($1,$2,$3,$4,$5,$6)', [A, s, 'cash', 1050, 1500, 100], /check constraint/);
    await fails(c, 'INSERT INTO payment (tenant_id, sale_id, method, amount_paise) VALUES ($1,$2,$3,$4)', [A, s, 'cash', 0], /check constraint/);
  });
});

test('a paid sale cannot be edited, deleted or have its lines/payments changed (invariant 4)', async () => {
  await inTx(async (c, x) => {
    const s = await newSale(c, x, { status: 'open' });
    await c.query(`INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, tax_paise)
                   VALUES ($1,$2,$3,'Tea',1050,0,1,1050,0)`, [A, s, x.item]);
    await pay(c, s, 1050);
    await c.query("UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-0020', receipt_seq = 20 WHERE id = $1", [s]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');

    await fails(c, 'UPDATE sale SET total_paise = 1, subtotal_paise = 1 WHERE id = $1', [s], /cannot be edited/);
    await fails(c, 'UPDATE sale SET round_off_paise = 5, total_paise = total_paise + 5 WHERE id = $1', [s], /cannot be edited/);
    await fails(c, 'UPDATE sale SET receipt_seq = 21 WHERE id = $1', [s], /cannot be edited/);
    await fails(c, 'UPDATE sale SET paid_device_id = $2 WHERE id = $1', [s, x.device], /cannot be edited/); // whose receipt it is (7b)
    await fails(c, "UPDATE sale SET status = 'open' WHERE id = $1", [s], /cannot go from paid to open/);
    await fails(c, 'UPDATE sale SET created_by = (SELECT id FROM app_user WHERE role = \'waiter\' LIMIT 1) WHERE id = $1', [s], /identity is immutable/);
    await fails(c, 'DELETE FROM sale WHERE id = $1', [s], /permission denied/);
    await fails(c, 'UPDATE sale_line SET qty = 9, line_total_paise = 9450 WHERE sale_id = $1', [s], /line of a paid sale cannot be changed/);
    await fails(c, 'UPDATE sale_line SET removed_at = now(), removed_by = $2 WHERE sale_id = $1', [s, x.cashier], /line of a paid sale cannot be changed/);
    await fails(c, 'DELETE FROM sale_line WHERE sale_id = $1', [s], /line of a paid sale cannot be changed/);
    await fails(c, 'TRUNCATE sale_line', [], /permission denied/);
    await fails(c, 'UPDATE payment SET amount_paise = 1 WHERE sale_id = $1', [s], /permission denied/);
    await fails(c, 'DELETE FROM payment WHERE sale_id = $1', [s], /permission denied/);
    // The allowed moves: paid -> refunded (with its refund, see the refund test), and open -> void.
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    await c.query("INSERT INTO refund (tenant_id, sale_id, method, amount_paise, reason, shift_id, device_id, refunded_by) SELECT $1, $2, 'cash', 1050, 'x', shift_id, $3, $4 FROM sale WHERE receipt_no = 'C1-20260101-0001' LIMIT 1", [A, s, x.device, x.cashier]);
    await c.query("UPDATE sale SET status = 'refunded' WHERE id = $1", [s]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    const o = await newSale(c, x);
    await c.query("UPDATE sale SET status = 'void', void_reason = 'cancelled' WHERE id = $1", [o]);
    await fails(c, "UPDATE sale SET status = 'paid' WHERE id = $1", [o], /cannot go from void to paid/);
  });
});

test('kitchen (phase 13): a closed sale\'s lines take prep and notes, nothing else; notes are short plain text; order_fire is append-only', async () => {
  await inTx(async (c, x) => {
    const s = await newSale(c, x, { status: 'open' });
    await c.query(`INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, tax_paise, fired_round)
                   VALUES ($1,$2,$3,'Tea',1050,0,1,1050,0,1)`, [A, s, x.item]);
    await pay(c, s, 1050);
    await c.query("UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-0031', receipt_seq = 31 WHERE id = $1", [s]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    // Rule 5: a paid dish is still cooked and served; its note may still change.
    const ok = await c.query("UPDATE sale_line SET started_at = now(), ready_at = now(), served_at = now(), note = 'No onion' WHERE sale_id = $1", [s]);
    assert.equal(ok.rowCount, 1);
    await fails(c, "UPDATE sale_line SET ready_at = NULL, qty = 2, line_total_paise = 2100 WHERE sale_id = $1", [s], /line of a paid sale cannot be changed/);
    await fails(c, 'DELETE FROM sale_line WHERE sale_id = $1', [s], /line of a paid sale cannot be changed/);
    for (const bad of ['', 'x'.repeat(81), 'No\nonion']) {
      await fails(c, 'UPDATE sale_line SET note = $2 WHERE sale_id = $1', [s, bad], /sale_line_note_check/);
    }
    await fails(c, 'UPDATE sale_line SET fired_round = NULL WHERE sale_id = $1', [s], /sale_line_prep_fired/); // ready without a fire
    const o = await newSale(c, x);
    await fails(c, `INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, tax_paise, started_at)
                    VALUES ($1,$2,$3,'Tea',1050,0,1,1050,0,now())`, [A, o, x.item], /sale_line_prep_fired/);
    await c.query(`INSERT INTO order_fire (id, tenant_id, sale_id, round, fired_at, fired_by, device_id) VALUES (gen_random_uuid(), $1, $2, 1, now(), $3, $4)`,
      [A, s, x.cashier, x.device]);
    await fails(c, 'UPDATE order_fire SET round = 2 WHERE sale_id = $1', [s], /permission denied/);
    await fails(c, 'DELETE FROM order_fire WHERE sale_id = $1', [s], /permission denied/);
    await fails(c, 'TRUNCATE order_fire', [], /permission denied/);
  });
});

test('a refund pays back each method exactly, only on a refunded sale, and is append-only', async () => {
  const refund = (c, x, sale, method, amount, shift = null) =>
    c.query(`INSERT INTO refund (tenant_id, sale_id, method, amount_paise, reason, shift_id, device_id, refunded_by)
             VALUES ($1,$2,$3,$4,'wrong item',$5,$6,$7)`, [A, sale, method, amount, shift, shift ? x.device : null, x.cashier]);
  const splitSale = async (c, x, seq) => {
    const s = await newSale(c, x, { status: 'paid', seq, no: `C1-20260301-00${seq}` });
    await pay(c, s, 500, { method: 'upi' });
    await pay(c, s, 550, { tendered: 600, change: 50 });
    return s;
  };
  const seedShift = (c) => c.query("SELECT shift_id FROM sale WHERE receipt_no = 'C1-20260101-0001' LIMIT 1").then((r) => r.rows[0].shift_id);

  await inTx(async (c, x) => {
    const s = await splitSale(c, x, 30);
    const sh = await seedShift(c);
    await refund(c, x, s, 'upi', 500);
    await refund(c, x, s, 'cash', 550, sh);
    await c.query("UPDATE sale SET status = 'refunded' WHERE id = $1", [s]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // whole, method by method: accepted
    await fails(c, 'UPDATE refund SET amount_paise = 1 WHERE sale_id = $1', [s], /permission denied/);
    await fails(c, 'DELETE FROM refund WHERE sale_id = $1', [s], /permission denied/);
    await fails(c, 'TRUNCATE refund', [], /permission denied/);
    await fails(c, "INSERT INTO refund (tenant_id, sale_id, method, amount_paise, reason, refunded_by) VALUES ($1,$2,'upi',1,'x',$3)", [A, s, x.cashier], /refund_sale_id_method_key/);
  });
  await inTx(async (c, x) => {
    // Cash refunded without naming the drawer it left.
    const s = await splitSale(c, x, 31);
    await fails(c, "INSERT INTO refund (tenant_id, sale_id, method, amount_paise, reason, refunded_by) VALUES ($1,$2,'cash',550,'x',$3)", [A, s, x.cashier], /check constraint/);
  });
  await inTx(async (c, x) => {
    // Only part of the money back: the UPI half alone.
    const s = await splitSale(c, x, 32);
    await refund(c, x, s, 'upi', 500);
    await c.query("UPDATE sale SET status = 'refunded' WHERE id = $1", [s]);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not match its payments/, 'partial refund');
  });
  await inTx(async (c, x) => {
    // The right total, but the methods swapped round (cash paid back as UPI).
    const s = await splitSale(c, x, 33);
    await refund(c, x, s, 'upi', 550);
    await refund(c, x, s, 'cash', 500, await seedShift(c));
    await c.query("UPDATE sale SET status = 'refunded' WHERE id = $1", [s]);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /do not match its payments/, 'methods swapped');
  });
  await inTx(async (c, x) => {
    // A refund row on a sale still marked paid.
    const s = await splitSale(c, x, 34);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    await refund(c, x, s, 'upi', 500);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /is paid but has refunds/, 'refund without the status');
  });
});

// A running order (phase 12): root sale on the outlet's default table, money 0 until lines are written.
const newOrder = async (c, x, root = null) => {
  const t = (await c.query('SELECT id FROM dining_table WHERE outlet_id = $1 AND is_default AND deleted_at IS NULL', [x.outlet])).rows[0].id;
  return (await c.query(
    `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, table_id, order_root_id, status, menu_version,
                       subtotal_paise, tax_paise, total_paise, created_at_device)
     SELECT g, $1, $2, '2026-03-01', $3, $4, $5, COALESCE($6::uuid, g), 'open', 1, 0, 0, 0, now() FROM gen_random_uuid() g RETURNING id`,
    [A, x.outlet, x.device, x.cashier, t, root])).rows[0].id;
};
const orderLine = (c, x, sale, qty = 1) =>
  c.query(`INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, tax_paise)
           VALUES ($1,$2,$3,'Tea',1000,0,$4,$5,0) RETURNING line_id`, [A, sale, x.item, qty, 1000 * qty]).then((r) => r.rows[0].line_id);

test('running orders: an open order\'s lines change; its money must be the sum of its live lines, checked at commit', async () => {
  await inTx(async (c, x) => {
    const o = await newOrder(c, x);
    const l = await orderLine(c, x, o, 2);
    await c.query('UPDATE sale SET subtotal_paise = 2000, total_paise = 2000 WHERE id = $1', [o]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    // Quantity changes and a removal, with the money kept in step: allowed while open.
    await c.query('UPDATE sale_line SET qty = 3, line_total_paise = 3000 WHERE line_id = $1', [l]);
    await c.query('UPDATE sale SET subtotal_paise = 3000, total_paise = 3000 WHERE id = $1', [o]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    await c.query('UPDATE sale_line SET removed_at = now(), removed_by = $2 WHERE line_id = $1', [l, x.cashier]);
    await c.query('UPDATE sale SET subtotal_paise = 0, total_paise = 0 WHERE id = $1', [o]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    // What a line is never changes, open or not.
    await fails(c, "UPDATE sale_line SET unit_price_paise = 1, line_total_paise = 3 WHERE line_id = $1", [l], /immutable/);
    await fails(c, "UPDATE sale_line SET name_snapshot = 'Coffee' WHERE line_id = $1", [l], /immutable/);
    // A line's money is price x qty.
    await fails(c, 'UPDATE sale_line SET qty = 4 WHERE line_id = $1', [l], /check constraint/);
  });
  await inTx(async (c, x) => {
    // Money out of step with the lines is refused at commit.
    const o = await newOrder(c, x);
    await orderLine(c, x, o, 2);
    await c.query('SAVEPOINT chk');
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /not the sum of its live lines/);
    await c.query('ROLLBACK TO chk');
  });
  await inTx(async (c, x) => {
    // A line quietly removed without the money following is refused too.
    const o = await newOrder(c, x);
    const l = await orderLine(c, x, o, 1);
    await c.query('UPDATE sale SET subtotal_paise = 1000, total_paise = 1000 WHERE id = $1', [o]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    await c.query('SET CONSTRAINTS ALL DEFERRED');
    await c.query('DELETE FROM sale_line WHERE line_id = $1', [l]);
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /not the sum of its live lines/);
  });
});

test('running orders: an empty order may be open or void, never paid; one open sale per table visit; the root is fixed', async () => {
  await inTx(async (c, x) => {
    const o = await newOrder(c, x);
    // Empty and paid: refused (money that changed hands is never 0).
    await fails(c, "UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-0040', receipt_seq = 40 WHERE id = $1", [o], /check constraint/);
    // An order always has a table.
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, order_root_id, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1, $2, '2026-03-01', $3, $4, $5, 1, 0, 0, 0, now())`,
      [A, x.outlet, x.device, x.cashier, o], /check constraint/);
    // A second open sale in the same visit.
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, table_id, order_root_id, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device)
                    SELECT gen_random_uuid(), tenant_id, outlet_id, business_date, device_id, created_by, table_id, id, 1, 0, 0, 0, now() FROM sale WHERE id = $1`,
      [o], /sale_one_open_per_order/);
    await fails(c, 'UPDATE sale SET order_root_id = NULL WHERE id = $1', [o], /identity is immutable/);
    // Round-off is at most half the largest step.
    await fails(c, 'UPDATE sale SET round_off_paise = 51, total_paise = 51 WHERE id = $1', [o], /check constraint/);
    // An empty order can be voided; then its table can change no more.
    await c.query("UPDATE sale SET status = 'void', void_reason = 'x' WHERE id = $1", [o]);
    await fails(c, 'UPDATE sale SET table_id = NULL WHERE id = $1', [o], /cannot be edited/);
  });
});

test('receipt numbers are unique per device per business day (invariant 5); abandoned carts carry none', async () => {
  await inTx(async (c, x) => {
    await newSale(c, x, { status: 'paid', seq: 30, no: 'C1-20260301-0030' }).then((s) => pay(c, s, 1050));
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, status, receipt_no, receipt_seq, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,'paid','C1-20260301-0030',30,1,1050,0,1050,now())`,
      [A, x.outlet, x.device, x.cashier], /sale_receipt_uq/);
    // Same number on another business day is fine.
    await newSale(c, x, { status: 'paid', seq: 30, no: 'C1-20260302-0030', date: '2026-03-02' }).then((s) => pay(c, s, 1050));
    // Open and void-from-open sales carry no number; a paid one must.
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, status, receipt_no, receipt_seq, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,'open','C1-20260301-0031',31,1,1050,0,1050,now())`,
      [A, x.outlet, x.device, x.cashier], /check constraint/);
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, status, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,'paid',1,1050,0,1050,now())`,
      [A, x.outlet, x.device, x.cashier], /check constraint/);
  });
});

test('sale arithmetic: total = subtotal + tax, and money is never negative', async () => {
  await inTx(async (c, x) => {
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,1,1000,50,1000,now())`,
      [A, x.outlet, x.device, x.cashier], /check constraint/);
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, menu_version,
                    subtotal_paise, tax_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,1,-1,51,50,now())`,
      [A, x.outlet, x.device, x.cashier], /check constraint/);
    // Round-off is part of the arithmetic: 1000 + 50 - 50 = 1000 is accepted, 1000 + 50 - 50 = 1050 is not.
    await c.query(`INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, menu_version,
                    subtotal_paise, tax_paise, round_off_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,1,1000,50,-50,1000,now())`,
      [A, x.outlet, x.device, x.cashier]);
    await fails(c, `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, menu_version,
                    subtotal_paise, tax_paise, round_off_paise, total_paise, created_at_device) VALUES (gen_random_uuid(), $1,$2,'2026-03-01',$3,$4,1,1000,50,-50,1050,now())`,
      [A, x.outlet, x.device, x.cashier], /check constraint/);
  });
});

// A discounted sale (docs/discounts-plan.md): 100.00 at 5% and 50.00 at 18%, 10% off = 15.00 split 10.00 / 5.00.
const discounted = (c, x, { off = 1500, bp = 1000, reason = 'Staff meal', total = 14760 } = {}) =>
  c.query(
    `INSERT INTO sale (id, tenant_id, outlet_id, business_date, device_id, created_by, menu_version,
                       subtotal_paise, discount_paise, discount_bp, discount_reason, tax_paise, total_paise, created_at_device)
     VALUES (gen_random_uuid(), $1, $2, '2026-03-01', $3, $4, 1, 15000, $5, $6, $7, 1260, $8, now()) RETURNING id`,
    [A, x.outlet, x.device, x.cashier, off, bp, reason, total]).then((r) => r.rows[0].id);
const discountedLine = (c, x, sale, net, share, gst, tax) =>
  c.query(`INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, discount_paise, tax_paise)
           VALUES ($1,$2,$3,'x',$4,$5,1,$4,$6,$7)`, [A, sale, x.item, net, gst, share, tax]);

test('discounts: total = subtotal - discount + tax; something left to pay; a reason with every discount', async () => {
  await inTx(async (c, x) => {
    const bad = async (o) => {
      await c.query(`SAVEPOINT d${++n}`);
      await assert.rejects(discounted(c, x, o), /check constraint/, JSON.stringify(o));
      await c.query(`ROLLBACK TO d${n}`);
    };
    await bad({ total: 16260 }); // total ignores the discount
    await bad({ reason: null }); // a discount needs a reason
    await bad({ off: 0, total: 16260 }); // a reason without a discount
    await bad({ off: 15000, total: 1260 }); // the whole subtotal off: a free meal is not a discount
    await bad({ bp: 0 }); // a percentage is 1..10000 bp
    await bad({ bp: 10001 });
    await bad({ reason: '' });
    await bad({ off: -1, total: 16261 });
    // A line's share is between 0 and its own net.
    const s = await discounted(c, x);
    await fails(c, `INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, discount_paise, tax_paise)
                    VALUES ($1,$2,$3,'x',100,0,1,100,101,0)`, [A, s, x.item], /check constraint/);
    await fails(c, `INSERT INTO sale_line (tenant_id, sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, discount_paise, tax_paise)
                    VALUES ($1,$2,$3,'x',100,0,1,100,-1,0)`, [A, s, x.item], /check constraint/);
  });
});

test('discounts: a sale\'s discount is the sum of its lines\' shares, checked at commit; a paid sale\'s discount is fixed', async () => {
  await inTx(async (c, x) => {
    const s = await discounted(c, x);
    await discountedLine(c, x, s, 10000, 1000, 500, 450);
    await discountedLine(c, x, s, 5000, 499, 1800, 810); // one paisa short of 500
    await assert.rejects(c.query('SET CONSTRAINTS ALL IMMEDIATE'), /discount \(1500\) is not the sum of its lines' shares \(1499\)/);
  });
  await inTx(async (c, x) => {
    const s = await discounted(c, x);
    await discountedLine(c, x, s, 10000, 1000, 500, 450);
    await discountedLine(c, x, s, 5000, 500, 1800, 810);
    await pay(c, s, 14760, { method: 'upi' });
    await c.query("UPDATE sale SET status = 'paid', receipt_no = 'C1-20260301-0030', receipt_seq = 30 WHERE id = $1", [s]);
    await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // all of it holds together
    await fails(c, 'UPDATE sale SET discount_paise = 1400, total_paise = 14860 WHERE id = $1', [s], /cannot be edited/);
    await fails(c, 'UPDATE sale SET discount_reason = $2 WHERE id = $1', [s, 'Other'], /cannot be edited/);
    await fails(c, 'UPDATE sale SET discount_bp = NULL WHERE id = $1', [s], /cannot be edited/);
    await fails(c, 'UPDATE sale_line SET discount_paise = 0 WHERE sale_id = $1', [s], /line of a paid sale cannot be changed/);
  });
});

test('shift and business_day rows are never hard-deleted', async () => {
  await inTx(async (c) => {
    await fails(c, 'DELETE FROM shift', [], /permission denied/);
    await fails(c, 'DELETE FROM business_day', [], /permission denied/);
  });
});
