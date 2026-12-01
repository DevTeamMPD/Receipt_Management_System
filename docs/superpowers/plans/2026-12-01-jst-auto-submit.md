# JST Auto-Submit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff tick confirmed orders in the "รอลง JST" tab (one, several, or all) and press "ส่ง JST"; a Playwright bot on the office PC enters each one into JST's POS screen and writes the result back to the order.

**Architecture:** The database is the queue (`receipt_orders.jst_*` columns). The web API only moves orders between queue states with conditional PATCHes (`id + version + expected status` in the filter — the pattern `transition()` in `server/router.js` already uses), so every state change is atomic per row. A separate Node worker in `worker/` (own `package.json`, never deployed to Vercel) logs into Supabase as a bot account through RLS, claims one order at a time with a conditional PATCH, drives JST with Playwright, and records `jst_step` before each stage — `submitting` is written *before* the final click so a crash after it is never retried automatically.

**Tech Stack:** Node 22+/24 ESM, React 19 + Vite 7, Supabase REST (PostgREST) via `server/supabase.js`, Playwright (`@playwright/test` for tests, `playwright` in the worker).

**Spec:** `docs/superpowers/specs/2026-12-01-jst-auto-submit-design.md`

**Plan decisions that differ from the spec's wording (same behaviour):**
- The spec names RPCs `receipt_jst_queue/claim/report`; this plan uses conditional PATCHes instead (atomic per row, matches the existing `transition()` code and the test fake). The DB still enforces "every item has a SKU" with a trigger.
- The "ตรวจใน JST แล้ว" tick for an unsure resend is enforced by the API (not a DB parameter) and recorded in `receipt_events` as `{ checked_jst: true }`.
- `failed` is not used: a safe failure goes straight back to `queued` with `jst_attempts + 1` and `jst_error` set.

## Global Constraints

- No Supabase service-role key anywhere. Web API uses the logged-in user's token; worker uses `JST_BOT_EMAIL`/`JST_BOT_PASSWORD` (a `receipt_users` row, role `office_sales`).
- No customer data (name, phone, address) in `receipt_events.details`, `jst_error`, console logs, or anything uploaded. Screenshots stay in `worker/logs/` on the office PC, deleted after 30 days.
- Secrets only in `worker/.env` (git-ignored): `JST_USERNAME`, `JST_PASSWORD`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `JST_BOT_EMAIL`, `JST_BOT_PASSWORD`. Never print them. JST bot account = `Dev@mpdgroup.co`.
- Fixed values: salesperson default `Noppamat.b@mpdgroup.co` · default JST customer `สรรพสินค้าเซ็นทรัล (สาขา<branch>)` · poll every 60 s · `running` older than 10 min = stale · max 3 attempts · bot offline after 5 min without heartbeat · batch max 100 orders · web refresh every 15 s while any order is `queued`/`running` (else the existing 60 s).
- JST remark: `<code> · บิล <bill_number>` + ` · <remark>` when the order has one.
- JST address line: `<address> ต.<sub_district> อ.<district> จ.<province> <postcode>`; when province is `กรุงเทพมหานคร`: `<address> แขวง<sub_district> เขต<district> กรุงเทพมหานคร <postcode>`.
- Price: whatever JST computes; never edited. `jst_total` is stored for comparison only and never blocks sending.
- `jst_status` values used: `none`, `queued`, `running`, `succeeded`, `manual_required` (`failed` is legacy-only: treat like `manual_required` everywhere).
- Copy and UI text are Thai; follow the existing tone in `src/App.jsx`.
- Do not touch `C:\Users\Dev\dashboard\automation` (its scheduled tasks run from its checked-out branch).

## Review Focus

1. **Two people press send for the same order at once, or one presses send while the worker claims it** — exactly one queue entry, the other gets "ข้าม" with a reason. (Task 2 test `a second send of the same order is skipped`.)
2. **An order is edited/reopened in another tab between ticking and sending** — that order is skipped, the rest still go. (Task 2 test `a stale version is skipped, the rest are queued`.)
3. **Worker dies after `submitting`** — order lands in `manual_required` with the "ไม่แน่ใจ" reason and cannot be bulk-resent; single resend needs the checkbox. (Task 7 test `a stale running order past submitting becomes manual_required and is never requeued`; Task 2 test `an unsure order needs the checked flag and cannot go in a batch`.)
4. **SKU missing or not in JST** — web refuses to queue; worker turns "SKU not found" into `manual_required` naming the SKU, never confirms a partial cart. (Task 2 test `orders with a missing SKU are skipped`; Task 8 cart-count check.)
5. **Bot account loses its session / Supabase token expires mid-run** — worker re-logs in and continues; a 401 is never reported as a JST failure. (Task 7 test `an expired bot token is refreshed by logging in again`.)

---

## File Structure

| File | Responsibility |
|---|---|
| `db/receipt_desk_jst_v1.sql` (create) | New columns, settings keys + heartbeat policy, SKU guard trigger |
| `server/orders.js` (modify) | `statusOf`, `mapRow` jst fields, `jstSendable()` |
| `server/jst.js` (create) | API handlers: send batch, cancel, settings, bot status helpers |
| `server/router.js` (modify) | Routes; extend `TRANSITIONS` (`reopen`, `jst-done`, `jst-cancel`) |
| `src/data.js` (modify) | Status labels, `isJstOpen()`, `isSendable()` |
| `src/JstBar.jsx` (create) | Select-all + bottom "ส่ง JST (N ใบ)" bar + batch confirm dialog body |
| `src/App.jsx` (modify) | Checkboxes in list, detail action bar per jst status, offline banner, fast refresh |
| `src/JstSettings.jsx` (create) | Admin: salesperson field (rendered inside the settings dialog under `OcrSettings`) |
| `src/LineGroups.jsx` (modify) | Admin: JST customer name per branch inside `BranchManager` |
| `src/api.js` (modify) | Client calls |
| `worker/package.json`, `worker/.env.example` (create) | Worker deps/config |
| `worker/src/queue.js` (create) | Bot auth, heartbeat, recover stale, claim, step, report, `buildJstOrder` |
| `worker/src/jstPos.js` (create) | Playwright: login, POS steps, `JstError` |
| `worker/src/main.js` (create) | Loop, morning-job pause, `--dry-run`, `--headed`, `--once`, logs |
| `worker/scripts/register_task.ps1` (create) | Task Scheduler registration (ASCII only) |
| `tests/jst.unit.spec.js`, `tests/worker.unit.spec.js` (create) | API + worker queue tests |
| `tests/helpers/fakeSupabase.js` (modify) | jst defaults in `makeRow`, `lt.` filter, `receipt_branches.jst_customer` |
| `tests/receipts.spec.js` (modify) | UI tests |
| `.gitignore`, `.vercelignore`, `README.md` (modify/create) | Ignore worker logs; keep `worker/` out of Vercel; docs |

---

### Task 1: Database migration

**Files:**
- Create: `db/receipt_desk_jst_v1.sql`

**Interfaces:**
- Produces columns on `receipt_orders`: `jst_order_no text`, `jst_total numeric(14,2)`, `jst_step text check (jst_step in ('customer','items','calculate','shipping','submitting','done'))`, `jst_error text check (length(jst_error) <= 300)`, `jst_attempts smallint not null default 0`, `jst_queued_at`, `jst_started_at`, `jst_finished_at timestamptz`.
- `receipt_branches.jst_customer text check (jst_customer is null or length(btrim(jst_customer)) between 1 and 120)`.
- `receipt_settings` key check widened to `('ocr_provider','jst_salesperson','jst_bot_heartbeat')`, value length to 1–200; extra policies `receipt_settings_heartbeat_insert/update` letting any active user write only `key = 'jst_bot_heartbeat'`.
- Trigger `receipt_orders_jst_guard` (before update): when `new.jst_status = 'queued' and old.jst_status is distinct from 'queued'` raise `jst_needs_sku` unless the order has ≥1 item and none with `coalesce(btrim(sku),'') = ''`.
- Index `receipt_orders_jst_status_idx on (jst_status, jst_queued_at) where jst_status in ('queued','running')`.

- [ ] **Step 1: Write the SQL** following the style of `db/receipt_desk_settings_v1.sql` (`if not exists`, `drop policy if exists`, header comment saying it runs after `receipt_desk_sku_v1.sql`, the bot-account insert example at the bottom like `receipt_desk_line_v1.sql`). Seed `jst_salesperson = 'Noppamat.b@mpdgroup.co'` with `on conflict do nothing`.
- [ ] **Step 2: Add `'P0001' jst_needs_sku` mapping** in `server/supabase.js` `failure()`: `new ApiError(422, 'ทุกรายการต้องมี SKU ก่อนส่ง JST', { code: 'needs_sku' })`.
  (The SQL is applied and checked against the real project only in Task 10, with the owner's OK.)
- [ ] **Step 3: Commit** `git add db/receipt_desk_jst_v1.sql server/supabase.js` · `git commit -m "Add JST queue columns, settings keys and SKU guard"`

---

### Task 2: API — queue states, batch send, cancel, reopen, manual done

**Files:**
- Modify: `server/orders.js`, `server/router.js`, `tests/helpers/fakeSupabase.js`
- Create: `server/jst.js`, `tests/jst.unit.spec.js`

**Interfaces:**
- Consumes: Task 1 columns.
- Produces:
  - `statusOf(r)` → adds `'queued' | 'running' | 'manual'` (`manual` for `manual_required` and `failed`); `done` stays for `succeeded`; `confirmed` = confirmed + `none`.
  - `mapRow` adds `jstStatus, jstStep, jstError, jstOrderNo, jstTotal (string like total), jstAttempts, jstUnsure` where `jstUnsure = status==='manual' && jst_step==='submitting'`.
  - `jstSendable(row) -> boolean` (snake_case row): confirmed and (`jst_status==='none'` or (`manual_required|failed` and `jst_step!=='submitting'`)).
  - `POST /api/jst/send` body `{ orders: [{ id, version }], checked?: boolean }` → `200 { sent: [{ id, code, status:'queued', version }], skipped: [{ id, code, reason }] }`.
  - Transitions (existing route `POST /api/orders/:id/:action`): `reopen` from `review_status=eq.confirmed&jst_status=in.(none,queued,manual_required,failed)` also sets `jst_status:'none', jst_step:null, jst_error:null, jst_attempts:0`; `jst-done` from `...jst_status=in.(none,manual_required,failed)` sets `jst_status:'succeeded', jst_finished_at, jst_order_no` (body `jstOrderNo` optional, trimmed, ≤ 50 chars else 422); new `jst-cancel` from `jst_status=eq.queued` sets `jst_status:'none'`, event `jst_cancelled`.

- [ ] **Step 1: Extend the fake** — `makeRow` defaults `jst_step:null, jst_error:null, jst_attempts:0, jst_order_no:null, jst_total:null, jst_queued_at:null, jst_started_at:null`; `matches()` supports `lt.`; items in tests need `sku`.
- [ ] **Step 2: Write failing tests in `tests/jst.unit.spec.js`** (same `client()`/`login()` helpers as `tests/api.unit.spec.js`):
  - `confirmed orders with SKUs are queued and logged` → status 200, `sent.length === 2`, rows have `jst_status:'queued'`, `jst_attempts:0`, events `jst_queued` with details lacking customer fields.
  - `orders with a missing SKU are skipped` → `skipped[0].reason === 'ยังมีรายการที่ไม่มี SKU'`; an order with zero items → `'ไม่มีรายการสินค้า'`.
  - `a stale version is skipped, the rest are queued` → reason `'ใบนี้ถูกแก้หรือเปลี่ยนสถานะไปแล้ว'`.
  - `a second send of the same order is skipped` → second call reason `'ใบนี้อยู่ในคิวหรือส่งไปแล้ว'`.
  - `an unsure order needs the checked flag and cannot go in a batch` → manual_required + jst_step 'submitting': without `checked` reason `'ต้องตรวจใน JST ก่อนว่ายังไม่มีบิลนี้'`; in a 2-order batch with `checked:true` still skipped; alone with `checked:true` queued and event details `{ checked_jst: true }`.
  - `pending, rejected and done orders are skipped`; `more than 100 orders is a 422`; `an empty list is a 422`.
  - `reopen works from queued and manual, not from running or succeeded` (409 `conflict` for the latter two).
  - `jst-done stores an optional JST order number` (and 422 for 51 chars).
  - `jst-cancel returns a queued order to waiting`.
- [ ] **Step 3: Run** `npx playwright test tests/jst.unit.spec.js` → FAIL (404 route / missing fields).
- [ ] **Step 4: Implement** `sendToJst(ctx)` in `server/jst.js` (per order: GET with `ORDER_SELECT&id=eq.`, check, then conditional PATCH `id=eq.&version=eq.&review_status=eq.confirmed&jst_status=in.(none,manual_required,failed)` setting `jst_status:'queued', jst_step:null, jst_error:null, jst_attempts:0, jst_queued_at:now, jst_order_no:null, jst_total:null`; zero rows → skipped with the stale reason; a `needs_sku` ApiError from the trigger → skipped with the SKU reason; any other error rethrows). Sequential, not parallel. Wire the route and the `TRANSITIONS` changes; update the `transition()` response to include `jstStatus`.
- [ ] **Step 5: Run** `npx playwright test tests/jst.unit.spec.js tests/api.unit.spec.js` → all PASS (existing reopen/jst-done tests still pass).
- [ ] **Step 6: Commit** `git commit -m "API: queue confirmed orders for JST in batches"`

---

### Task 3: API — salesperson setting, JST customer per branch, bot status

**Files:**
- Modify: `server/jst.js`, `server/router.js`, `server/orders.js`, `tests/jst.unit.spec.js`, `tests/helpers/fakeSupabase.js`

**Interfaces:**
- Produces:
  - `GET /api/auth/me` and login response gain `jst: { salesperson: string }` (from `receipt_settings` key `jst_salesperson`, fallback `'Noppamat.b@mpdgroup.co'` when table/row missing).
  - `PUT /api/settings/jst` body `{ salesperson }` (admin; trimmed, 3–200 chars, must contain `@`) → `{ jst: { salesperson } }`.
  - `GET /api/orders` response gains `jstBot: { lastSeen: ISO|null, online: boolean }` (`online` = heartbeat within 5 min of `ctx.now`).
  - `PATCH /api/branches/:name` accepts `{ jstCustomer: string|null }` (admin; null/'' clears; ≤ 120 chars) besides `{ active }` → `{ branches, branchInfo }`.
  - `GET /api/line/groups` response gains `branchInfo: [{ name, jstCustomer, jstCustomerDefault }]` for active branches; `jstCustomerDefault = 'สรรพสินค้าเซ็นทรัล (สาขา' + name + ')'`.
  - `export const jstCustomerFor = (name, jstCustomer) => jstCustomer || \`สรรพสินค้าเซ็นทรัล (สาขา${name})\`` in `server/orders.js` (the worker imports it).

- [ ] **Step 1: Failing tests**: `salesperson defaults to Noppamat and an admin can change it` (staff gets 403), `bot is offline without a heartbeat and online within five minutes`, `an admin sets and clears a branch JST customer name; staff cannot`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** in `server/jst.js`; extend `setBranchActive` into `updateBranch` (body must have `active` boolean or `jstCustomer` key, else 422).
- [ ] **Step 4: Run** all unit specs → PASS.
- [ ] **Step 5: Commit** `git commit -m "API: JST salesperson setting, branch JST customer, bot status"`

---

### Task 4: Web — statuses and the single-order actions

**Files:**
- Modify: `src/data.js`, `src/api.js`, `src/App.jsx`, `src/styles.css`, `tests/receipts.spec.js`, `tests/helpers/installApi.js`

**Interfaces:**
- Consumes: Task 2 API, Task 3 `jstBot`.
- Produces: `statusLabels` adds `queued: 'รอส่ง JST'`, `running: 'บอทกำลังลง JST'`, `manual: 'ต้องลงเอง'`; `confirmed` label becomes `'ยืนยันแล้ว · รอส่ง JST'`. `isJstOpen(s)` = confirmed|queued|running|manual. `isSendable(o)` = confirmed or (manual and !jstUnsure). `api.sendJst(orders, checked)`.

Behaviour:
- "รอลง JST" tab and its count use `isJstOpen`; within it `manual` sorts first.
- List rows: done orders whose `jstTotal` differs from `total` show a small warn tag "ยอด JST ไม่ตรง" (never blocks anything).
- Detail action bar by status:
  - `confirmed`: "ย้อนกลับไปแก้ไข" · "ทำเครื่องหมายว่าลง JST แล้ว" (outline) · **"ส่ง JST"** (primary).
  - `queued`: banner "รอบอทส่งเข้า JST" (+ `jstError` as "ครั้งก่อนไม่สำเร็จ: …" when present) · "ยกเลิกการส่ง" · "ย้อนกลับไปแก้ไข".
  - `running`: "บอทกำลังลง JST…" no buttons.
  - `manual`: red banner with `jstError`; if `jstUnsure`, checkbox "ตรวจใน JST แล้ว ไม่มีบิล {code}" gates "ส่งใหม่"; also "ลงเองแล้ว" opens a small dialog with optional "เลขออเดอร์ JST" field; "ย้อนกลับไปแก้ไข".
  - `done`: show "ลง JST แล้ว · {jstOrderNo}" and, when `jstTotal` differs from `total`, a warn line "ยอดใน JST ฿x ต่างจากใบ ฿y".
- Top bar banner "บอท JST ออฟไลน์ — ใบที่ส่งจะรอในคิวจนกว่าเครื่องออฟฟิศจะเปิด" when `!jstBot.online` and any order is queued.
- Refresh every 15 s while any order is queued/running.
- Help dialog steps 4–5 rewritten: confirm → tick in "รอลง JST" → "ส่ง JST"; "ต้องลงเอง" → do it in JST then "ลงเองแล้ว".

- [ ] **Step 1: Failing UI tests**: `a confirmed order is sent to JST from its page and shows as waiting`, `a queued order can be cancelled`, `an unsure order needs the JST check before it can be resent`, `marking a manual order done stores the JST order number`, `the offline banner shows only when the bot is silent and something is queued`. Seed via `installApi` rows (add an optional `rows.extra` hook or push rows directly to `sb.db.orders` in the test).
- [ ] **Step 2: Run** `npx playwright test tests/receipts.spec.js -g JST` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** full `npm test` → PASS (including the existing confirm/jst-done tests, updated for the new label text only where the label changed).
- [ ] **Step 5: Commit** `git commit -m "Web: JST statuses and per-order send"`

---

### Task 5: Web — tick several orders and send them together

**Files:**
- Create: `src/JstBar.jsx`
- Modify: `src/App.jsx`, `src/styles.css`, `tests/receipts.spec.js`

**Interfaces:**
- Consumes: `isSendable`, `api.sendJst`.
- Produces: `<JstBar sendable={Order[]} selected={Set<id>} onToggleAll={() => void} onSend={() => void} busy />`.

Behaviour (spec §1 "ส่งเป็นชุด"):
- Only in the "รอลง JST" tab: each sendable row gets a checkbox (`aria-label="เลือก {code}"`) left of the row button; non-sendable rows get none.
- "เลือกทั้งหมด (N)" above the list selects all sendable rows in the *current filtered* `visible` list; indeterminate when partial.
- Selection drops ids that leave the sendable set after a refresh; cleared on tab change.
- Bottom bar "ส่ง JST (N ใบ)" appears when N ≥ 1 (sticky at the bottom of the list pane; on phone layout fixed above the safe area).
- Dialog "ส่ง N ใบเข้า JST?" lists codes + branch, button "ส่ง". On result: toast `ส่งแล้ว X ใบ` or `ส่งแล้ว X ใบ · ข้าม Y ใบ` and a banner in the list naming each skipped code with its reason; refresh.

- [ ] **Step 1: Failing UI tests**: `select all ticks only sendable orders in the current branch filter`, `sending three orders queues them and reports one skipped with its reason`, `the send bar disappears after sending and the checkboxes clear`, `phone layout shows the send bar without horizontal overflow`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Web: tick several orders and send them to JST together"`

---

### Task 6: Web — admin settings for salesperson and JST customer names

**Files:**
- Create: `src/JstSettings.jsx`
- Modify: `src/App.jsx` (settings dialog title becomes "ตั้งค่า" and renders `OcrSettings` then `JstSettings`), `src/LineGroups.jsx` (`BranchManager` list shows each branch's JST customer — default shown greyed with "(ค่าเดา)" — with an edit field + save, admin only), `src/api.js`, `tests/receipts.spec.js`

- [ ] **Step 1: Failing UI tests**: `an admin changes the JST salesperson`, `an admin sets a branch's JST customer name and sees the default until then`, `staff do not see either setting`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `git commit -m "Web: admin settings for JST salesperson and branch customers"`

---

### Task 7: Worker — queue client (no browser)

**Files:**
- Create: `worker/package.json` (`"type":"module"`, dep `playwright` pinned to the version already used by `dashboard/automation`, scripts `start`, `dry`), `worker/.env.example`, `worker/src/queue.js`, `tests/worker.unit.spec.js`
- Modify: `.gitignore` (`worker/logs/`), create `.vercelignore` (`worker/`)

**Interfaces:**
- Consumes: `supabase()` from `../../server/supabase.js`, `tokenExpiry` from `../../server/session.js`, `jstCustomerFor` from `../../server/orders.js`.
- Produces (all take `ctx = { env, fetchImpl, now: () => Date, db, auth }`):
  - `createQueue({ env, fetchImpl, now }) -> Promise<ctx>` — logs in as `JST_BOT_EMAIL`, checks the `receipt_users` row is active, re-logs in automatically when the token is < 2 min from expiry or a call returns 401 (retry once).
  - `heartbeat(ctx) -> Promise<void>` — upsert `receipt_settings` `jst_bot_heartbeat = now ISO`.
  - `recoverStale(ctx) -> Promise<{ requeued: number, manual: number }>` — rows `jst_status=eq.running&jst_started_at=lt.<now-10min>`: `jst_step==='submitting'` → `manual_required` with `jst_error 'บอทหยุดระหว่างกดยืนยันใน JST — ตรวจใน JST โดยค้นหมายเหตุ <code> ก่อน'`; else attempts+1 → `queued` (or `manual_required` with `'ลองครบ 3 ครั้งแล้วยังไม่สำเร็จ'` at 3). Conditional PATCH on `jst_status=eq.running&jst_started_at=eq.<value>`.
  - `claimNext(ctx) -> Promise<Row|null>` — GET up to 50 `queued` (`order=jst_queued_at.asc`), pick the oldest in JS, PATCH `id=eq.&jst_status=eq.queued` → `running, jst_started_at:now, jst_step:null`; 0 rows → try the next; returns the row with items (`ORDER_SELECT`) plus its branch's `jst_customer`.
  - `peekNext(ctx) -> Promise<Row|null>` — same selection as `claimNext` but changes nothing (used by `--dry-run`).
  - `setStep(ctx, row, step) -> Promise<void>` — PATCH `jst_step` with `jst_status=eq.running` filter; throws `LostClaimError` when 0 rows.
  - `report(ctx, row, outcome)` where `outcome = { ok: true, orderNo, total } | { ok: false, manual: boolean, error: string }` → `succeeded` (+ `jst_order_no, jst_total, jst_step:'done', jst_finished_at`) | `manual_required` | back to `queued` with attempts+1 (manual at 3). If the last written step was `submitting` and not ok → always `manual_required`. Logs a `receipt_events` row (`jst_started` on claim, `jst_succeeded` / `jst_manual_required` / `jst_retry` here) with `{ step, attempt }` only.
  - `buildJstOrder(row, salesperson) -> { customer, skus: string[], receiver, region: { province, district, subDistrict }, addressLine, phone, postcode, remark, salesperson }` applying the Global Constraints formats.
  - `loadSalesperson(ctx) -> Promise<string>`.

- [ ] **Step 1: Failing tests in `tests/worker.unit.spec.js`** (use `fakeSupabase()`; add a bot user `bot@example.com` to the fake's users):
  - `claims the oldest queued order once; a second claim gets the next one`
  - `a stale running order before submitting is requeued with one more attempt`
  - `a stale running order past submitting becomes manual_required and is never requeued`
  - `a third failed attempt ends in manual_required`
  - `a manual JST error (customer or SKU not found) goes straight to manual_required`
  - `success stores the JST order number and total`
  - `an expired bot token is refreshed by logging in again`
  - `buildJstOrder formats the remark and the address, with แขวง/เขต for Bangkok, and falls back to the default customer name`
  - `events written by the worker contain no customer data`
- [ ] **Step 2: Run** `npx playwright test tests/worker.unit.spec.js` → FAIL.
- [ ] **Step 3: Implement `worker/src/queue.js`.**
- [ ] **Step 4: Run** `npm test` (root) → PASS; `npm run build` still succeeds and `dist/` has no worker code.
- [ ] **Step 5: Commit** `git commit -m "Worker: JST queue client with safe retries"`

---

### Task 8: Worker — JST POS driver

**Files:**
- Create: `worker/src/jstPos.js`, `worker/src/probe.js`

**Interfaces:**
- Consumes: `buildJstOrder` output.
- Produces:
  - `class JstError extends Error { constructor(message, { manual = false } = {}) }` — `manual:true` for "ไม่พบลูกค้า JST ชื่อ …", "พบลูกค้าชื่อ … มากกว่า 1 ราย", "ไม่พบ SKU … ใน JST", "จำนวนสินค้าในตะกร้าไม่ตรง (ได้ x ต้องการ y)".
  - `openJst(browser, env) -> Promise<Page>` (login like `dashboard/automation/src/jst.js` `login()` + `dismissPopups()`, but reading `JST_USERNAME`/`JST_PASSWORD`).
  - `isLoggedIn(page) -> Promise<boolean>`.
  - `enterOrder(page, order, { onStep, dryRun }) -> Promise<{ orderNo: string, total: number }>` — calls `onStep('customer'|'items'|'calculate'|'shipping')` before each stage and `onStep('submitting')` immediately before the final confirm click; in `dryRun` it fills everything, saves a screenshot, does not click confirm, resets the POS, and returns `{ orderNo: '', total }`.

- [ ] **Step 1: Probe JST read-only** with `node worker/src/probe.js --headed` (login, open POS, print frame URLs and the selectors for: customer search, customer result rows, SKU scan box, cart rows, "คำนวณยอด (F1)", "จัดส่งโดยขนส่ง", ชื่อผู้รับ, จังหวัดและเขตเมือง, รายละเอียดที่อยู่, เบอร์โทรศัพท์, รหัสไปรษณีย์, "รอชำระเงิน", พนักงานขาย, "เพิ่มหมายเหตุ", the confirm button, and where the order number appears after confirming — find the last one from an existing order in "จัดการคำสั่งซื้อ", never by confirming). Never click the final confirm. Record findings as comments at the top of `jstPos.js`.
- [ ] **Step 2: Implement `enterOrder`.** Customer: type the name, pick only an exact text match. Items: type SKU + Enter, then assert cart row count grew by one and the new row shows that SKU; after all, cart quantity == `skus.length`. Region: type the format the probe found works and select the exact option. Before `onStep('submitting')`, read back receiver/phone/postcode/address and compare.
- [ ] **Step 3: Verify** `node worker/src/main.js --dry-run --headed --once` (after Task 9) on 2–3 real confirmed orders with a person watching; screenshots in `worker/logs/` match the orders.
- [ ] **Step 4: Commit** `git commit -m "Worker: drive JST POS to enter an order"`

---

### Task 9: Worker — main loop, morning-job pause, logs, scheduling, docs

**Files:**
- Create: `worker/src/main.js`, `worker/scripts/register_task.ps1`
- Modify: `README.md` (section "ส่งเข้า JST อัตโนมัติ": setup, bot account SQL, `.env`, dry run, Task Scheduler, troubleshooting "ต้องลงเอง"), `tests/worker.unit.spec.js`

**Interfaces:**
- Consumes: Tasks 7–8.
- Produces: `runOnce(deps) -> Promise<'idle'|'paused'|'done'|'failed'>` where `deps = { queue, openPage, enterOrder, isMorningJobRunning, log, dryRun }` (injectable for tests); `isMorningJobRunning() -> Promise<boolean>` via `schtasks /query /tn JST_DailyDownload /fo CSV /nh` containing `"Running"` (false if the task does not exist).

Loop: every 60 s → `heartbeat` → `recoverStale` → if `isMorningJobRunning()` skip → `claimNext` → ensure logged in (re-open JST if not) → `enterOrder` with `onStep = s => setStep(...)` → `report`. Uncaught error in a cycle is logged and the loop continues; `LostClaimError` aborts that order without reporting. Flags: `--once`, `--dry-run` (uses `peekNext`, never claims or reports), `--headed`. Logs `worker/logs/YYYY-MM-DD.log` (no customer data; order code only) and delete files older than 30 days at start.

- [ ] **Step 1: Failing tests**: `runOnce pauses while the morning JST job runs`, `runOnce reports success`, `runOnce turns a JstError(manual) into manual_required`, `a crash after submitting is reported as unsure manual_required`, `dry run never writes to the queue`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: `register_task.ps1`** (ASCII only): task `ReceiptDesk_JstWorker`, trigger at logon of the current user, action `node.exe <repo>\worker\src\main.js` with working dir `<repo>\worker`, restart every 1 min up to 999 times, no execution time limit.
- [ ] **Step 6: Commit** `git commit -m "Worker: main loop, pause during morning JST job, scheduling and docs"`

---

### Task 10: Rollout (needs the owner's OK at each outward step)

- [ ] **Step 1:** Ask the owner, then apply `db/receipt_desk_jst_v1.sql` to project `nroyacasuchqniaiuirk` as migration `receipt_desk_jst_v1`; check with `list_tables`/a `select` of the new columns.
- [ ] **Step 2:** Owner creates the Supabase Auth user for the bot; run the `receipt_users` insert from the SQL footer (`display_name 'บอท JST'`, role `office_sales`).
- [ ] **Step 3:** Owner fills `worker/.env` on the office PC; `cd worker && npm ci`.
- [ ] **Step 4:** `node src/main.js --dry-run --headed --once` on a real confirmed order; owner compares the screenshot with JST.
- [ ] **Step 5:** Send one real order from the web; owner checks the bill in JST (remark `RCP-xxxx · บิล …`, price, salesperson, รอชำระเงิน).
- [ ] **Step 6:** Run `worker/scripts/register_task.ps1`; push the branch and open a draft PR.
