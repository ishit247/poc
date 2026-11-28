<meta charset="utf-8">

# Cafeteria POS — design and delivery plan

Status: **v7 (2026-11-28). Phases 1 to 8 and 12 are built; phase 9 is scaffolding; phase 11 is
partly built. Nothing has run with a real tenant.** Since v6: refunds, discounts, manager Settings and Platforms
tabs, diet on menu items, tablet translations, a demo seed apart from the test fixture, and a faster mutation run
(details in 0.1 and 0.4). The design sections (1 to 20) are
still the intended design; section 0 is the single place that says what is actually
built and verified. If any other document and section 0 disagree, fix section 0.
Section 16 lists what is *unverified*; section 17 what is still undecided.

**Where things are written** (one place each):

| What | Where |
|---|---|
| Built, verified, owed, next | this section 0 |
| Working agreements | [CLAUDE.md](CLAUDE.md) |
| Decisions taken during the build, open gaps, gotchas (phases 1 to 9, pictures) | [docs/build-notes.md](docs/build-notes.md) |
| An active or recent phase: design, step notes, evidence | its phase file (linked in 0.1) |
| How to validate; run the server; log in | [docs/validation.md](docs/validation.md), [docs/runbook.md](docs/runbook.md), [docs/test-accounts.md](docs/test-accounts.md) |

There are no separate handover documents. A session ends by updating its phase file's step row and table 0.1;
the next session starts cold from CLAUDE.md, this section, and that phase file.

## 0. Progress tracker (keep this current)

Update this table in the same change that finishes or verifies a step. "Verified"
means a test or run that was executed and passed, with the evidence in the linked
doc. "Not verified" is stated, never implied.

### 0.1 Phases

Phases 3 to 7 were browser-checked end to end by `scripts/browser-flow.mjs` (phase 12 step 8: offline reload and PIN
sign-in, reconnect, tab killed mid-push, receipt-gap detection, reprint, UPI, online queue, shift close, force-close,
day close, reports). Smaller gaps per phase are in [docs/build-notes.md](docs/build-notes.md), "Open gaps".

| # | Phase | Built | Verified | Not verified / owed | Detail |
|---|-------|-------|----------|---------------------|--------|
| 1 | Foundation, tenant isolation, devices | yes | RLS and route-scope tests on real Postgres; mutants | n/a | [build-notes.md](docs/build-notes.md) |
| 2 | Menu admin, onboarding, versioned pull | yes, incl. catalog templates and pictures, the manager menu editor (done 2026-11-14), and a `diet` (veg / egg / non_veg) on catalog items and templates (2026-11-15; the seeded menu-card templates are in [menu-template-seed-plan.md](docs/menu-template-seed-plan.md): 185 and 310 items; its tests are in `platform-catalog.test.ts`, no browser check of the diet field recorded) | `menu-apply.test.ts` 7/7 on real Postgres; 11/11 menu mutants; counter 86/86; `browser-menu.mjs` 47/47 (Edge, 1024 and 820 wide) | menu editor and WebP pictures not checked in Safari/Firefox or on a real tablet; two items cannot swap quick codes in one save | [catalog-templates.md](docs/catalog-templates.md), [manager-menu-editor-plan.md](docs/manager-menu-editor-plan.md) |
| 3 | Offline counter sale | yes, incl. the offline lock (2026-11-15) and tablet text moved into a translation table, `apps/counter/src/i18n.ts` (2026-11-16; unit tests for fallback and substitution; which languages are shipped is not recorded here, receipts stay English, Q6) | tablet unit tests; `browser-flow`; lock: 4/4 tests, 4/4 mutants, `browser-lock` 19/19 | storage durability and `storage.persist()` on a real tablet; the lock trusts the tablet's clock (see build-notes) | [build-notes.md](docs/build-notes.md) |
| 4 | Sync engine | yes; N-1 exercised by v1 + v2 events (phase 12) | ingest and push tests, mutants; `browser-flow` | nothing beyond phase 3's hardware gap | [build-notes.md](docs/build-notes.md) |
| 5 | Printing | browser print, 58 mm layout, reprint trail | layout tests, mutants; reprint in `browser-flow` | **nothing printed on the real ATPOS H58BT**; no WebUSB, Bluetooth, ESC/POS or drawer kick | [build-notes.md](docs/build-notes.md) |
| 6 | Shifts, day close | yes, incl. manager force-close and the day-close void screen | API tests, mutants; `browser-flow` | days closed out of date order may mis-list late adjustments | [build-notes.md](docs/build-notes.md) |
| 7 | Online orders (manual provider) | yes | API tests, mutants; queue 23/23 and settlements 18/18 in a browser; `browser-flow` | — | [build-notes.md](docs/build-notes.md) |
| 8 | Reports, refunds | yes; day close's separate "online not completed" line (2026-11-15, Q16); **refunds, all 3 steps done 2026-11-15** (Q15): cashier's Refund on Recent receipts (reason picked from the manager's list in Settings, PIN typed again), 58 mm refund slip, expected cash less cash refunds on tablet and server, day close's "cash refunded" per drawer | 5 tests, 33 mutants, 34/34 browser checks; refunds: API `refunds.test.ts` + `settings.test.ts` 8/8, tablet 95/95, shared 62/62, refund mutants caught, `browser-refund` 47/47 (Edge, 1024x768 cash and 820x1180 UPI, each through the drawer close) | multi-outlet view in a browser; `EXPLAIN` on large data; refunds: no manager path for another cashier's or a closed shift's sale (later decision); refund slip not printed on the real H58BT; PIN mask (`-webkit-text-security`) not checked outside Chromium; **discounts: steps 1 and 2 of 3 done 2026-11-15** (Q17: shared rule, events, schema, ingest flag, seed; shared 71/71, DB 50/50, API 270/270, 22/22 mutants. Step 2: Pay dialog Discount, store, receipt and shift-slip lines, cap and reasons in Settings; tablet 100/100, 8/8 mutants, `browser-discount.mjs` 61/61); reports and day-close discount lines done 2026-11-15 (step 3: Discounts columns on the sales report, items net after discount, day-close Discounts row; 4/4 mutants); a discount saved on an order to pay later: step 4 (event, server, tablet store) and step 5 (Sell screen: Discount icon and dialog, draft-cart discount, Pay prefill; `browser-discount-saved` 55/55) done 2026-11-15 | [build-notes.md](docs/build-notes.md), [refunds-plan.md](docs/refunds-plan.md), [discounts-plan.md](docs/discounts-plan.md) |
| 9 | Aggregator adapters | **scaffold** (placeholder contract); manager Platforms tab (integration setup, item mapping) and the counter's unmapped-line note done 2026-11-15 | webhook tests; secrets sealed (phase 11 step 6); `integrations.test.ts` 3/3, 7/7 mutants, `browser-platforms.mjs` 29/29 (Edge, 1024 and 820 wide) | everything against real Zomato/Swiggy; no menu or stock push; Platforms tab not in Safari/Firefox or on a real tablet | [build-notes.md](docs/build-notes.md) |
| 10 | Dynamic UPI | no (optional) | | | |
| 11 | Platform admin, billing, hardening | steps 1 to 5; step 6 partly (sealed secrets, backup and restore drill, runbook, device revoke and rename screen) | 19 plus 10 plus 11 mutants; browser 13/13 for onboarding; step 6: 7/7 mutants, restore drill passed, `browser-tablets.mjs` 22/22 | off-site backups and PITR (Q4); console has no impersonation, usage or audit screens; billing deferred (Q8) | [phase11-platform-admin.md](docs/phase11-platform-admin.md), [runbook.md](docs/runbook.md) |
| 12 | Tables, running orders, quick codes (D13 to D18) | **all steps done** (1 to 8, 2b, 7b, 7c, 7d) | at 7d: API 244/244, tablet 59/59, shared 55/55, DB 46/46, 22/22 mutants; `browser-tables` 56/56, `browser-sell` 27/27, `browser-flow` 46/46 (evidence per step in the phase file) | a refusal arriving after a manager force-closed its drawer is only flagged at day close ("count it separately"); open design questions at the end of the phase file | [phase12-plan.md](docs/phase12-plan.md) |
| 13 | Kitchen screen (KDS): stations, fire to kitchen, prep state, paper ticket when offline | planned 2026-11-28; not for the first pilot, built while waiting for hosting; online only, a `kitchen` staff role with a PIN on a tablet (Q-K1 to Q-K7 decided: one screen showing everything, short line notes with a quick-pick list; Q-K8 defaults to no course timing). **Steps 1, 2, 4a, 5, 6 and 8 of 9 done 2026-11-28** (1 and 2 detailed here, 4a and 5 in the next column) (1: order events v3 with v2 still accepted, fire/prep/note events, fold, ingest rules 1 to 6, `sale_line` prep columns, `order_fire`, seeds; 2: `kitchen` role, `counter.kind`, a kitchen tablet sends kitchen events only, staff pull and PIN sign-in by tablet kind, the kitchen's `/sync/orders`, seeds with a K1 counter and kitchen user) | step 1: DB 51/51, API 283/283, shared 82/82, tablet 105/105, 52/52 mutants; step 2, after `up:fresh:test`: API 286/286 (`kitchen.test.ts` 14/14), DB 51/51, shared 82/82, tablet 105/105, 17/17 mutants (11 new `kds2-*`) | **step 4a done 2026-11-28** (counter side, manual Send only: notes with the manager's quick picks, Send, line state, Ready badge and chime, Served; API 287/287, tablet 110/110, shared 82/82, 13/13 mutants, `browser-kitchen-counter` 45/45 at 1024 and 820 wide). **Step 5 done 2026-11-28** (the kitchen board on a tablet enrolled to K1: tickets per send, tap to start/ready, Bump, Recall strip, CHANGED/NOTE CHANGED/CANCELLED flashing, age colours, NOT CONNECTED bar, sound; the kitchen pull now sends voided quantities; API 287/287, shared 83/83, tablet 118/118, 15/15 mutants, `browser-kitchen` 85/85 at 1024, 820 and 1920 wide; also fixed a phase 12 bug: quick taps on a free table opened two orders). **Step 6 done 2026-11-28** (Zomato/Swiggy orders on the board from the cashier's accept, not on receipt, by decision; countdown to accept + prep minutes; the kitchen's first start moves the order to preparing and its last ready to ready through the existing lifecycle; no recall after that; API 289/289, DB 51/51, shared 83/83, tablet 120/120, 14/14 `kds6-*` mutants, `browser-kitchen-online` 35/35 at 1024 and 820 wide, `browser-kitchen` 85/85). **Step 8 done 2026-11-28** (a manager "Kitchen" report per dish: sent, cooked, average and slowest minutes, late at 10+, cancelled after sending; `zz-reports.test.ts` 5/5, 7/7 `kds8-*` mutants; not browser-checked). Owed: 4b (pay-first cafe sales to the kitchen, deferred by decision), steps 7 and 9 (paper ticket, now-serving); step 3 skipped (Q-K6); ages use device clocks, not server time | [kitchen-display-plan.md](docs/kitchen-display-plan.md) |

### 0.2 Latest full verification pass (2026-11-10)

**Stale.** Every commit from 2026-11-15 on (refunds, discounts, Settings, Platforms, diet, i18n, the seed split) was
verified by its own step's tests and browser scripts, but no full `validate.mjs` pass has been run since this one. The test
counts below are from 2026-11-10; later counts are in 0.1. Run `node scripts/validate.mjs standard --yes` before relying
on them. Also: this pass used the old seed; `fresh` now loads the test fixture (0.4).

Run on this machine from a cold start (Docker Desktop stopped):
`node scripts/validate.mjs env typecheck fresh db unit-api unit-counter build --yes`, log in
`.validation/pass-2026-11-10.out`. All stages passed.

| Check | Result |
|-------|--------|
| `env` (now starts Postgres and Garage itself when they are down) | 4/4 |
| typecheck (shared, admin, api, counter) | clean |
| `up:fresh` (volumes dropped, all migrations, reseed) | passed, 18s |
| DB tests | 46/46 |
| API tests (real Postgres, after `up:fresh`) | 245/245 (one test fixed first, see below) |
| Tablet tests (`apps/counter`) | 62/62 |
| Shared tests (`packages/shared`) | 55/55 |
| Tablet production build | built |
| Security headers (curl on :8080 and :8081) | CSP with `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy` sent as headers; `/icon.svg` 200 |
| Browser scripts, each on its own `fresh` seed, Edge, through the nginx headers above | `browser-flow` 46/46, `browser-sell` 30/30, `browser-tables` 56/56. First run failed in all three because the scripts were stale after the UI commits that followed 7d, not because of an app error ("no page errors" passed in each). Fixed in the scripts: the sync status is read from the dot's aria-label; the veg filter is reached through the Type section; Manager tools opens from the ⋮ menu; the pending count is "0" or "0 · time"; staff are picked by the seeded name, since API tests add cashiers with other PINs (so run `fresh` before each script) |
| **Not run in this pass** | mutation checks, printing on hardware, `EXPLAIN` on large data |

(The findings of the 2026-11-06 pass were fixed in that pass; see git history.)

### 0.3 Next steps, in order

1. Run a full `validate.mjs` pass (0.2 is stale) and one full mutation run on the new fast runner; both in the background.
2. Resolve Q4 (hosting) and Q7 (hardware); print on the real H58BT and check `storage.persist()` on a real tablet.
3. Finish phase 11 step 6: (the full mutation run was done 2026-11-15 on the old runner; rerun it before a phase is called done, in the
   background, to a log, never two runs at once), off-site backups and PITR (Q4); see [docs/phase11-platform-admin.md](docs/phase11-platform-admin.md). Then decide the cut-over to
   additive-only migrations (section 18) before the first real tenant.
4. Phase 9 against real partner APIs once access is known (Q1): replace the placeholder payload and signature, the
   senders, and add menu/stock push.

Already done, so not listed above: refunds, discounts, the manager Settings and Platforms tabs, phase 12, the manager menu
editor, and a full mutation run (2026-11-15, 483/483 caught, old runner). Evidence is in the phase rows of 0.1 and the
phase files.

### 0.4 Changes since v6 that are not phase rows

- **Two seeds (2026-11-21).** `scripts/seed-test.ts` is the frozen fixture the API, DB and browser tests are written
  against ("School 1 Canteen" ...); `pnpm run up:fresh:test` loads it and `validate.mjs fresh` uses it. `scripts/seed.ts`
  (`pnpm run up:fresh`) is now the **demo** seed: Taste Pure Veg and Jaika Restaurant, each with the menu-card templates,
  pictures and a generated logo ([docs/test-accounts.md](docs/test-accounts.md)). **Run the tests and `scripts/browser-*.mjs`
  after `up:fresh:test`, not `up:fresh`**; a demo-seed rename once turned about 28 suites red.
- **Faster mutation run (2026-11-21, [docs/mutation-speedup-plan.md](docs/mutation-speedup-plan.md)).** Code mutants reset the
  database from a `pos_template` clone (0.1 to 0.4 s) and schema mutants migrate and seed on the host (about 5 s), instead of
  rebuilding the stack: a full run is about 45 minutes, was 4 to 5 hours. A baseline run on unmutated code must be green
  first (`BASELINE RED` stops the run), a hung test is killed after 300 s, and each result line carries its timings. The
  full run has **not** been repeated on the new runner since 2026-11-15's 483/483, so the count of 483 is from the old
  runner (the plan mentions about 530 mutants now).
- **Demo video script (2026-11-16).** `scripts/demo-video.mjs` records the Taste Pure Veg setup and some sales; a demo
  tool, not a test.

### 0.5 Orientation for a new session

- **What this is.** A hosted, multi-tenant, offline-capable POS for school cafeterias, sold and operated by a
  **caterer** who serves several schools. This folder is the whole project; nothing outside it is assumed.
- **Owner/operator:** a single developer (the user) who hosts the server themself. One person builds, runs and
  supports it.
- **Decisions:** section 2 (D1 to D18) and the resolved items in section 17; do not re-ask them. Decisions taken
  during the build are in [docs/build-notes.md](docs/build-notes.md).
- **Rules of work:** [CLAUDE.md](CLAUDE.md). The rules that must not drift in code are in [README.md](README.md).
- **Environment:** Windows 11, PowerShell/Git Bash, VS Code. Tablets and printers not yet chosen beyond the
  ATPOS H58BT (Q7).

Contents

1. Summary
2. Decisions so far
3. Scope
4. Tenancy model
5. Users and permissions
6. Architecture
7. Offline-first design (the hard part)
8. Data model
9. Order and payment lifecycles
10. Counter workflow (screens)
11. Zomato / Swiggy integration
12. UPI and cash
13. Receipt printing and hardware
14. Reports and day close
15. Security, privacy, audit
16. Unverified assumptions
17. Open questions
18. Operations
19. Delivery phases
20. Risks

---

## 1. Summary

A point-of-sale service for school cafeterias, run by a caterer that serves several schools.

- **Hosted, multi-tenant:** one deployment serves many caterers; each sees only its own data. (Today's expected tenant is one caterer with an outlet in each school.)
- **Offline-first counters:** a counter is a browser app (installable PWA) holding its own local database. It sells, takes cash/UPI and prints with **no internet at all**, then syncs when connectivity returns.
- **Several counters per cafeteria**, each with its own shift and drawer.
- **Zomato / Swiggy orders** (resident students) arrive at the cloud and are pushed to counters; a manual-entry mode works without partner access.
- Receipts on a **thermal printer** per counter (built: browser print, 58 mm layout; ESC/POS is not built, section 13).

## 2. Decisions so far

| # | Decision | Source |
|---|----------|--------|
| D1 | Multiple counters per cafeteria | you |
| D2 | Zomato + Swiggy for resident students | you |
| D3 | Cash and UPI only; no wallet in v1 | you |
| D4 | Generic 80 mm thermal printer | you / me |
| D5 | Independent project, own repo/folder and database; no school-ERP code or data | you |
| D6 | **Hosted online app with offline mode, multiple cafeterias** | you |
| D7 | PostgreSQL with row-level security as the tenant wall | me (consequence of D6) |
| D8 | Append-only sale events + custom sync, not a general replication product | me |
| D9 | Receipt numbers are per-device series, not one global sequence | me; **accepted by you** |
| D10 | Tenant = a caterer; outlet = the cafeteria in one school; the school is a customer, not a tenant | you (caterer) / me (shape) |
| D11 | You host and operate the server | you |
| D12 | **Revised.** The login picks the tenant, not the address: a manager's email is globally unique and belongs to one tenant; session tokens, enrolment codes and device credentials already carry the tenant id. A tenant may have an optional operator-assigned subdomain (`<subdomain>.<BASE_DOMAIN>`), used only to show its name and logo on sign-in screens; nothing is refused because of the address. Enrolled tablets fetch the logo by credential (`/device/logo`), so they work on the bare domain. A manager sets the tenant logo (PNG/JPEG/WebP up to 256 KB, no SVG), shown on sign-in screens, the counter header and the receipt. Original D12 (subdomain decides the tenant) reversed on your recommendation: one address and one TLS certificate suffice, and a wrong address can no longer lock a manager out | you |
| D13 | **Product scope widened (2026-11-06): cafes and restaurants, not only school cafeterias.** One product, configured per outlet. A school cafeteria is the simplest configuration (counter service, one default table). "Cafeteria" elsewhere in this file means that configuration; the design sections are otherwise unchanged | you |
| D14 | **Tables are order slots.** A table is a named slot holding at most one open order. Every outlet has tables: a cafe or cafeteria has a default table (say `T1`) that is pre-selected, so counter service has no table step; the cashier can park an order (stuck payment, customer left to fetch cash) by moving to another table (`T2`) and a "held" badge shows it. A restaurant turns on the table map (`outlet.table_mode = map`) and keeps its tables saved. Same Sell screen, Pay dialog and receipt in both | you |
| D15 | **Open orders are sums of line events, not rewritten rows.** Add, change quantity, remove and void of a line are events (section 7.5), so two devices adding to the same table offline merge by union instead of the last writer winning. Preserves D8 (append-only facts). Rejected: one-owner-per-order, which blocks waiter handoff and a second counter | me; **accepted by you** |

| D16 | **Quick codes (2026-11-06).** Each category has a text code (`01`) and each item a text code unique within its category (`02`); the typed code is the two joined (`0102`). Digits-only search matches the code prefix, Enter adds an exact match, tiles show the code. Text not number (leading zeros); **width fixed at 2 + 2 in v1** (a per-tenant setting is a later decision; at most 99 categories per tenant and 99 items per category); moving an item changes its code, so the manager screen warns first; codes are assigned automatically when omitted. Part of phase 12 (column on `category` and `item`, fixed in the original migration while no real tenant exists) | you |
| D17 | **Menu browsing: tags and a diet field, no category hierarchy (2026-11-06).** Categories stay flat (up to 99 items each, so codes and billing speed are unchanged). `item.diet` is `veg`, `egg`, `non_veg` or unset (exclusive; shown as a green or red dot). Everything else (Chinese, South Indian, Jain, Spicy) is a free per-tenant tag, many per item. The counter shows one optional filter row (All, Veg, Non-veg, tags); nothing is selected by default; tags never affect price, GST, codes or the cart. Nested categories were considered and set aside; they can be added later on top. Phase 12 step 2b | you |
| D18 | **Open-order rules (2026-11-06).** A line that arrives after its order was paid is split off into a new open order on the same table, flagged `late_lines`, so a paid sale is never edited. Any signed-in staff at the outlet, on any of its devices, may add to, change or remove lines of an open order (this is what makes waiter handoff and a second counter work); a waiter's "own orders only" rule for *paying and voiding* is unchanged | you |

## 3. Scope

**In v1**
- Tenant onboarding: create a cafeteria, its outlet(s), counters, users, devices.
- Menu: categories, items, per-channel prices, availability.
- Offline-capable counter sale: cart, cash/UPI/split, change, receipt, void.
- **Tables and running orders (D13 to D15, phase 12):** per-outlet table list, default table for counter service, table map for restaurants, park/move an order, order lines as events, a "held" indicator.
- Sync engine with explicit conflict rules; visible sync status on every counter.
- Shift open/close with cash reconciliation; day close; reports; CSV.
- Online order queue (manual provider first), outbox for provider status pushes.
- Two tenant roles plus a platform super-admin.
- Nightly backup, audit trail.

**Out of v1**
- Wallet, ERP/fee-ledger integration, inventory/purchasing.
- **Next after tables (not v1):** kitchen tickets (KOT) and kitchen/bar printers, item modifiers and variants, split bill, merge tables, service charge and tips, waiter handhelds as their own device kind.
- Subscription billing and payment collection from cafeterias (tenants are created by you; billing designed in phase 11).
- Dynamic per-order UPI QR (phase 10).
- Peer-to-peer sync between counters on the same LAN while the internet is down (see section 7.9).

## 4. Tenancy model

```
platform
 └─ tenant            (the paying organisation: a school, or a catering company)
     └─ outlet        (one cafeteria; has timezone, GSTIN, UPI VPA, business days)
         ├─ counter   (a till position; has a printer config)
         ├─ device    (an enrolled tablet/PC bound to one counter)
         └─ user      (cashier / manager; may be limited to certain outlets)
```

- A tenant may have several outlets (a school with two canteens; a caterer serving three schools).
- **Everything tenant-scoped carries `tenant_id`**, and every such table has row-level security reading `app.current_tenant_id()`.
- **The one invariant:** it must be impossible to obtain a database handle that is not tenant-stamped. Concretely: the app connects as a non-owner role with `NOBYPASSRLS`; tables are `FORCE ROW LEVEL SECURITY`; the stamp is set with `set_config(..., is_local => true)` inside a transaction so it dies with the transaction and cannot leak through the connection pool. A test per table proves tenant A cannot read or write tenant B.
- Tenant for an *inbound webhook* is resolved from the provider credential, never from the payload.
- A platform super-admin console (you) sits outside tenant scope, uses a separate role, and every action in it is audited.

## 5. Users and permissions

| Capability | Waiter | Cashier | Manager | Platform admin |
|---|---|---|---|---|
| Log in with PIN on an enrolled device | yes | yes | yes | — (separate login) |
| Open/close own shift | no | yes | yes | no |
| Create / edit an *open order* (own orders only for a waiter) | yes | yes | yes | no |
| Take payment, print receipt | **no** | yes | yes | no |
| Reprint receipt (marked DUPLICATE) | no | yes | yes | no |
| Void an *open* sale | own open orders | yes | yes | no |
| Refund a paid sale of their own open shift (re-PIN, reason; Q15) | no | yes | yes, if it is their shift | no |
| Void a *paid* sale | no | no | yes, with reason | no |
| Accept / reject / ready online order | no | yes | yes | no |
| Edit menu, prices | no | stock toggle only | yes | no |
| All reports for the outlet, close day | no | no | yes | no |
| Enrol/revoke devices, manage users, provider settings | no | no | yes | no |
| Create tenants/outlets, impersonate for support | no | no | no | yes (audited) |

**Waiter (decided):** takes orders; a cashier takes the payment. A cashier can do
both. A waiter signs in with a PIN on the shared counter device by default; a
separate waiter handheld is *optional* and not built (it would be a new device
kind bound to an outlet, not a counter). Web login is for managers only. In code
the permissions are `staff` (waiter, cashier, manager), `till` (cashier, manager)
and `manager`; the matrix is tested in `apps/api/test/permissions.test.ts`. The
scope rule "a waiter touches only their own open orders" applies to paying and voiding (D18).

Every route that takes an id checks both *permission* (what) and *scope* (whose
record: same tenant, same outlet, and for a cashier the shift they own). Each
route declares its scope rule, and a test enumerates all routes and fails if one
has no declaration.

## 6. Architecture

```
 Counter (PWA)                                      Cloud
 ┌──────────────────────────┐                ┌───────────────────────────┐
 │ UI (React)               │                │ Fastify API               │
 │ Local DB (IndexedDB)     │ ── push ─────► │  /sync/push  /sync/pull   │
 │  menu snapshot, users,   │ ◄── pull ───── │  auth, devices, reports   │
 │  open shift, sales,      │ ◄── SSE ────── │  webhook receivers        │
 │  outbox                  │                │ PostgreSQL (RLS)          │
 │ Service worker (app code)│                │ Provider adapters+outbox  │
 │ Print driver (section 13)│                │ Object store for backups  │
 └──────────────────────────┘                └──────────▲────────────────┘
                                                        │ webhooks
                                              Zomato / Swiggy (partner access)
```

| Layer | Choice | Note |
|---|---|---|
| Language | TypeScript, Node 22 | one language client and server; shared types package |
| API | Fastify + zod | versioned (`/v1`), see 7.8 |
| Cloud DB | PostgreSQL, RLS | section 4 |
| Client DB | IndexedDB via a thin wrapper (Dexie or similar) | chosen at build time |
| Client app | Vite + React PWA, service worker caches app shell | installable, full-screen on tablets |
| Realtime | SSE for online orders and menu-change nudges; polling as fallback | |
| Money | integer paise everywhere | no floats |
| Time | UTC `timestamptz`; business day computed in the outlet's timezone | |
| Tests | `node:test` (tablet and shared run it too); server tests against real Postgres; client sync tests with fault injection | |
| Hosting | **your own server** (D11; provider/region open, Q4) — a single small VM + managed or self-run Postgres is enough at this scale | |

**Why a custom sync, not a replication product (D8).** Almost all writes are
*append-only facts* (a sale happened, a payment was taken). Facts don't conflict;
they just need to arrive exactly once. The only mutable data (menu, prices,
users, settings) flows one way, cloud → device. That makes a small purpose-built
sync both simpler and easier to prove correct than adopting a general
multi-writer replication engine. (CouchDB/PouchDB, PowerSync, ElectricSQL and
similar exist; I haven't evaluated their current state, and could be persuaded if
you'd rather buy than build.)

## 7. Offline-first design

### 7.1 What works offline
Login (cached), open shift, sell, take cash/UPI, print, void own open sale, close
shift, view own shift's sales. **What needs the internet:** receiving online
orders, pushing status to providers, manager reports, menu/price changes arriving,
device enrolment, refunds of already-synced sales (7.6).

### 7.2 Device enrolment
A manager enrols a device with a one-time code; the device receives a long-lived,
revocable device credential and is bound to one outlet and counter. Unenrolled
browsers cannot sell. Revocation takes effect at the device's next successful
contact, and the device also self-locks after **N days offline** (default 7,
configurable) until it syncs — bounding the damage of a lost tablet.

**Device management (built):** a manager mints a single-use enrolment code (15 minutes, optional label) for a counter at an outlet they run; the tablet redeems it for a credential that is stored only as a hash. Managers can list, relabel and revoke their outlets' devices and cancel an unused code; all of it is scoped to their own outlets and audited. Devices report `last_seen_at`; `app_version` is filled in by sync (phase 4).

**Staff accounts (built):** managers create cashiers and waiters (not other managers, which is a platform action) for outlets they run, reset PINs, rename and deactivate them. A person is manageable only if *every* outlet they work at is one the manager runs. PINs are 6 to 8 digits, refusing repeats, runs and short repeating blocks (`pinProblem` in `packages/shared`), stored as an scrypt verifier, and never written to the audit trail.

### 7.3 Offline sign-in
The pulled snapshot includes, for this outlet's users only, a salted slow-hash
PIN verifier and role. The device checks the PIN locally. Failed attempts are
rate-limited locally and the verifier set refreshes at every sync. A PIN change or
deactivation made in the cloud reaches the device at next contact — an
acknowledged window, bounded by 7.2.

### 7.4 Pull: reference data (cloud → device)
Menu, prices, channel prices, users/verifiers, outlet settings, printer config.
Every change bumps a per-tenant monotonic `version`. The device sends its cursor;
the server returns everything newer (inserts, updates, tombstones). Pull is
idempotent and resumable. Each sale records the `menu_version` it was rung up
under, so a disputed price can be traced.

### 7.5 Push: events (device → cloud)
The device never edits "sale rows" remotely; it appends **events** to a local
**outbox**, each with a client-generated UUID (v7, time-sortable), the device id,
a per-device sequence number, a schema version, the device's local timestamp, and
a payload:

- `sale.created` (with lines, snapshotted names and prices)
- **Built (phase 12):** `order.line_added`, `order.line_changed` (quantity), `order.line_removed`, `order.moved` (to another table), each carrying the sale id and a line id. The open order is the fold of its line events; two devices' adds merge by union, a remove or quantity change applies to the line id it names, and a payment closes the order at the lines it has seen (later-arriving lines become a flagged adjustment, like a late sale in 7.6). Needs schema version 2 and the N-1 path of 7.8 for the first time.
- `payment.taken`
- `sale.voided`
- `shift.opened`, `shift.closed` (with the counted cash)
- `print.reprinted`, `online_order.status_changed`

`/sync/push` accepts a batch; the server processes each event **in a transaction,
idempotently on the event UUID**, and returns a per-event result: `applied`,
`duplicate` (already had it — treated as success), or `rejected` with a reason.
The device deletes an outbox entry only on `applied` or `duplicate`. A crash, a
dropped response, or a retry therefore cannot lose or double-post anything.
Per-device sequence numbers let the server detect gaps (a missing event) and
refuse to apply later ones out of order for the same entity.

### 7.6 Conflict rules (explicit, because "last write wins" is not an answer)

| Situation | Rule |
|---|---|
| Item price/name edited in cloud while a device sold offline at the old price | The sale stands at the price it was rung up at. Facts are not rewritten. |
| Item deactivated/out of stock in cloud, device sold it offline | Sale accepted. It's flagged in the report ("sold while unavailable") — never rejected, because the food was already handed over and paid for. |
| Two devices offline both sell the last portion | Both accepted; stock is only a toggle in v1, not a count. |
| Cashier voids an *open* sale offline | Local event; applied on sync. |
| Manager voids a *paid, already-synced* sale; cashier refunds one (Q15) | **Online only.** Requires the cloud's current state; offline refunds are not offered. |
| Manager voids a paid sale that is *not yet synced* | Allowed on the same device; the pair of events syncs in order. |
| Events arrive after the business day was closed | Accepted into a **late-arrival adjustment** attributed to the original day, flagged, and surfaced on the next day's close screen. The closed day's frozen totals are not edited. |
| Device clock is wrong | Server stores `received_at` and the device's claimed time; skew over 5 minutes is flagged. Ordering within a day uses device sequence, not wall-clock. |
| Same user active on two devices | Allowed; shifts are per device. |
| Device revoked while holding unsynced events | Events are still accepted if their enrolment was valid when created (the credential covers the period up to revocation time as known to the server); the manager is alerted. |

### 7.7 Receipt numbers without a global sequence (D9)
A gap-free, globally sequential number cannot be issued offline. Instead each
receipt is numbered **`<counter-code>-<yyyymmdd>-<n>`**, e.g. `C2-20261030-0147`,
where `n` is a gap-free counter held *on the device* per business day. Gap-free
**per device per day** is verifiable: the server checks that `n` runs 1…k with no
holes. A global running total for the day is computed at read time. If your
accounting needs one unbroken series across counters, that is incompatible with
offline operation. The user accepted the per-counter series (D9).

### 7.8 Version skew
A tablet may stay offline through a server upgrade and a new app release.
Rules: events carry a schema version; the server supports the **current and
previous** event schema versions (N-1) and upgrades old ones on ingest; the
service worker shows "update ready", and a sale is never interrupted by an
update. A device on an unsupported version can still *push* its outbox (that path
is kept stable and tiny) but cannot start new sales until updated.

### 7.9 What offline cannot give you
- **Counters don't see each other while the internet is down.** Each keeps
  selling independently; the total reconciles when they reconnect. Peer sync over the LAN was deliberately left out of v1; it would cost real effort and the facts-only model means it is rarely needed.
- **Unsynced data lives on one device.** If it is lost or its browser storage is cleared before syncing, those sales are gone. Mitigations: sync as often as connectivity allows, a persistent "N unsynced sales — last sync 14:02" banner, a shift slip printed at shift close with totals to check against, request persistent browser storage, and a forced sync (or explicit warning) before shift close. Browser-storage eviction policies differ by platform (iOS Safari is stricter); I recommend Android/Chrome or Windows/Chrome-or-Edge counters (unverified in detail, section 16).
- **Local data is not strongly protected.** Browser storage on a device is readable by someone with that device's profile. We therefore store no student PII, only sales, menu, and PIN verifiers.

### 7.10 Testing the sync (non-negotiable)
Fault-injection tests: drop the response after the server applied; duplicate
batches; reorder; kill the app mid-batch; skewed clock; stale schema version;
close the day with a device holding unsynced events; revoke a device mid-outbox;
two devices selling concurrently. Property: *after any sequence of faults and
eventual connectivity, cloud totals equal the sum of what cashiers actually did,
exactly once.* A mutation check proves the tests fail if idempotency is removed.

## 8. Data model

Naming: `snake_case`, singular, `id uuid`, amounts `*_paise bigint`. Every table
below has `tenant_id` with RLS unless noted.

**Tenancy and access:** `tenant`, `outlet(tenant_id, name, timezone, gstin, upi_vpa)`, `counter(outlet_id, code, printer_config)`, `device(outlet_id, counter_id, credential_hash, enrolled_at, last_seen_at, revoked_at, app_version)`, `user(name, pin_verifier, role, active)`, `user_outlet(user_id, outlet_id)`.

**Reference (versioned for pull):** `category`, `item`, `item_price(item_id, channel, price_paise, gst_rate_bp)`, `item_channel_map(item_id, channel, external_id)`; each row has `version bigint` from a per-tenant sequence and `deleted_at` for tombstones.

**Outlet-specific menus and pricing (decided):** resolution order, most specific first: counter override > outlet override > catalogue. `outlet.menu_mode` (`all` / `listed`), `outlet_item(outlet_id, item_id, available, listed nullable)` (`listed` is NULL = "no opinion" so a stock toggle never lists an item), and `outlet_price(outlet_id, item_id, channel, price_paise)` so each outlet can price counter and aggregator channels differently. A counter can only narrow what its outlet shows. `outlet.gst_enabled` gates GST (see Q3). One resolver, `resolveMenu()` in `packages/shared/src/menu.ts`, serves the tablet and the server.

**Counter-specific menus (decided):** `counter.menu_mode` (`all` = whole catalogue minus hidden items; `listed` = only listed items) and `counter_item(counter_id, item_id, listed, price_paise nullable)`. `price_paise` overrides the *counter-channel* price at that counter only; the GST rate is always the item's. A device pulls only its own counter's rules. The resolution rules live once, in `packages/shared/src/menu.ts` (`resolveCounterMenu`), used by both the tablet and the server. Prices are **tax-exclusive**: `exclusiveLine()` in `packages/shared/src/money.ts`.

**Tables (built, phase 12):** `outlet.table_mode` (`default` | `map`), `dining_table(outlet_id, code, label, sort, active, is_default)` with one default per outlet; `sale.table_id` nullable; occupancy is derived (a table is busy when it has an open sale), never stored. Two open sales on one table are allowed (offline duplicate) but flagged.

**Trading:**
- `business_day(outlet_id, date, closed_at, closed_by)`
- `shift(outlet_id, device_id, user_id, opened_at, closed_at, opening_cash_paise, counted_cash_paise, expected_cash_paise, variance_paise)`
- `sale(id = client uuid, outlet_id, business_day_id, shift_id, device_id, channel, status, receipt_no, device_seq, menu_version, subtotal_paise, tax_paise, total_paise, created_at_device, received_at, void_reason, flags text[])`
- `sale_line(sale_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise)`
- `payment(sale_id, method[cash|upi|aggregator], amount_paise, tendered_paise, change_paise, upi_ref)`
- `refund(sale_id, method[cash|upi], amount_paise, reason, shift_id, device_id, refunded_by, refunded_at)`: one row per
  payment method of a whole refunded sale, `UNIQUE(sale_id, method)`, insert-only; a cash refund names its drawer's shift.
  Refund reasons offered to the cashier: `tenant_setting.refund_reasons` (built 2026-11-15, [refunds-plan](docs/refunds-plan.md))
- `sync_event(id = client uuid, device_id, device_seq, kind, schema_version, payload jsonb, received_at, result)` — the idempotency ledger; `UNIQUE(device_id, device_seq)`

**Online orders:** `online_order(sale_id, provider, external_order_id, status, accept_by, customer_label, delivery_note, raw_payload)` with `UNIQUE(tenant_id, provider, external_order_id)`; `online_order_event`; `integration_outbox`; `provider_credential(tenant_id, outlet_id, provider, secret_ref)`; `settlement_import`, `settlement_line`.

**Audit:** `audit(at, actor_kind, actor_id, action, entity, entity_id, detail)` — append-only; the application role has `INSERT, SELECT` only.

### Invariants (each gets a test)
1. Tenant A can never read or write tenant B's rows, on any table, through any route (RLS test per table).
2. A sale event is applied at most once and at least once: totals equal what cashiers did.
3. A paid sale's payments sum to its total (cash may exceed by `change_paise`).
4. Paid sales are never deleted or edited; they are voided or refunded.
5. Receipt `n` is gap-free and unique per device per business day.
6. A closed day's frozen totals never change; late events become flagged adjustments.
7. `(tenant, provider, external_order_id)` is unique: a re-delivered webhook cannot create a second order.
8. `audit` cannot be updated or deleted by the application role.

## 9. Order and payment lifecycles

**Counter sale:** `open → paid → refunded (cashier of the shift, Q15) | void (manager)`, and `open → void`. The receipt number is assigned at payment, so abandoned carts leave no gaps. Abandoned open sales are auto-voided at shift close.

**Online order:** `received → accepted → preparing → ready → handed_over`, with `rejected`, `cancelled`, and `expired` (unaccepted by `accept_by`). Each adapter maps our states to the provider's.

**Shift:** `open → closed`. The cashier enters the counted cash *before* seeing the expected figure (blind count), to avoid anchoring.

## 10. Counter workflow

1. **Sync bar** (always visible): online/offline, unsynced count, last sync time.
2. Login: user tile + PIN pad; 5 failures → 5-minute lock.
3. Open shift: opening cash.
4. **Sell:** category tabs, big item tiles (out-of-stock greyed), cart, total, *Pay*.
5. **Pay:** cash keypad with change due; UPI shows the outlet's QR and amount; split allowed.
6. Done: receipt prints, drawer opens (cash), back to Sell.
7. **Online orders:** badge + sound on new order; cards sorted by `accept_by`; one-tap *Accept / Ready / Handed over*; reject needs a reason. Shows "needs internet" when offline.
8. Today: shift's sales, reprint, void (if permitted).
9. Close shift: blind count → variance; forced-sync prompt; shift slip printed.
10. Manager area (online): menu, prices, users, devices, providers, reports, close day.

Usable at 1024×768; no scrolling needed to take a payment; destructive actions confirm.

## 11. Zomato / Swiggy integration

**Assumption:** each cafeteria is (or will be) a listed outlet on the platforms, and
resident students order for delivery within campus. If you instead mean an internal
hostel-ordering channel, this section changes (Q1).

**Constraint:** neither platform, to my knowledge, offers a self-serve public API;
order feeds and menu sync go to approved partners or certified integrators under
an agreement, with credentials per outlet. I have **not** verified current
programmes, eligibility for a school outlet, endpoints, or payloads (section 16).
In a multi-tenant product this compounds: each cafeteria needs its own onboarding
and credentials, or you go through a single middleware integrator that fronts both
platforms.

**Design that survives the uncertainty:** an adapter boundary.

```ts
interface OrderProvider {
  id: 'zomato' | 'swiggy' | 'manual';
  parseInbound(raw: unknown): NormalisedOrder;
  accept(orderId: string, prepMinutes: number): Promise<void>;
  reject(orderId: string, reason: string): Promise<void>;
  markReady(orderId: string): Promise<void>;
  setItemAvailability(externalItemId: string, inStock: boolean): Promise<void>;
  setOutletOpen(open: boolean): Promise<void>;
}
```

- **Inbound** (webhook or poll): verify signature → resolve tenant/outlet from the provider credential → store `raw_payload` → upsert `online_order` on the unique key → map lines via `item_channel_map` → create a `sale` with `channel = provider` → push to that outlet's counters over SSE. Unmapped items don't drop the order; they appear flagged for the manager.
- **Outbound** via `integration_outbox` with retry/backoff; a provider outage never blocks the kitchen.
- **Payment:** `method = aggregator`; the platform pays the school later minus commission, so these are *gross* sales. A **settlement import** (CSV/Excel) matches payouts to orders and flags missing, extra and mismatched lines.
- **Menu/stock:** manager marks out-of-stock once; it propagates to each platform where an API exists, else is a documented manual step.
- **Manual provider:** a cashier keys in an order read off the platform's own app. Same queue, same books. **This is the realistic day-one mode** and needs no partner approval.
- **Hostel delivery:** `customer_label` ("Block B, Room 214") and `delivery_note` are on the order card and handover slip. Stored minimum only; no student roster.
- **Time limits:** countdown to `accept_by`, alert, and louder escalation in the final 30 seconds. Online orders need internet by nature, so an offline cafeteria simply receives none; the banner says so.

## 12. UPI and cash

**Cash:** drawer kick on cash payment; change on screen; shift reconciliation.

**UPI v1: static QR + manual confirmation.** The screen shows the outlet's QR built
from its configured VPA with the exact amount in the `upi://pay` link; the cashier
confirms the credit on the school's receiving app/soundbox and may record the last
4 digits of the reference. Works fully offline from our side and needs no gateway.
**Weakness:** a customer can show a fake success screen; confirmation must be on
the *receiving* device. **Later (phase 10):** a gateway issues a per-order QR and
webhooks success — automatic and reconcilable, but needs internet, a gateway
account per cafeteria, and fees.

## 13. Receipt printing and hardware

**Hosting changes the print problem.** A cloud server cannot reach a printer on a
cafeteria LAN, and a browser cannot open a raw TCP connection to a LAN printer.
The counter device must print itself. Options:

| Option | Raw ESC/POS + drawer kick | Notes |
|---|---|---|
| A. Browser print (`window.print`) to an installed printer driver, 80 mm CSS | no drawer, formatting limited | works anywhere, zero setup; **ship this first** |
| B. WebUSB / WebSerial to a USB printer (Chrome/Edge desktop, Android) | yes | browser-support dependent; per-device permission prompt |
| C. Web Bluetooth to a BLE printer (Android Chrome) | yes | not on iOS; pairing is per device |
| D. Tiny local **print relay** app on a counter PC (receives jobs from the PWA over localhost/LAN, sends to printer on TCP 9100 or USB) | yes | most reliable; one more thing to install |

**Recommendation:** start with A so every counter prints on day one; add B for
USB printers on Windows/Android Chrome counters; offer D only for sites needing
LAN printers or shared printers. Hardware: **80 mm thermal, ESC/POS, USB (and
Ethernet if you may want D), RJ11 cash-drawer port, auto-cutter.** Commonly
sold in India: TVS RP3160 Gold, Epson TM-T82 series, Rongta RP326/RP332,
Xprinter XP-N160II — I recommend the class of device, not a model, and haven't
verified pricing or local stock. Because B/C/D support varies by browser and OS,
**printing must be tested on the actual counter hardware** before rollout.

- Receipts are rendered on the device from the sale record (so printing works offline). Print jobs and failures are tracked locally; a failed print never fails the sale; *Reprint* prints "DUPLICATE" and logs an audit event.
- **Devanagari:** thermal printers' built-in code pages rarely render Hindi, so Hindi means bitmap printing (works, slower). English-only avoids it (Q6).
- Content: cafeteria name, GSTIN if applicable, date/time, receipt no., counter, cashier, lines, tax, total, payment and change, footer. Online orders also print a handover slip.

| Per counter | Notes |
|---|---|
| Tablet or PC (10"+ touch) | Android/Chrome or Windows/Chrome-Edge recommended |
| Thermal printer + optional cash drawer | as above |
| UPS for router and counter | power cuts are the commonest failure |
| Reliable Wi-Fi/4G fallback | a cheap 4G hotspot as backup keeps sync and online orders alive |

## 14. Reports and day close

**Day close (manager, online):** blocks while any shift is open, any sale is open,
or any enrolled device has unsynced events *known to the server* (a device shows
its last-seen age and unsynced count at last contact); shows cash variance per
counter, UPI total, online gross, voids/refunds, late-arrival adjustments from the
previous day; freezes totals. Because a device can be silently offline, close
shows "last heard from: 2 h ago" per device so the manager decides knowingly.

**Reports (tenant- and outlet-scoped):** sales by day/counter/cashier/channel/
category/item, hourly heat, voids and refunds with reasons, cash variance by
cashier, sold-while-unavailable, online accepted/rejected/expired, settlement
mismatches, sync health. CSV export. Today's figures are labelled provisional.
**Platform admin:** per-tenant usage and health, never raw sales without audit.

## 15. Security, privacy, audit

- **Isolation:** section 4. The most important property of a multi-tenant product; tested on every table and every route.
- **Auth:** manager web login with strong password + optional TOTP; counter PIN on enrolled devices; device credential hashed server-side; lockouts and rate limiting.
- **Authz:** permission *and* scope on every id-taking route (section 5), enforced by a declared-scope test.
- **Transport:** TLS everywhere; webhook endpoints verify provider signatures, enforce replay protection (timestamp + dedupe), and are rate-limited; tenant derived from credentials.
- **Data minimisation:** no student roster or ERP data; only the labels the platforms send. Local device storage holds menu, sales, PIN verifiers.
- **Hosting data:** sales data of many cafeterias lives on your server. That is a deliberate product decision (D6) with obligations: where it is hosted, retention, tenant export/deletion on request, breach handling. Indian data-protection obligations may apply; **confirm with a lawyer**, I have not assessed them.
- **Secrets:** provider credentials and VPAs in a secret store, never in the repo or logs.
- **Audit:** append-only, tenant-visible to managers; platform-admin actions logged separately.
- **Development hygiene:** during development, no project data is pasted into outside services and no documents are published to hosted services. Deploying the product to the user's own server is the product's runtime and is decided (D11).

## 16. Unverified assumptions

1. Zomato's/Swiggy's current partner programmes, eligibility for school outlets, API shape, and whether per-tenant onboarding or a middleware integrator is required.
2. Whether campus-restricted delivery listings are permitted.
3. Browser/OS support and behaviour for WebUSB, WebSerial, Web Bluetooth, IndexedDB persistence and eviction on your actual tablets.
4. Specific printer models' variants, pricing, availability.
5. GST treatment of cafeteria sales and aggregator commission; whether per-device receipt series satisfies the school's/auditor's requirements.
6. Indian data-protection and hosting obligations for a multi-school service.
7. Suitability of buying a sync product versus the custom sync in D8.

## 17. Open questions

*Resolved:* tenants are a caterer (D10); per-counter receipt series accepted (D9); you host (D11).

1. **Zomato/Swiggy:** *partly resolved:* outlets are listed on the platforms; onboarding is per outlet. Still open: partner contact and API access (phase 9 is gated on it).
2. Roughly how many outlets and counters in year one? (Sizes hosting; a single VM is plenty for dozens.)
3. **GST — provision made, specifics deferred (user's decision):** the model carries `outlet.gst_enabled` + `outlet.gstin` (a GSTIN is required to enable, format-checked in the API and the database), `item.hsn_code` (optional) and a per-item `gst_rate_bp`. A GST-disabled outlet charges 0% whatever the item rate. Still to learn before the receipt is designed: exact receipt/invoice layout, whether the caterer or the school holds the registration, composition-scheme or not, and whether GSTIN checksum validation is wanted.
4. **Hosting (needed before phase 11):** which provider/region, and who handles OS patching, TLS and backups storage?
5. Does the caterer need consolidated reports across all its schools (assumed yes, and built in phase 8) and does each school's management need its own read-only view of its outlet?
6. *Resolved (phase 5):* receipts are English only for now; Hindi would need a code page or bitmap printing.
7. Counter hardware: Android tablets, Windows PCs, or mixed? Existing printers?
8. Do tenants pay you (subscription), and when must billing exist?
9. *Resolved (phase 3):* 7 days by default, a per-tenant setting (`offlineDays`); enforced on the tablet since 2026-11-15 (`apps/counter/src/lock.ts`).
10. *Resolved:* menus are **not** date-specific. Menu and pricing are set **per outlet** (the user's "cashier-specific" means outlet), with optional narrowing and a price override per counter (section 8). **Aggregator prices differ** from counter prices, per channel and per outlet. Pricing is **tax-exclusive** (GST added on top, rounded once per line); the GST rate stays with the item.
11. Is an accountant/read-only role needed?
12. (D13) Which segment is the first paying customer: counter-service or dine-in?
13. (D13) Does a restaurant need kitchen tickets (KOT) in the first pilot?
14. (D13) GST and service-charge rules for restaurants (extends Q3).
15. *Resolved (2026-11-15, revised the same day):* **refunds** are of a whole paid counter sale only (`paid → refunded`),
    online, with a reason, audited. **The cashier** refunds a sale of **their own open shift**, on the tablet of that
    shift, after **typing their PIN again** (the sign-in lockout counts those attempts). So cash goes back out of the
    drawer it went into (that drawer's expected cash drops); UPI is recorded as paid back outside the app. Sales of
    other or closed shifts are not refundable yet; a manager path for them is a later decision. The reason is picked
    from a list the manager keeps in Settings (up to 10) or typed. **Built 2026-11-15**, all three steps:
    [docs/refunds-plan.md](docs/refunds-plan.md).
16. *Resolved (2026-11-15):* online orders that end `rejected`, `cancelled` or `expired` are reported as a separate
    "online not completed" line on the outlet's local date they were received, beside the cashier void count, not in it.
17. *Resolved (2026-11-15):* **discounts** are one bill discount (% or ₹) given at Pay on a counter sale, before GST,
    spread over the lines; the cashier gives it alone up to a manager-set cap (default 0 = off), with a reason from a
    manager-kept list or typed; works offline, and the server flags a discount over the cap. No per-item discount or
    manager override in v1. Built 2026-11-15 (all steps): [docs/discounts-plan.md](docs/discounts-plan.md).

## 18. Operations

- **Environments:** local dev with Docker Postgres and seed tenants (two, so isolation tests are meaningful); staging; production.
- **Deploy:** containerised API + Postgres; migrations numbered `0001…`, additive only once any tenant holds real data (the dev-only "edit in place and reseed" shortcut ends at first real tenant — decide the cut-over explicitly).
- **Backups:** automated nightly dump + point-in-time recovery, stored in a separate location; a scheduled restore test (an untested backup is a hope). Per-tenant export for offboarding.
- **Monitoring:** API errors, sync rejection rate, per-device last-seen, outbox backlog, webhook failures, DB health; alert when a device unsynced > X hours.
- **Support:** audited impersonation, a "device health" view, a runbook for lost device, bad clock, stuck outbox, and stale app version.

| Failure | Behaviour |
|---|---|
| Counter offline | keeps selling; banner shows unsynced count; syncs on reconnect |
| Response lost after server applied | retry returns `duplicate`; no double post |
| Printer fails | sale completes; reprint available |
| Device lost/stolen | revoke in console; it self-locks after N offline days |
| Device storage cleared with unsynced sales | those sales are lost — hence frequent sync, shift slip, forced sync at shift close |
| Server outage | counters continue offline; online orders pause; outbox drains after |
| Provider webhook duplicates | unique key + idempotency |

## 19. Delivery phases

Rough single-developer estimates made at the start, not commitments; status is in section 0.1.

| # | Phase | Outcome | Effort |
|---|---|---|---|
| 1 | Foundation | Project scaffold, Docker Postgres, migrations, **tenant isolation (RLS) with a two-tenant test harness**, auth, device enrolment, scope-declaration scaffolding | 5–7 d |
| 2 | Menu admin + onboarding | Tenants/outlets/counters/users, categories, items, channel prices, versioned pull | 4–5 d |
| 3 | Offline counter sale | PWA shell, local DB, cart, cash/UPI/split, local receipt numbering, local outbox, offline PIN | 7–9 d |
| 4 | **Sync engine** | push/pull, idempotent ingest, gaps, conflict rules, N-1 schema, fault-injection suite | 7–10 d |
| 5 | Printing | browser print first; WebUSB for USB; relay only if needed; reprint | 3–5 d |
| 6 | Shifts, day close | blind count, forced sync, day freeze, late-arrival adjustments | 4–5 d |
| 7 | Online orders (manual provider) | queue, lifecycle, SSE, outbox, settlement import | 5–7 d |
| 8 | Reports | section 14, CSV | 3–4 d |
| 9 | Aggregator adapters | real Zomato/Swiggy — **gated on partner access** | 5–10 d, unknown |
| 10 | Dynamic UPI (optional) | gateway QR + webhook | 3–5 d |
| 11 | Platform admin, billing, hardening | super-admin console, usage, backups/restore drill, rate limits, runbook | 6–9 d |
| 12 | **Tables and running orders** (D13 to D15) | `dining_table`, default table and table map, park/move, line events (schema v2, N-1), Sell screen redesign for counter and table modes, held badge, fault-injection tests for the new events | 8–12 d |

Phase 12 is numbered last but was built before phase 11 step 6, because it changed the event schema and the Sell screen.
Phases 1 and 4 are where the product succeeds or fails.

### Verification per phase
- **Tenant isolation, scope and permission gates:** tests against a real Postgres and the running server, using two tenants and each role; every gate gets a mutation check (remove the check, confirm the test fails).
- **Money, numbering, lifecycle, day freeze:** API and unit tests, one per invariant in section 8.
- **Sync:** the fault-injection suite in 7.10; also tested with real browsers toggled offline/online.
- **Webhooks:** duplicates, reordering, bad signatures, unknown items.
- **UI:** checked in a real browser at tablet size before a phase is called done; I will state which phases got that and which only got type/lint checks.
- **Printing and offline storage:** need real counter hardware; reported as *unverified on hardware* until then.

## 20. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Cross-tenant data leak | Existential for a SaaS | RLS wall, non-owner DB role, per-table and per-route tests, scope declarations |
| Sync bug double-posts or loses sales | Wrong books | Idempotent event ledger, per-device sequence, fault-injection suite |
| Unsynced data lost with the device | Lost sales | Frequent sync, banner, shift slip, forced sync at close, offline lockout |
| Aggregator access delayed/refused, per-tenant | Phase 9 stalls | Manual provider ships in phase 7 |
| Aggregator API changes | Orders silently stop | Adapter boundary, raw payload retention, last-event monitoring |
| Accounting/auditor later rejects per-device receipt series | Rework | Accepted by user (D9); revisit if GST advice (Q3) says otherwise |
| Browser printing / storage differs on real tablets | Rollout trouble | Hardware pilot at one cafeteria before the second |
| Stale app versions after upgrades | Rejected events | N-1 schema support, stable push path, update prompt |
| Fake UPI success screens | Revenue loss | Confirm on receiving device; dynamic UPI later |
| Data-protection/hosting obligations | Legal exposure | Legal review before first real tenant |
| Scope creep (wallet, ERP, inventory) | Delay | Explicitly out of v1 |
