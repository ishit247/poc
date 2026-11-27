import test from 'node:test';
import { hostFor } from './hosts.js';
import assert from 'node:assert/strict';
import { allowed } from '../src/auth.js';
import { buildApp } from '../src/app.js';
import { pool, withTenant } from '../src/db.js';
import type { Permission, Principal, Role } from '../src/scope.js';

const A = '00000000-0000-4000-8000-00000000000a';
test.after(() => pool.end());

const user = (role: Role): Principal => ({ kind: 'user', tenantId: A, userId: 'u', role, outletIds: [], sessionId: 's', deviceId: null });
const device: Principal = { kind: 'device', tenantId: A, deviceId: 'd', outletId: 'o', counterId: 'c', counterKind: 'till', revokedAt: null };

// What each principal may do. Waiters take orders but never payment or management. The kitchen holds no user
// permission: its tablet works through the device credential, and ingest judges each event's signer (kitchen.test.ts).
const MATRIX: Record<Permission, { manager: boolean; cashier: boolean; waiter: boolean; kitchen: boolean; device: boolean }> = {
  manager: { manager: true, cashier: false, waiter: false, kitchen: false, device: false },
  till: { manager: true, cashier: true, waiter: false, kitchen: false, device: false },
  staff: { manager: true, cashier: true, waiter: true, kitchen: false, device: false },
  device: { manager: false, cashier: false, waiter: false, kitchen: false, device: true },
  // Console permissions are never held by a tenant principal (judged by allowedAdmin; see platform.test.ts).
  'platform-owner': { manager: false, cashier: false, waiter: false, kitchen: false, device: false },
  'platform-any': { manager: false, cashier: false, waiter: false, kitchen: false, device: false },
};

test('permission matrix: waiter takes orders only, the kitchen holds no user permission', () => {
  for (const [perm, row] of Object.entries(MATRIX) as [Permission, (typeof MATRIX)[Permission]][]) {
    for (const role of ['manager', 'cashier', 'waiter', 'kitchen'] as const) {
      assert.equal(allowed(perm, user(role)), row[role], `${role} on '${perm}'`);
    }
    assert.equal(allowed(perm, device), row.device, `device on '${perm}'`);
  }
});

test('only managers can use web login: a waiter or cashier with credentials set is refused', async () => {
  const app = buildApp();
  const hash = (await withTenant(A, (c) => c.query("SELECT password_hash FROM app_user WHERE lower(email) = 'a1@example.test'"))).rows[0].password_hash;
  for (const role of ['waiter', 'cashier']) {
    const email = `${role}-web@example.test`;
    const name = `School 1 Canteen ${role}`; // exactly one user: School 1 also has a "cashier 2", and email is unique
    await withTenant(A, (c) =>
      c.query('UPDATE app_user SET email = $1, password_hash = $2 WHERE role = $3 AND name = $4', [email, hash, role, name]));
    const r = await app.inject({ method: 'POST', url: '/login', headers: { host: hostFor(A) }, payload: { email, password: 'dev-password-123' } });
    assert.equal(r.statusCode, 401, `${role} must not get a web session`);
    await withTenant(A, (c) => c.query('UPDATE app_user SET email = NULL, password_hash = NULL WHERE role = $1 AND name = $2', [role, name]));
  }
});
