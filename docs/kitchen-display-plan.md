<meta charset="utf-8">

# Kitchen screen (KDS) — plan

Status: **planned 2026-11-28; steps 1 (events and ingest), 2 (kitchen role, device and pull), 4a (counter side, manual Send), 5 (board) and 6 (online orders) done the same day; step 3 skipped (Q-K6); decisions Q-K1 to Q-K7 taken the same day** (end of this file). Not needed for
the first pilot; built while waiting for hosting (PLAN.md Q4). Model plan: **HIGH** for the event and ingest steps (sync, schema versions, scope), **STANDARD** for the
screens. This is the "kitchen tickets" item that PLAN.md section 3 lists as "next after tables, not v1"; it becomes phase 13.

## Goal

The people cooking see what to make, in the order it was ordered, grouped by station, and say when it is done. The cashier or
waiter sees that it is done. Nobody reads a paper slip or shouts across the counter. A cafe with one till and a restaurant
with a grill, a tandoor and a bar should both work, the first with no setup.

Not the goal: stock counts, recipes, or supplier orders (out of v1 in PLAN.md section 3).

## What exists that this builds on

| Piece | Where | Use |
|---|---|---|
| Open orders are folds of line events (`order.line_added`, `line_changed`, `line_removed`), each line has a client `lineId` | `packages/shared/src/events.ts`, D15 | Prep state is more events on the same `lineId`s; two devices cannot overwrite each other |
| Any signed-in staff of the outlet may touch an open order from any device (D18) | `apps/api/src/order-ingest.ts` | A kitchen device is just another device of the outlet |
| `GET /sync/orders` plus the payload-free `/sync/orders/stream` | `apps/api/src/routes/sync.ts`, `hub.ts` | The kitchen pulls the open orders; the stream nudges it. No new transport |
| Online orders already have `received → accepted → preparing → ready → handed_over` and a guard trigger | `db/migrations/0005_online.sql` | Zomato/Swiggy tickets use these states; the kitchen's "ready" drives them |
| Categories are flat with a text code, items carry `diet` (D16, D17) | menu tables | A station is assigned per category, overridable per item |
| Receipt printing by browser print, 58 mm | `apps/counter/src/receipt.ts` | The offline fallback ticket (below) |
| i18n table, English and Hindi | `apps/counter/src/i18n.ts` | Kitchen staff often prefer Hindi; every new string goes through `t()` |

## The hard problem: offline

PLAN.md 7.9 says counters do not see each other while the internet is down, and the server is in the cloud. A kitchen
screen fed through the cloud therefore **goes blank when the internet drops, while the counter keeps selling.** Pretending
otherwise would be the worst outcome: food ordered and paid for that the kitchen never hears about.

**Decided (Q-K3): the screen is online-only, and it says so loudly** (a full-width "NOT CONNECTED — new orders will not
appear" bar, red, plus a sound). The counter's *paper kitchen ticket when its own sync is down* is kept as an optional last
step (7), because the browser print already works offline and it is the only protection against food nobody hears about.
A LAN peer link between tablets is the real fix, and stays out of scope as in 7.9.

## Design

### Concepts

- **Station.** A named place that cooks something: Grill, Tandoor, Beverages. A tenant defines them per outlet. An outlet with
  none has one implicit station, "Kitchen", and shows everything. Each category maps to one station; an item may override.
  Mapping rides the versioned pull, so it is data, not code.
- **Fire (send to kitchen).** The act of telling the kitchen. Each time the cashier presses *Send*, the lines added since the
  last send form a new **round** of the same order. Counter service sends automatically at payment (setting
  `kitchen_send = on_pay | manual`; default `on_pay` for the default-table configuration, `manual` for table maps). A ticket
  on the screen is one round of one order for one station.
- **Line state:** `new → started → ready → served`, plus `cancelled`. Kitchen moves lines forward; "bump" marks every line of a
  ticket ready. `served` is set from the counter or waiter, or automatically when the order is paid and handed over.
- **Ticket age** is measured from the fire time; colour changes at two manager-set thresholds (default 5 and 10 minutes).

### Events (new, schema version 3 for order events, N-1 path per 7.8)

All carry `saleId`, `lineId` (or `lineIds`), `by`, `at`; all are idempotent on the event UUID like the rest.

| Event | From | Meaning |
|---|---|---|
| `order.fired` | counter or waiter | These lines were sent, as round `n` (round assigned by the pusher; ingest rejects a repeat of the same lineId) |
| `kitchen.line_started` | kitchen | Cooking has begun (optional, for stations that want it) |
| `kitchen.line_ready` | kitchen | Done and waiting to be picked up |
| `kitchen.line_recalled` | kitchen or counter | Undo of `ready` within 2 minutes (a wrong bump is the commonest mistake) |
| `order.line_served` | counter or waiter | Handed to the customer |
| `order.line_noted` | counter or waiter | Sets a line's note ("no onion"), absolute like `line_changed`; an empty note clears it. `order.line_added` also gains an optional `note` so the usual case is one event |

Rules (each becomes a test, as in phase 12):
1. A line removed or reduced after it was fired is shown on the kitchen screen as **CANCELLED** or **CHANGED -1** and stays
   until acknowledged. A silent disappearing ticket is the failure to design against.
2. A kitchen event for a line that is `removed`, or whose order is `void`, is accepted and recorded, not rejected: the food
   exists, the report should show waste. It does not change money. Prep state never touches payment, totals or receipt numbers.
3. Prep events never reorder or block `order.*` events from the same device; they use the device sequence like any event.
4. Two kitchen devices bumping the same line: first wins, the second is a `duplicate` (success), not an error.
5. A paid order's lines still show on the kitchen until `ready`; paying does not hide food that is not cooked.
6. **Notes.** Free text, at most 80 characters, plain text only (rendered as text, never as markup), no effect on price, GST,
   quick codes or totals. A note set or changed after the line was fired is shown as **NOTE CHANGED** and flashes like rule 1.
   The add-merge rule (an added item with a live line merges by `line_changed`, phase 12) must not merge a noted line with an
   unnoted one, or two lines with different notes: they stay separate lines. Notes are not printed on the customer receipt
   by default; they appear on the kitchen board, the counter's order card and the paper ticket.

Online (Zomato/Swiggy) orders enter as fired when the cashier accepts them (step 6 decision), with a countdown to the
promised time on the ticket. Bumping the last line `ready` moves the order through the existing lifecycle; no new provider code.

### Data

Fixed in the original migrations while there is no real tenant (CLAUDE.md), seeds updated in the same change:

- `station(outlet_id, name, sort, active)`, versioned and pulled. `category.station_id` and `item.station_id` nullable.
- `sale_line.note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 80)`, and a manager-kept quick-pick list
  `tenant_setting.line_notes` (up to 20, like `refund_reasons`: "No onion", "Extra spicy", "Less oil"), so the cashier taps
  instead of typing; free text stays allowed.
- `outlet.kitchen_send` (`on_pay` | `manual`), `outlet.kitchen_warn_min`, `outlet.kitchen_late_min`.
- `order_fire(sale_id, round, fired_at, fired_by, device_id)` and `sale_line.fired_round`, `ready_at`, `served_at`, `started_at`
  (set only by ingest; the fold of the events stays the source of truth and the columns are for queries and reports).
- **Role.** A new staff role `kitchen` (`user.role` CHECK, in its original migration), created by the manager like a waiter,
  with a 6 to 8 digit PIN (Q-K4, Q-K5). New permission `kitchen` (kitchen and manager); the matrix in
  `apps/api/test/permissions.test.ts` gains a column.
- **Device.** The tablet is a normal enrolled device. Add `counter.kind` (`till` | `kitchen`) and enrol it to a counter row of
  kind `kitchen`, so `device.counter_id` stays NOT NULL and the tablet never gets a receipt series or a shift. A kitchen-role
  user can sign in only on a `kitchen` device, and a till device refuses the role's PIN screen entry (tested).
- Every new table: `tenant_id`, `enable_tenant_rls`, `REVOKE DELETE, TRUNCATE`, and a cross-tenant test, as in invariant 1.
- Every new route declares its scope rule; the route-enumeration test must pass.

### Who can do what

| Action | Waiter | Cashier | Manager | Kitchen |
|---|---|---|---|---|
| Fire an order | yes | yes | yes | no |
| Start, ready, recall | no | no | yes (to fix a stuck ticket) | yes |
| Mark served | yes | yes | yes | no |
| See orders, take payment | per existing matrix | | | no payment, no prices shown |
| Edit stations, thresholds | no | no | yes | no |

Sign-in: **a PIN, like a waiter** (Q-K4, Q-K5), on the kitchen tablet, so events record who bumped. PINs stay on the tablet
for a shift (long idle timeout, set by the manager) because nobody wants to retype one with greasy hands. A permission
answers *what*; scope still checks the outlet. The kitchen board shows no prices.

### Screens

1. **Kitchen board** (new app view served from the counter bundle, route `/kitchen`, landscape, usable from a 10" tablet to a
   1080p TV, large type, high contrast, no scrolling for ten tickets):
   - one column per ticket, oldest first, a station filter at the top (a station screen shows only its station; the expediter
     "All" screen shows everything with the station as a tag);
   - ticket header: table or token number, round, channel badge (counter, Zomato, Swiggy), age timer, colour by age;
   - lines with quantity, name, diet dot, and the **note**, set in bold under the name (rule 6); tap a line to start, tap again to ready; big *Bump* for
     the ticket; a *Recall* strip for the last 5 bumped;
   - changed or cancelled lines flash until acknowledged;
   - the connection bar and a sound on a new ticket (user preference, off in a silent kitchen).
2. **Counter side:** a *Send* button on Sell for `manual` mode; the order card shows per-line state (dot) and a *Ready* badge,
   with a sound, when the last line is ready; a "Ready for pickup" list for counter service.
3. **Manager:** Settings → Kitchen (stations, category and item mapping, send mode, thresholds), and a Tablets screen entry
   for enrolling a kitchen device.
4. **Offline ticket:** a 58 mm slip with table, round, lines, time; printed by the counter when sync is down or the kitchen
   has not been heard from for N minutes (setting).
5. Later: a customer-facing "now serving" board (token numbers) — a read-only view of ready tickets, no new data.

All strings go through `t()` with Hindi entries; the kitchen board is the screen most likely to be read in Hindi.

## Steps

Order matters: the event schema first, because it is the hardest to change later.

| # | Step | Model | Done when |
|---|------|-------|-----------|
| 1 | **Events and ingest.** Schema v3, new event types (including `order.line_noted`, so the schema bumps once), fold of line state and notes, ingest rules 1 to 6, N-1 path, seed, shared and API tests, fault-injection cases (duplicate, reorder, bump after void, two kitchens bump) | HIGH | **Done 2026-11-28.** After `up:fresh:test`: DB 51/51, API 283/283 (new `kitchen.test.ts` 11/11), shared 82/82 (10 new), tablet 105/105, typecheck clean; 47 new `kds-*` mutants plus 5 updated ones, 52/52 caught (`.validation/kds1-mutants.log`). Notes below |
| 2 | **Kitchen role, device and pull.** `kitchen` role and permission, `counter.kind`, enrolling a kitchen tablet, manager creates kitchen staff, `/sync/orders` returns fired rounds, stream nudge on fire and on bump. One implicit station | HIGH | **Done 2026-11-28.** After `up:fresh:test`: API 286/286 (kitchen.test.ts 14/14), DB 51/51, shared 82/82, tablet 105/105, typecheck clean; 11 new `kds2-*` mutants plus 6 updated ones, 17/17 caught (`.validation/kds2-mutants.log`). No kitchen permission, by decision (notes below) |
| 3 | **Stations (optional, Q-K6).** `station` table, category and item mapping, Settings → Kitchen. Skip until a customer has more than one cooking place | HIGH (RLS, scope), STANDARD (screen) | RLS test per new table, route-scope test, Settings browser check at 1024 and 820 wide |
| 4 | **Counter side.** Send, auto-send on pay, line state on the order card, Ready badge and sound, served; **line notes**: a Note button on a cart or order line with the quick-pick list and free text, the manager's list in Settings, notes on the order card | STANDARD | **4a done 2026-11-28** (manual Send only, by decision; notes below). After `up:fresh:test`: API 287/287, tablet 110/110 (new `kitchen.test.ts` 5/5), shared 82/82, typecheck clean; 13/13 mutants (11 new `kds4-*`, 2 moved; `.validation/kds4-mutants.log`); `browser-kitchen-counter.mjs` 45/45 (Edge, 1024x768 and 820x1180, cashier in a cafe and waiter at a table, with a real kitchen device pushing ready); `browser-sell` 30/30 and `browser-settings` 25/25 unchanged. **4b (pay-first sales to the kitchen) not built: deferred** |
| 5 | **Kitchen board.** The screen, station filter, age colours, bump, recall, change and cancel flashing, connection bar | STANDARD | **Done 2026-11-28** (no station filter: step 3 skipped; notes below). After `up:fresh:test`: API 287/287 (kitchen pull now sends `voided`), shared 83/83, tablet 118/118 (new `kitchen-board.test.ts` 8/8), typecheck clean; 15/15 mutants (14 new `kds5-*`, 1 moved; `.validation/kds5-mutants-*.log`); `browser-kitchen.mjs` 85/85 (Edge, 1024x768, 820x1180, 1920x1080; a waiter's till and a kitchen tablet in one run, ten tickets, network cut); `browser-sell` 30/30, `browser-kitchen-counter` 45/45, `browser-tables` 56/56 (run from a copy naming `pos-postgres-1`) unchanged |
| 6 | **Online orders on the board.** Fired on accept (decided 2026-11-28, not on receipt), countdown, last ready drives the existing lifecycle | HIGH (touches the provider state machine) | **Done 2026-11-28** (notes below). After `up:fresh:test`: API 289/289 (kitchen.test.ts 17/17, 2 new), DB 51/51, shared 83/83, tablet 120/120 (kitchen-board 10/10, 2 new), typecheck clean; 14/14 new `kds6-*` mutants (`.validation/kds6-mutants.log`); `browser-kitchen-online.mjs` 35/35 (Edge, 1024x768 and 820x1180, a cashier's queue and a kitchen tablet); `browser-kitchen` 85/85 unchanged |
| 7 | **Offline ticket (optional, Q-K3).** Print when sync is down or the kitchen is silent | STANDARD | browser run with the network cut: ticket prints, sale completes, nothing is lost when sync returns |
| 8 | **Reports.** Prep time per item (fire to ready), late tickets, cancels after fire (waste) | STANDARD | **Done 2026-11-28** (per item, no station: step 3 skipped; notes below). Report test with known timestamps; `EXPLAIN` not needed at this size |
| 9 | Customer "now serving" board | STANDARD | optional; only if asked for |

### Step 1 notes (2026-11-28)

What was built, and decisions the next steps must know:

- **Versions.** Order events are versioned as one family: `ORDER_SCHEMA_VERSION = 3`, and every pre-existing order event
  type accepts 2 and 3 (`KNOWN` in `ingest.ts`). The new events exist only as 3. `payment.taken` of a running order stays
  at 2 (`ORDER_PAYMENT_VERSION`), because its shape did not change. A v2 `order.line_added` carrying a note is refused.
- **`order.fired` carries `lines: [{lineId, qty, note}]`**: what the sender saw. "CHANGED −1" and "NOTE CHANGED" are measured
  against that, not against the fold at the fire's time position, so clock skew between tablets cannot invent a change.
  `sinceFired(line)` in `packages/shared/src/order.ts` is the one rule for rules 1 and 6; the board (step 5) calls it.
- **Kitchen events are one line each** (`kitchen.line_started|ready|recalled`, `order.line_served`), so a bump is N events and
  rule 4 is per line: the second bump is recorded as applied but answered `duplicate`. A second recall, start or serve, or a
  note set to what it already is, is answered the same way. A recall more than `RECALL_WINDOW_MS` (2 min, device time) after
  the ready is `rejected:recall_too_late`.
- **Who.** Start, ready and recall need role `kitchen` or `manager` at the outlet (`not_kitchen` otherwise). The `kitchen`
  role does not exist until step 2, so for now the tests bump as the manager. Fire, serve and note need a cashier or waiter.
  A kitchen event on a line that was never fired is `rejected:not_fired`. That rejection is final rather than a deferral,
  because the board only ever shows fired lines.
- **Rule 2.** A kitchen event on a removed line or a void order is applied. Fire, serve and note on a void order, or on a line
  whose only rows are on voided sales, are `rejected:sale_void`.
- **Rule 5.** `sale_line_guard` (0004) now lets the five prep columns (`note`, `fired_round`, `started_at`, `ready_at`,
  `served_at`) change on a paid or void sale's lines. Every other column, including any added later, stays frozen (a `to_jsonb`
  comparison). A prep write also touches the root sale, so `order_visit` is stamped and other tablets pull it.
- **Merge rule.** `mergesInto` (shared) means a live line, the same item, the same note, and not yet fired. More of a fired
  dish becomes a new line for the next round. The tablet's `addToOrder` calls it, passing note `null` until step 4 adds notes.
- **Seed.** Each tenant's voided past visit now has one line that was fired, noted, cooked and then removed, plus its
  `order_fire` row. This gives the cross-tenant RLS test rows to check.
- **Fixed on the way (pre-existing, phase 12).** The server's fold (`visitEvents`) and the `/sync/orders` pull selected
  events with `type LIKE 'order.%'`, which also takes `order.voided`. The order-event parser refuses that type, so after a
  split was voided the next event of its visit hit a parse error, and the push answered 500. Both now select
  `ORDER_EVENT_TYPES`. The last test in `kitchen.test.ts` covers it, and so does the `kds-fold-takes-voided` mutant.
- **Not done here, by plan.** Step 2's pull sends the new events to tablets of the current build. An old-build tablet that
  pulls a visit holding a v3 kitchen event before it updates would refuse the page. Step 2 must decide that (filter by the
  tablet's version, or rely on the update prompt). Fold ordering of a recall against another tablet's ready, under clock
  skew, is the accepted risk in the risks table.

### Step 2 notes (2026-11-28)

What was built, and decisions the next steps must know:

- **Schema (0001, fixed in place).** `app_user.role` allows `kitchen`; `counter.kind` is `till` (default) or `kitchen`. The kind
  is set when the counter is created (`POST /outlets/:id/counters` takes `kind`) and a rename cannot change it. Both seeds
  give every outlet a kitchen counter `K1` and a kitchen user ("<outlet> kitchen" in the test fixture, "Kitchen" in the demo).
- **One rule: `TABLET_ROLES` in `apps/api/src/scope.ts`** (`till: cashier, waiter`; `kitchen: kitchen`). It decides whose PIN
  verifier a tablet pulls (`/sync/pull`), and whose name an event may carry (`order-ingest.ts` `TILL` and `KITCHEN`).
- **The device kind decides the event family** (`ingest.ts` `decide`): a kitchen tablet sends `kitchen.*` only, a till never
  does; anything else is `rejected:wrong_device_kind`, recorded. So a kitchen tablet cannot sell, pay, open a shift, open or
  change an order, fire, serve or note. This runs before the signer check.
- **Departure from the plan: no `kitchen` permission and no kitchen server session.** The board works through the device
  credential alone (pull, stream, push), and ingest judges each event's signer. `/device/pin-signin` serves tills only
  (a kitchen tablet gets the same 401 as an unknown user), so no route needs a kitchen permission yet. `staff` now excludes the
  `kitchen` role, in case a kitchen session is ever created. The matrix in `permissions.test.ts` has a kitchen column, all false.
  A route that needs one (step 6 or a manager's "fix a stuck ticket") adds the permission then.
- **The manager no longer bumps through ingest.** Step 1 let a manager sign kitchen events; nobody signs a manager in on a
  tablet, so `KITCHEN` is now the kitchen role only. A manager fixing a stuck ticket needs its own route, later.
- **The kitchen's `/sync/orders`** (`KITCHEN_ORDERS_SQL`): a visit is on the board while one of its lines was fired and is
  neither ready nor served, **whatever its sales' status**: a paid visit stays (rule 5), a line removed or voided after the fire
  stays until the kitchen bumps it (rules 1 and 2: the bump is the acknowledgement, and records the waste). Shape per visit:
  `{ rootId, version, events }`, `events` null meaning "drop it". Same cursor, paging and `fresh=1` as the till pull. The
  stream needed nothing: every applied push already nudges the outlet, bumps included.
- **Old builds.** No tablet runs a build older than step 1, so the pull keeps sending v3 events to tills; an old build that
  failed to parse one would only stop refreshing other devices' orders (`pullOrders` errors are caught; the outbox is apart).
  Decided: rely on the update prompt, no per-version filter.
- **Day close.** A kitchen tablet's unsent events are listed but never block the close (prep moves no money).
- **Until step 5.** The enrolment-code picker (`EnrolCodeMaker.tsx`) hides kitchen counters: a tablet enrolled to one would
  open the till screen and every sale would be refused. `/device/whoami` and `/me` now report the counter kind for step 5.
- **Open for step 5.** A fired line that is never bumped or served stays on the board for good (there is no time limit in
  the query); step 4's auto-serve on pay clears most of them, and the board should offer a way to clear the rest.
- **Verified** after `up:fresh:test`: API 286/286 (kitchen.test.ts 14/14, three new tests; `platform-impersonation.test.ts`
  failed once on a 30.00002-minute timing check and passed alone, pre-existing, see build-notes), DB 51/51, shared 82/82,
  tablet 105/105, typecheck clean; 17/17 mutants caught. No browser check: the only UI change is the picker filter.
  Cross-tenant reads rest on the device credential and RLS, as for every `/sync/*` route; the new test checks cross-outlet.

### Step 4 notes (2026-11-28, part a)

- **Decided 2026-11-28: manual Send only for now.** A cafe's Pay on a draft cart saves a plain `sale.created`, which the
  server cannot fire (only an order can), and a till stops pulling a visit once it is paid. So "auto-send on pay" and a
  "Ready for pickup" list of paid orders need a design of their own (4b). The recommendation put to the owner was: under
  `on_pay`, Pay on a draft saves it as an order on the default table, fires and pays it in one transaction; tills also pull
  paid visits with unserved fired lines; a `kitchen_send` value `off` as the default. Declined for now. Until then a cafe
  uses Send (which saves a draft as an order first), then Pay. `outlet.kitchen_send` was **not** added: with one mode
  there is nothing to choose.
- **Where Send shows: the outlet has a kitchen tablet.** The pulled outlet row carries `hasKitchen` (a kitchen counter
  exists, `sync.ts`); creating a kitchen counter restamps the outlet (`admin.ts`), since counters are never deleted and
  never change kind. Without one, Sell is exactly as before.
- **Tablet store (`apps/counter/src/order.ts`):** `noteLine`, `sendOrder` (round = 1 + the highest round in the visit's
  fold; lines with the qty and note shown), `serveOrder` (the ready lines only), `orderReady` (something ready, nothing
  sent still waiting or cooking), `unsentLines`. Order lines in `LocalSale` now carry `note` and `prep` from the fold.
  `lineStage` (shared `order.ts`) is the one rule for a line's dot here and on the board (step 5).
- **Notes are on order lines only, not on a draft cart:** a draft paid directly is a plain sale with no line ids, and
  the note would be dropped. Tap a line's name to note it. The manager's list is `tenant_setting.line_notes` (0004, up to
  20, defaults "No onion" ...), edited in Settings → Selling rules; picks toggle on and off as comma-separated parts.
  `lineNote` (the note rule) moved from `events.ts` to `settings.ts`, so the event and the list share it.
- **Screen:** Send and Served share one row above Pay (Send is the primary button for a waiter, plain for a cashier);
  both stay visible and disabled with a reason. Ready badge on the order; a ready order is outlined green on the table
  strip, map, held chip and held list; a two-note chime when any open order turns ready (not for those already ready when
  Sell opens). No sound preference yet.
- **Not done here:** 4b above; the board (step 5); serve-on-pay. Seven older browser scripts hard-code the container
  `app-postgres-1`, which does not exist on a checkout whose compose project is `pos`. `browser-sell.mjs` and the new
  script use `docker compose exec -T postgres`; the rest are unchanged, pending the owner's go-ahead.

### Step 5 notes (2026-11-28)

- **The device kind decides the screen, not a route.** `/device/whoami` already said the counter kind; enrolment now stores it
  (`DeviceInfo.counterKind`) and `App.tsx` opens `KitchenApp` (`Kitchen.tsx`) for a kitchen counter, the till otherwise. No
  `/kitchen` route: a kitchen tablet can do nothing else, and the server would refuse anything else from it. A tablet enrolled
  before this build has no kind and is a till (kitchen counters were hidden from the picker until now). The enrolment-code
  picker now lists K1 as "K1 · Kitchen board", after the tills.
- **Store: `apps/counter/src/kitchen.ts`** (as `sale.ts` is to `Sell.tsx`). The board is the shared fold of the pulled events
  (`kitchenVisits`, Dexie v6) plus this tablet's own kept events, as for a till's orders; it writes only
  `kitchen.line_started|ready|recalled`, through order.ts `write` and `stamp` (now exported). Only the `kitchen` role may.
- **One shared rule added: `onBoard`** (packages/shared `order.ts`): fired, not ready, not served. Mirror: `ON_BOARD` in sync.ts.
- **Server change: the kitchen pull sends `voided`** (each line's quantity on the visit's void sales). The fold cannot see a
  void (`order.voided` is not an order event), so without it a voided order's food looked live on the board. `sinceFired` takes
  that quantity: all of it voided is CANCELLED, part of it is CHANGED −n.
- **A ticket is one send** (round, time, sender), not one round number: two tablets sending round 2 offline are two tickets.
- **Taps.** A line changed since the send (CHANGED ±n, NOTE CHANGED) flashes until tapped; that tap is an acknowledgement kept
  on this tablet only (`kitchenVisits.seen`, keyed by the change, so a later change flashes again) and writes no event. A
  CANCELLED line's tap clears it with a ready, which the server records as waste (rules 1 and 2). Otherwise a tap moves the
  line on: sent → cooking → ready, and a ready line back (recall) within `RECALL_WINDOW_MS`. **Bump** readies every waiting line
  of the ticket, cancelled ones included: this is also the way to clear a ticket nobody will serve (step 2's open point).
- **Recall strip:** bumped tickets still within the 2-minute window, latest first, at most 5. A visit the server takes off the
  board is kept (`offBoard`) while one of its readies can be recalled, then dropped with this tablet's kept events. A cleared
  cancellation is not offered (taking it back only brings dead food back).
- **Ages** are from the send's device time against the kitchen's clock, coloured at 5 and 10 minutes (constants in
  `Kitchen.tsx`; no manager setting until a kitchen asks). The risks table's "server `received_at` when clocks are skewed" is
  **not done**.
- **Connection:** the red NOT CONNECTED bar shows when the browser is offline or the change stream is down, with a low two-note
  sound. A pull every 30 s backs up the stream. A ticket on a table the tablet has not pulled yet makes it sync at once
  (the stream refreshes orders only), so a new table's code shows within a second, not "?".
- **Sound:** a three-note chime on a new ticket, on by default, toggled in the header per tablet (`prefs.ts`). The chime moved to
  `chime.ts` (Sell's Ready chime is the other use); `MoreMenu` moved out of `App.tsx` to its own file for the board's header.
- **Not done here:** stations (step 3, skipped), the channel badge (all tickets are counter until step 6), a manager's
  "fix a stuck ticket" route, server-time ages.
- **Fixed on the way (pre-existing, phase 12): two orders on one table from quick taps.** In map mode the first tap on a free
  table opens the order asynchronously; a second tap before it was saved and read back opened a second order on the same
  table, and the waiter carried on with that one, leaving the first (unsent) behind. Found because the board showed the tea
  sent as 1 after two taps. `Sell.tsx` now keeps the opening order in a ref and adds later taps to it.

### Step 6 notes (2026-11-28)

- **Decided 2026-11-28: an online order reaches the board when the cashier accepts it**, not on receipt (the plan's first
  text). An order that is rejected or expires was never cooked. The ticket counts down to the promised time: the accept
  plus its prep minutes (the queue's Accept sends 15).
- **Accept is the send** (`moveOrder` in `routes/online.ts`): every line gets `fired_round = 1` and one `order_fire` row
  (generated id, server clock, the accepter, their device or else the sale's). Every path to `accepted` goes through it.
- **One fold for both kinds of order** (`apps/api/src/online-kitchen.ts`). An online sale has no order events and cannot be
  a visit (`sale` CHECK). The server makes its base from the rows (one `order.line_added` per line, the accept's
  `order.fired`, device id nil) and adds the kitchen's applied events on that sale. Ingest folds that, and the pull sends it
  as is, so `foldOrder`, rules 1 to 6 and the board work unchanged. `writeLineState` also matches the sale by its own id.
- **Ingest** (`applyLineStep`): a kitchen event on an online sale locks the `online_order` row; another outlet's is
  `wrong_outlet`, an unknown line `unknown_line`, an unaccepted order `not_fired`. Then `moveOnline` runs through
  `moveOrder` (the guard table, event row, audit, outbox): the first start goes accepted → preparing, and the last ready (nothing
  of it still `onBoard`) goes on to ready, signed by the cook from the kitchen tablet. A step on an order the counter already
  moved on, or cancelled, is recorded and moves nothing. A till's fire, serve or note on an online sale stays `not_an_order`.
- **No recall once the platform was told** (`ONLINE_COOKING` in shared `order.ts`, mirrored on the board): a recall on an
  order not accepted/preparing is `rejected:online_moved_on`. The board offers none once nothing on the ticket waits.
  Rare race, accepted: a second kitchen tablet that has not pulled yet may still recall and get the refusal (a parked record).
- **The kitchen pull** sends `online`, the whole list each time, apart from the cursor (`ONLINE_BOARD_SQL`): accepted or
  preparing with a line on the board, or cancelled after the accept, with every line `voided`, so the board shows CANCELLED
  until the kitchen clears it (waste). An order the counter marked ready or handed over is off the board whatever its lines
  say. The tablet replaces its online rows with the list (`applyOnlineOrders`) and drops the rest with their kept events.
- **Nudges.** A transition also publishes the orders topic (the board appears, flashes or clears at once); a kitchen push also
  publishes the outlet topic, so the cashier's online queue shows Preparing and Ready without a tap.
- **Screen.** The ticket header gets a Zomato or Swiggy badge, the platform's order number instead of a table, and the countdown
  in the age slot ("Due in 15 min", "3 min late"; warned in the last 5 minutes). Found in the browser run: minutes were rounded
  up, so a server clock one second ahead showed 16; now rounded.
- **Not done:** the board still uses device clocks (the risks table's server-time ages); no seed changes (no schema change, and
  the seeded online orders are handed over or not accepted); no sound or badge on the till when the kitchen readies an
  online order beyond the queue's own status.

### Step 8 notes (2026-11-28)

- **One report, `kitchen`** (Reports screen, manager only, same outlet scope and date range as the others; CSV works).
  One row per outlet and dish: Sent, Cooked, Average and Slowest minutes, Cooked 10+ min after sending (late), Cancelled
  after sending (waste). Quantities are portions; the average and slowest are per line. Query is `kitchen()` in
  `apps/api/src/reports.ts`.
- **Definitions.** Prep is the line's `ready_at` less its round's `order_fire.fired_at` (the round's own send, so a second
  round is timed from its own send; an online order's send is its accept). Both clocks are device clocks, so a little skew
  is possible; a negative result reads as 0. Cancelled is a line removed after the send **or** on a voided sale, whether or
  not it was cooked (cooked then voided counts in both). Late is `KITCHEN_LATE_MIN` (10, shared `order.ts`), also the board's
  red; the board now reads the constant, so the rule has one home. A line never sent is not in the report.
- **Bug the test found:** `GREATEST(0, NULL)` is 0 in Postgres, so an uncooked line was averaged in as a 0-minute prep.
  Prep is computed only for cooked lines.
- **Verified.** `zz-reports.test.ts` 5/5 on real Postgres (hand-worked figures on two days, including a 10-minute line, a
  removed line and a second round), 7/7 `kds8-*` mutants, typecheck clean, tablet 120/120, shared 83/83. **Not
  browser-checked:** the Reports screen only gained a dropdown entry, but the long "Cooked 10+ min after sending" header has
  not been looked at at 820 wide. No Reports translations were added.

Verification per CLAUDE.md: steps 1 to 3 and 6 are behaviour people depend on (sync, scope, the online state machine), so
they get real Postgres, mutants for every new guard, and a fresh start from `0001`. Steps 4, 5 and 7 are UI and get a real
browser at tablet size; green unit tests are not enough. Run the mutation runner once at the end, in the background.

## Decisions and open questions

Decided 2026-11-28:

- **Q-K1 (PLAN Q13).** Not needed for the first pilot. Built in the wait for hosting (Q4), so it does not displace phase 11
  step 6 when hosting arrives.
- **Q-K2.** Hardware is a tablet. Design for 10" touch, landscape first.
- **Q-K3.** Online only (see "The hard problem"). The paper ticket is optional (step 7).
- **Q-K4.** The kitchen signs in like a waiter: a staff role created by the manager.
- **Q-K5.** By PIN.

- **Q-K6. Stations.** One screen showing everything. Step 3 (stations) stays in the plan but is skipped until a real
  customer has two or more cooking places. Nothing else depends on it.
- **Q-K7. Notes.** Yes: a short note on each line ("no onion"), with a manager-kept quick-pick list (rule 6, step 1 and 4).
  Priced modifiers and variants (extra cheese for +₹20, half/full) are a different feature, still "next after tables" in
  PLAN.md, and are not in this plan.

Not decided, assumed until told otherwise:

- **Q-K8. Course timing.** Starters before mains, hold and release. **Default: no; everything fires at once.**

## Risks

| Risk | Mitigation |
|---|---|
| Kitchen goes blank offline while sales continue | Loud connection bar; optional paper fallback ticket (step 7). Accepted by the owner (Q-K3) |
| Cancelled or changed line unseen, food wasted or wrong | Flash until acknowledged, rule 1, a test |
| Wrong bump of a ticket | Recall within 2 minutes, last-5 strip |
| Bumps stored per device clock | Order by device sequence (7.6); ages shown from server `received_at` when the clock is skewed |
| Scope creep into recipes, stock, modifiers | Out of this plan; notes are in (Q-K7), priced modifiers and variants are not |
| Event schema churn | Step 1 first, with the N-1 path tested |
