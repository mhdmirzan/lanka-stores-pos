# Buyra (Lanka Stores POS)

Buyra is an offline-first Point of Sale (POS) system for retail shops.

It is built so that sales can continue even when the internet is down. Every bill is saved first on the local computer (SQLite). Later, when the internet is available, data syncs to the cloud (Cloudflare Worker + D1).

Each shop can set its own shop name, address, phone, and receipt footer.

---

## Table of contents

1. [What this system does](#1-what-this-system-does)
2. [Technology used](#2-technology-used)
3. [Folder structure](#3-folder-structure)
4. [How to install and run](#4-how-to-install-and-run)
5. [How to build (local)](#5-how-to-build-local)
6. [How to deploy (cloud)](#6-how-to-deploy-cloud)
7. [Default login accounts](#7-default-login-accounts)
8. [User roles](#8-user-roles)
9. [Main features](#9-main-features)
10. [Important business rules](#10-important-business-rules)
11. [Functions created (by module)](#11-functions-created-by-module)
12. [IPC channels (Electron)](#12-ipc-channels-electron)
13. [Cloud API (Worker)](#13-cloud-api-worker)
14. [Database migrations](#14-database-migrations)
15. [Scripts](#15-scripts)
16. [Problems faced and how they were fixed](#16-problems-faced-and-how-they-were-fixed)
17. [Tips for shops / other PCs](#17-tips-for-shops--other-pcs)

---

## 1. What this system does

- Create sales bills on a cashier screen (POS)
- Search products by name or item code / barcode-style input
- Support KG items from a weighing scale barcode
- Print 80mm thermal receipts (example printer: XP-80C)
- Manage products and stock
- Cancel invoices (with reason) and put stock back
- Create sales returns
- Show reports (daily / monthly / product / low stock / stock value)
- Manage users with roles
- Sync data to Cloudflare in the background
- Hide high-value bills (over LKR 10,000) from Admin and Cashier (Super Admin can see all)
- Control shop access with a 365-day license that Super Admin can renew

---

## 2. Technology used

| Part | Technology |
|------|------------|
| Desktop app | Electron 44 |
| UI | React 19, TypeScript, Vite, Tailwind CSS, React Router |
| Local database | SQLite (`better-sqlite3`, WAL mode) |
| Cloud API | Cloudflare Workers |
| Cloud database | Cloudflare D1 |
| Packaging | electron-builder (Windows installer + portable EXE) |
| Password hashing | bcryptjs |
| IDs | uuid |

**Local database path (Windows):**

`%APPDATA%\lanka-stores-pos\pos-database.sqlite`

**Cloud Worker URL:**

Set `CLOUD_API_URL` and `VITE_CLOUD_API_URL` in `.env` (and Cloudflare Pages environment variables) to your deployed `lanka-stores-pos-worker` URL.

---

## 3. Folder structure

```
lanka-stores-pos/
├── src/                      # React frontend
│   ├── pages/                # Screens (POS, Products, Invoices, ...)
│   ├── components/           # UI parts (ReceiptModal, Layout, common/)
│   ├── services/             # api.ts (Electron + cloud), webApi.ts
│   ├── utils/                # bill numbers, dates, scale barcode, visibility
│   ├── hooks/                # useAuth
│   └── types/                # TypeScript types
├── electron/
│   ├── main/                 # App start, window, DB init, sync start
│   ├── preload/              # Safe bridge to renderer
│   └── ipc/                  # handlers.js + printer.js
├── database/
│   ├── connection.js         # Open/close SQLite
│   ├── migrations/           # Schema versions 001–008
│   ├── repositories/         # Business data functions
│   ├── utils/                # Search, visibility, Sri Lanka time
│   └── seed/                 # Optional sample products (tests)
├── sync/                     # Offline queue + upload to cloud
├── cloudflare/worker/        # Cloud Worker + D1
├── scripts/                  # Build, print test, delete invoices, etc.
├── tests/                    # Offline POS tests
├── dist/renderer/            # Built web UI
└── dist-electron/            # Built Windows EXE files
```

---

## 4. How to install and run

```bash
npm install
npm run dev
```

This starts:

1. Vite frontend on `http://localhost:5173`
2. Electron desktop window connected to that frontend

Useful commands:

| Command | Meaning |
|---------|---------|
| `npm run dev` | Run app in development |
| `npm run dev:vite` | Frontend only |
| `npm run dev:electron` | Electron only (needs Vite running) |
| `npm test` | Run offline tests |
| `npm run test:print` | Test thermal printing |

Optional `.env` / `.env.example`:

- `CLOUD_API_URL`
- `VITE_CLOUD_API_URL`

---

## 5. How to build (local)

```bash
npm run build
```

This runs:

1. `npm run build:vite` → builds React UI into `dist/renderer`
2. `npm run build:electron` → builds Windows packages

Output files (copied into `dist-electron/`):

- `Lanka Stores POS-1.0.0-portable.exe` (good for other PCs, no install)
- `Lanka Stores POS-1.0.0-win-x64.exe` (installer)

If the EXE fails on another PC, install **Microsoft Visual C++ 2015–2022 (x64)** redistributable, then try again.

---

## 6. How to deploy (cloud)

From the worker folder:

```bash
cd cloudflare/worker
npx wrangler d1 create lanka-stores-pos-d1
# Paste the returned database_id into cloudflare/worker/wrangler.toml
npx wrangler d1 execute lanka-stores-pos-d1 --remote --file=schema.sql
npx wrangler deploy --config wrangler.toml
```

Worker name: `lanka-stores-pos-worker`  
D1 database binding: `DB` → `lanka-stores-pos-d1`

After deploying the Worker, set `CLOUD_API_URL` and `VITE_CLOUD_API_URL` in `.env` (and in your Cloudflare Pages project environment variables) to the deployed Worker URL.

There is also a root `wrangler.jsonc` (`lanka-stores-pos`) for Cloudflare Pages (static UI from `dist/renderer`).

---

## 7. Default login accounts

Created automatically on first database migration if no users exist:

| Username | Password | Role |
|----------|----------|------|
| `superadmin` | `admin123` | SUPER_ADMIN |
| `admin` | `admin123` | ADMIN |

**Change these passwords after first login in a real shop.**

---

## 8. User roles

### SUPER_ADMIN

- Can open all pages
- Can create users (until `MAX_USERS` limit)
- Can see **all invoices**, including bills over LKR 10,000
- Can renew the 365-day license
- Can change billing stock mode (with stock / without stock)
- Can add special “Other Item” lines on the bill
- Can still log in when the license is expired (to renew)

### ADMIN

- Can manage products, invoices, returns, reports, settings
- Can manage **cashier** passwords only
- **Cannot** create users
- **Cannot** see bills over LKR 10,000
- **Cannot** see bills created by Super Admin (staff list hides those)

### CASHIER

- Main screen is POS
- Can view invoices (with the same visibility limits as Admin)
- Cannot open products / returns / reports / users / settings / bill deletions
- Needs Admin or Super Admin approval for wholesale mode

---

## 9. Main features

### POS (billing)

- Search / scan product
- Add to cart
- Change quantity
- Line discount
- Cash or Card payment
- Shows bill number like `INV-ABC-125`
- Shows **item count** as number of lines (integer), not sum of KG quantities
- Clear bill (Admin / Super Admin)
- Hold / park bill support in UI flow
- Print receipt after sale

### Products

- Create / update products
- Bulk **Import from Excel (`.xlsx`/`.xls`) or CSV (`.csv`)** with downloadable templates (automatically skips items already in stock)
- **Export to Excel / CSV**
- 50 items per page pagination (`Previous / Next`) with full-catalog search
- Cost, retail, wholesale prices
- Units: PCS or KG
- Receive stock
- Old / New price versions (O/N)
- Low stock warnings

### Invoices

- List invoices (50 per page pagination with full search and date/status filters)
- Open / print receipt again
- Cancel invoice with reason (stock returns)

### Returns

- Find original invoice
- Return selected items
- Stock goes back
- Return number like `RET-000001`

### Reports

- Daily sales
- Monthly sales
- Product sales
- Low stock
- Stock value
- High-value bills are filtered for non–Super Admin

### Users

- Create / update / list based on role rules
- Accounts & bcrypt password hashes sync automatically across all Electron PCs and Web via Cloudflare D1

### Settings

- Shop name, address, phone
- Receipt footer
- Invoice / return prefixes (settings keys exist)
- Max users
- Billing with stock count on/off
- Cloud API URL
- Customizable **Next Renewal Date** + quick `+365 Days` renewal (Super Admin only, synced across all PCs and Web)

### Bill deletions

- When a line is removed from an open bill, a message is saved
- Admin / Super Admin can review unseen deletions

### Sync

- Every important local change (invoices, cancellations, returns, products, stock adjustments, users) enters `sync_queue` and triggers an immediate upload (~150ms debounce)
- Background uploader retries every **5 seconds**
- Incremental catalog pull (`GET /api/products?since=`) runs every **10 seconds** (full reconciliation every 5 minutes)
- Shared user accounts & passwords (`GET /api/sync/users`) pull every **15 seconds** and on login retry

### Printing

- Receipt preview modal
- Silent print to thermal printer when possible
- Falls back to Windows print dialog if needed
- Receipt layout ~80–81mm wide

---

## 10. Important business rules

### Invoice number format

Final and draft bill numbers use:

```text
INV-ABC-125
```

Meaning:

- `INV` is always required
- 3 random letters (A–Z)
- 3 random digits (000–999)
- Always random
- Total identity is 9 characters (`INV` + 3 letters + 3 digits), plus hyphens in display

The number shown on the POS screen is passed into invoice create so the printed/saved bill matches what the cashier saw.

### High-value bills (LKR 10,000)

- Bills with `total_amount > 10000` are **saved normally**
- Super Admin can see them everywhere
- Admin and Cashier **cannot** see them in lists / reports / receipt UI helpers
- Bills of LKR 10,000 or less are visible to everyone

### Stock mode

- If “Billing With Stock Count” is ON: sale needs enough stock
- If OFF: sale can complete without blocking on stock

### License (customizable renewal date)

- Super Admin sets any **Next Renewal Date** (or clicks `+365 Days`) under **Settings → System**
- Synced via Cloudflare D1 (`/api/license/status`, `/api/license/renew`) so Admin, Cashier, and Super Admin bottom countdown bars update across Electron and Web
- When expired: Admin and Cashier cannot log in; Super Admin can still log in to set a new renewal date

---

## 11. Functions created (by module)

This section lists the main functions / methods that were built for the system.

### Database connection (`database/connection.js`)

| Function | Simple meaning |
|----------|----------------|
| `initializeDatabase` | Open SQLite DB and prepare it |
| `getDatabase` | Get the open DB connection |
| `closeDatabase` | Close DB cleanly |

### Migration runner (`database/migrations/runner.js`)

| Function | Simple meaning |
|----------|----------------|
| `runMigrations` | Apply pending schema migrations in order |

### Auth (`database/repositories/auth.js`) — `AuthRepository`

| Function | Simple meaning |
|----------|----------------|
| `login` | Check username/password offline |
| `verify` | Check if user id session is still valid |
| `getActiveUsers` | List active users |

### Users (`database/repositories/users.js`) — `UserRepository`

| Function | Simple meaning |
|----------|----------------|
| `create` | Create user (Super Admin only rules) |
| `update` | Update user / password with role limits |
| `list` | List users visible to current role |
| `get` | Get one user |
| `canManageUsersFully` | Helper: full user management? |
| `canChangePassword` | Helper: allowed to change this password? |

### Products (`database/repositories/products.js`) — `ProductRepository`

| Function | Simple meaning |
|----------|----------------|
| `getOtherItemCode` | Code used for Super Admin ad-hoc item |
| `isOtherItemProduct` | Check if product is the hidden Other Item |
| `ensureOtherItemProduct` | Create Other Item placeholder if missing |
| `create` | Add new product |
| `createOrReceive` | Create product or receive more stock |
| `update` | Edit product |
| `list` | List products |
| `get` | Get one product |
| `search` | Fast search by code/name |
| `getByItemCode` | Find by item code |
| `delete` | Delete product (when allowed) |

### Invoices (`database/repositories/invoices.js`) — `InvoiceRepository`

| Function | Simple meaning |
|----------|----------------|
| `_generateInvoiceNumber` | Make random `INV-ABC-125` unique number |
| `_isValidInvoiceNumber` | Check format `INV-XXX-999` |
| `create` | Full sale transaction (items, stock, sync queue) |
| `cancel` | Cancel bill + reverse stock + reason |
| `list` | List invoices with role visibility filters |
| `get` | Get one invoice + items |

### Returns (`database/repositories/returns.js`) — `ReturnsRepository`

| Function | Simple meaning |
|----------|----------------|
| `_generateReturnNumber` | Make return number |
| `create` | Create return and restore stock |
| `list` | List returns |
| `get` | Get one return |

### Stock (`database/repositories/stock.js`) — `StockRepository`

| Function | Simple meaning |
|----------|----------------|
| `adjust` | Manual stock up/down with reason |
| `getMovements` | Stock movement history |

### Settings (`database/repositories/settings.js`) — `SettingsRepository`

| Function | Simple meaning |
|----------|----------------|
| `_ensureBillingStockModeDefault` | Ensure stock mode setting exists |
| `_ensureLicenseDefaults` | Ensure license dates exist |
| `getLicenseStatus` | Days left / expired / etc. |
| `renewLicense` | Super Admin renews 365 days |
| `canRoleLoginWhenExpired` | Only Super Admin when expired |
| `get` / `getAll` | Read settings |
| `isBillingWithStockCount` | Is stock enforced on billing? |
| `set` | Save one setting (with role checks) |

### Reports (`database/repositories/reports.js`) — `ReportsRepository`

| Function | Simple meaning |
|----------|----------------|
| `dailySales` | Daily totals + invoice list |
| `monthlySales` | Monthly totals + daily breakdown |
| `productSales` | Product ranking |
| `lowStock` | Items at/under minimum |
| `stockValue` | Inventory value |

### Approvals (`database/repositories/approvals.js`) — `ApprovalRepository`

| Function | Simple meaning |
|----------|----------------|
| `create` | Create wholesale / sensitive approval request |
| `getPending` | List waiting approvals |
| `checkStatus` | Poll one request |
| `respond` | Approve or reject |
| `verifyAdmin` | Check admin credentials for approval |

### Bill deletions (`database/repositories/billDeletions.js`) — `BillDeletionsRepository`

| Function | Simple meaning |
|----------|----------------|
| `create` | Save “line removed from bill” notice |
| `list` | List notices |
| `markAdminSeen` | Mark notices as seen by admin |
| `countUnseenAdmin` | Count unseen for badge |

### Audit (`database/repositories/audit.js`) — `AuditRepository`

| Function | Simple meaning |
|----------|----------------|
| `list` | Read audit logs |

### Price versions (`database/repositories/priceVersions.js`)

| Function | Simple meaning |
|----------|----------------|
| `pricesEqual` | Compare two prices safely |
| `listVersions` | List O/N versions for a product |
| `getVersion` | Get one version |
| `syncProductTotals` | Keep product qty aligned with versions |
| `upsertVersion` | Insert or update a version |
| `addQuantityToVersion` | Add qty to a version |
| `sellableVersions` | Versions that can be sold |
| `attachToProduct` | Attach version info to product row |
| `splitIntoOldAndNew` | Split stock into Old/New prices |
| `rollForwardNewPrice` | Move New price forward when needed |

### Database utils

#### `database/utils/invoiceVisibility.js`

| Function | Simple meaning |
|----------|----------------|
| `isSuperAdminRole` | Is this role Super Admin? |
| `isBillVisibleInUi` | Can this role see this bill total? |
| `shouldHideHighValueBills` | Should SQL hide > 10,000? |

#### `database/utils/productSearch.js`

| Function | Simple meaning |
|----------|----------------|
| `escapeLike` | Escape LIKE wildcards |
| `toFtsQuery` | Build FTS query |
| `hasProductsFts` | Is FTS index available? |
| `searchProducts` | Search products fast |

#### `database/utils/sriLankaTime.js`

| Function | Simple meaning |
|----------|----------------|
| `slDateString` | Format date in Sri Lanka time |
| `slToday` | Today in Sri Lanka |
| `slYearMonthNow` | Current year/month in Sri Lanka |

### Frontend utils

#### `src/utils/posBill.ts`

| Function | Simple meaning |
|----------|----------------|
| `generateBillNumber` | Random `INV-ABC-125` |
| `nextBillReference` | New draft bill number for POS header |
| `formatDeletedItemLabel` | Text for deleted line notice |
| `buildDeletionMessage` | Full deletion message string |

#### `src/utils/invoiceVisibility.ts`

Same idea as database visibility helpers, used in React.

#### `src/utils/datetime.ts`

| Function | Simple meaning |
|----------|----------------|
| `slDateTime` / `slDate` / `slTime` | Display times in Sri Lanka |
| `slReceiptDateTime` | Receipt date/time text |
| `slToday` / `slYearMonthNow` | Calendar helpers |

#### `src/utils/scaleBarcode.ts`

| Function | Simple meaning |
|----------|----------------|
| `parseScaleBarcode` | Read weight/price from scale barcode |
| `scaleLineAmount` | Amount for scale line |
| `productMatchesScalePlu` | Match PLU to product |

#### `src/utils/pricing.ts`

| Function | Simple meaning |
|----------|----------------|
| `effectiveWholesalePrice` | Resolve wholesale price to use |

### Receipt UI (`src/components/ReceiptModal.tsx`)

| Function / part | Simple meaning |
|-----------------|----------------|
| `settingsMap` | Turn settings into key/value map |
| `money` / `qtyFmt` / `discFmt` | Format numbers for receipt |
| `formatReceiptDate` | Receipt date text |
| `shortText` | Shorten long text on small paper |
| `RECEIPT_PRINT_CSS` | Receipt look (font, columns, width) |
| `handlePrint` | Send HTML to Electron printer IPC |

### Electron printer (`electron/ipc/printer.js`)

| Function | Simple meaning |
|----------|----------------|
| `withTimeout` | Stop waiting if something hangs |
| `isVirtualPrinter` | Detect PDF / OneNote / etc. |
| `isThermalPrinter` | Detect XP-80C / thermal names |
| `pickReceiptPrinter` | Choose best printer |
| `buildPrintHtml` | Full HTML page for print window |
| `listPrintersSafe` | List printers with timeout |
| `electronPrint` | Call `webContents.print` with timeout |
| `printReceipt` | Main print flow |

### Electron main (`electron/main/index.js`)

| Function | Simple meaning |
|----------|----------------|
| `loadEnv` | Load `.env` |
| `writeStartupLog` | Save startup error to file |
| `showStartupError` | Show error dialog |
| `createWindow` | Open app window |

### Electron IPC (`electron/ipc/handlers.js`)

| Function | Simple meaning |
|----------|----------------|
| `registerIpcHandlers` | Register all desktop API channels |

### Sync

#### `sync/queue/manager.js` — `SyncQueueManager`

| Function | Simple meaning |
|----------|----------------|
| `getPending` | Get waiting sync rows |
| `markSyncing` | Mark as currently uploading |
| `markSynced` | Mark success |
| `markFailed` | Mark failed |
| `getStats` | Queue counts |

#### `sync/uploader/syncService.js` — `SyncUploaderService`

| Function | Simple meaning |
|----------|----------------|
| `getApiUrl` | Cloud base URL |
| `start` / `stop` | Start/stop background sync |
| `pullCatalog` | Download products from cloud |
| `runSyncCycle` | One upload cycle |
| `_buildEntityPayload` | Build payload for one queue row |

#### `sync/conflict/resolver.js` — `ConflictResolver`

| Function | Simple meaning |
|----------|----------------|
| `resolveProduct` | Resolve product conflict |
| `validateTransactionIdempotency` | Avoid duplicate cloud writes |

### Frontend services (`src/services/api.ts`)

| Service | Simple meaning |
|---------|----------------|
| `authService` | Login / verify |
| `userService` | Users |
| `productService` | Products |
| `invoiceService` | Invoices (local + cloud merge for list) |
| `returnService` | Returns |
| `stockService` | Stock adjust |
| `settingsService` | Settings |
| `licenseService` | License status / renew |
| `systemService` | Device id / DB status |
| `syncService` | Sync status / trigger |
| `auditService` | Audit logs |
| `reportService` | Reports |
| `approvalService` | Wholesale approvals |
| `billDeletionService` | Bill line deletion notices |

Helpers:

- `api.invoke` — call Electron IPC (or fall back)
- `persistToServer` — also send important writes to cloud when possible
- `newEntityId` — create UUID for new rows

### Web API adapter (`src/services/webApi.ts`)

| Function | Simple meaning |
|----------|----------------|
| `webApiInvoke` | Map IPC channel name to HTTP call on Worker |

### Auth hook (`src/hooks/useAuth.tsx`)

| Function | Simple meaning |
|----------|----------------|
| `AuthProvider` | Keep logged-in user in React |
| `useAuth` | Read user / login / logout / hasRole |

### Pages (screens)

| Page file | Simple meaning |
|-----------|----------------|
| `LoginPage.tsx` | Login screen |
| `MenuPage.tsx` | Main menu by role |
| `POSPage.tsx` | Billing / checkout |
| `ProductsPage.tsx` | Product management |
| `InvoicesPage.tsx` | Invoice list / cancel / reprint |
| `ReturnsPage.tsx` | Sales returns |
| `ReportsPage.tsx` | Reports |
| `UsersPage.tsx` | User management |
| `SettingsPage.tsx` | Shop settings + license |
| `BillDeletionsPage.tsx` | Deleted-line notices |

### Seed (`database/seed/seed.js`)

| Function | Simple meaning |
|----------|----------------|
| `seedDatabase` | Insert sample products (mainly for tests) |

---

## 12. IPC channels (Electron)

These are the main channels exposed through preload:

**Auth:** `auth:login`, `auth:logout`, `auth:verify`, `auth:getActiveUsers`

**Users:** `users:create`, `users:update`, `users:list`, `users:get`

**Products:** `products:create`, `products:createOrReceive`, `products:update`, `products:delete`, `products:list`, `products:get`, `products:search`, `products:getByItemCode`

**Invoices:** `invoices:create`, `invoices:cancel`, `invoices:list`, `invoices:get`

**Returns:** `returns:create`, `returns:list`, `returns:get`

**Stock:** `stock:adjust`, `stock:movements`

**Settings / license:** `settings:get`, `settings:set`, `license:status`, `license:renew`, `license:syncFromCloud`

**System / sync:** `system:getDeviceId`, `system:getDbStatus`, `sync:status`, `sync:trigger`

**Approvals:** `approval:create`, `approval:getPending`, `approval:check`, `approval:respond`, `approval:verifyAdmin`

**Bill deletions:** `billDeletion:create`, `billDeletion:list`, `billDeletion:markAdminSeen`, `billDeletion:countUnseenAdmin`

**Reports:** `reports:dailySales`, `reports:monthlySales`, `reports:productSales`, `reports:lowStock`, `reports:stockValue`

**Printer:** `printer:list`, `printer:printReceipt`

**Events (on):** `sync:update`, `connection:status`

---

## 13. Cloud API (Worker)

Main file: `cloudflare/worker/src/index.js`

Important handlers (simple list):

- Auth: login, verify
- Users: get/create/update
- Products: list/search/get/create/update/delete
- Invoices: list/get/create/cancel
- Returns: list/get/create
- Stock: adjust, movements
- Settings: get/set
- Reports: daily, monthly, top products, cashier summary, stock value
- Sync: `POST /api/sync`
- Approvals: create/list/get/respond/verify
- Bill deletions: create/list/mark seen/count unseen

Worker also applies the same Super Admin / LKR 10,000 visibility rules as the desktop app.

---

## 14. Database migrations

| Migration | What it did |
|-----------|-------------|
| `001_initial_schema.js` | Core tables + default users |
| `002_add_unit_column.js` | Product unit (PCS/KG) |
| `003_add_approval_requests.js` | Wholesale approval table |
| `004_remove_barcode.js` | Removed old barcode column approach |
| `005_remove_categories.js` | Removed category system |
| `006_add_bill_item_deletions.js` | Bill line deletion notices |
| `007_product_price_versions.js` | Old/New price versions |
| `008_product_search_indexes.js` | Faster product search indexes / FTS |

---

## 15. Scripts

| Script | Simple meaning |
|--------|----------------|
| `scripts/build-electron.js` | Package Windows EXE |
| `scripts/free-dev-port.js` | Free Vite port before `npm run dev` |
| `scripts/test-print-receipt.js` | Print smoke test |
| `scripts/test-print-large.js` | Print long bill test |
| `scripts/debug-print.js` | Diagnose print hang/crash |
| `scripts/delete-all-invoices.js` | Delete all invoices only (keep products) |
| `scripts/debug-sync-invoice.js` | Debug invoice sync |
| `scripts/inspect-sync-queue.js` | Inspect sync queue |
| `scripts/sync_all_now.js` | Force sync |
| `scripts/reset_invoices_stock.js` | Reset helper (use carefully) |

---

## 16. Problems faced and how they were fixed

This section records real problems faced while building and using the system, and how they were fixed. Written in simple language.

### Problem 1: Printing did nothing (no paper, no dialog, no clear error)

**What happened**

- App started fine
- Database and sync worked
- Clicking **Print** looked like nothing happened
- Sometimes Electron exited with code `4294967295` (this is like crash / force stop)

**Why it happened**

- Print code created a special print window that was `show: true` but placed far off-screen (`x/y = -20000`)
- On this Windows PC, that style of window could hang or crash Electron
- The UI waited for IPC forever, so the cashier saw no dialog and no error
- Also, using `silent: false` together with `deviceName` often prevents the Windows print dialog from opening

**How it was fixed**

- Use a normal hidden window (`show: false`) — this path was proven with a debug script
- Try silent print to XP-80C / default printer first
- If silent fails, open print dialog **without** forcing `deviceName`
- Add timeouts so listing printers or printing cannot hang forever
- Add logs at each step (button click → IPC received → content loaded → print callback)
- If main process still fails/times out, fall back to `window.print()` from the receipt preview

**Lesson**

Silent print on Windows is sensitive. Always test on the real thermal printer (XP-80C). Prefer simple hidden windows over off-screen visible windows.

---

### Problem 2: Print test scripts hung for a long time

**What happened**

- `npm run test:print` started
- Logs stopped after “start”
- Process ran for minutes and then died with exit `4294967295`

**Why it happened**

- Same unstable print-window approach
- Multiple silent attempts with long timeouts made it feel “dead”

**How it was fixed**

- Shorter timeouts
- Proven `show: false` path
- Debug script (`scripts/debug-print.js`) to find the exact hanging step
- Confirmed successful silent print to XP-80C after the fix

---

### Problem 3: Super Admin could not see all invoices (especially over LKR 10,000)

**What happened**

- Super Admin expected to see every bill (below and above LKR 10,000)
- Some lists looked incomplete
- Cloud list could fail for Super Admin when no extra filters were applied

**Why it happened**

- High-value filter is correct for Admin/Cashier
- For Super Admin with no other filters, cloud SQL sometimes built an empty `WHERE` clause (invalid SQL)
- Role checks needed to be stricter so Super Admin never gets creator-role exclusions by mistake

**How it was fixed**

- Local invoice list: Super Admin / `includeAllBills` skips amount filter and creator exclusions
- Frontend `invoiceService.list`: Super Admin keeps every merged invoice
- Invoices page: always sends `viewerRole: 'SUPER_ADMIN'` and `includeAllBills: true` for Super Admin
- Cloudflare Worker: fix empty `WHERE`, honor `includeAllBills` / Super Admin role
- Redeploy worker so cloud matches local rules

**Rule now**

- Super Admin → all invoices
- Admin / Cashier → hide > LKR 10,000 and hide Super Admin–created bills

---

### Problem 4: Item count on POS showed decimals like `2.25 items`

**What happened**

- Header showed something like `2.25 items`
- That was the sum of quantities (example: 1.250 kg + 1 pcs)

**Why it happened**

- UI used `cart.reduce((sum, item) => sum + item.quantity)`

**How it was fixed**

- Use `cart.length` instead
- Item number = count of lines on the bill
- Always an integer

---

### Problem 5: Bill numbers were long or sequential and not the required format

**What happened**

- Older format used long hex codes or padded numbers like `00000001`
- Shop wanted random short format with letters and digits

**Required format**

```text
INV-ABC-125
```

**How it was fixed**

- Added `generateBillNumber()` / updated `_generateInvoiceNumber()`
- Always `INV` + 3 random letters + 3 random digits
- Check uniqueness in SQLite before insert
- POS draft bill number is now the same format
- That draft number is sent into `invoices:create` so screen number = saved invoice number

---

### Problem 6: Receipt fonts / layout needed small shop adjustments

**What happened**

- Fonts were hard to read on thermal paper
- Column gaps for Qty / Price / Disc / Total felt tight
- Content needed a small right shift
- Page width needed +1mm

**How it was fixed (without redesigning the whole bill)**

- Set main bill font to **12.5px**
- Increase Qty/Price/Disc/Total column padding (about **1.5mm**)
- Move content **4mm to the right** (`margin-left: 4mm`)
- Set print page width to **81mm**
- Apply same CSS ideas in both:
  - `ReceiptModal.tsx` (preview)
  - `electron/ipc/printer.js` (actual print)

---

### Problem 7: Electron crash code `4294967295`

**What happened**

- During bad print attempts, Electron process exited with `4294967295`
- In unsigned 32-bit form this is `-1` (abnormal exit)

**Why it happened**

- Linked to unstable print window creation / print path crashes on Windows

**How it was fixed**

- Removed the off-screen `show: true` print window approach
- Stabilized printer module
- Added safer fallbacks and timeouts

---

### Problem 8: Categories / barcode fields complicated the product model

**What happened**

- Early design had categories/subcategories and barcode fields
- They added complexity for this shop’s workflow

**How it was fixed**

- Migrations removed categories and old barcode approach
- Search focuses on item code + name
- Scale barcode parsing remains as a utility for KG labels

---

### Problem 9: Wholesale pricing needed control

**What happened**

- Cashiers should not freely switch to wholesale without permission

**How it was fixed**

- Approval request flow
- Admin / Super Admin must approve
- Approval repository + IPC + Layout polling

---

### Problem 10: Internet can go down during shop hours

**What happened**

- Cloud-only POS would stop sales during outages

**How it was fixed**

- Offline-first design
- All checkout writes go to local SQLite first
- Sync queue uploads later
- Catalog can be pulled when online

---

### Problem 11: Duplicate sync / conflict risk across terminals

**What happened**

- Multiple PCs might upload the same logical sale if not careful

**How it was fixed**

- Sync queue with statuses
- Idempotency helpers in conflict resolver
- Cloud upsert / conflict handling for invoice numbers and ids

---

### Problem 12: Need to clear invoices for testing without deleting products

**What happened**

- Shop/testing needed empty invoice history
- Products must stay

**How it was fixed**

- Script: `scripts/delete-all-invoices.js`
- Deletes only invoice-related rows (and dependent return/sync rows needed for FK safety)
- Checks product count before and after
- Aborts with error if product count changes

---

### Problem 13: Super Admin cloud invoice list broke with no filters

**What happened**

- Super Admin open Invoices with no date/status filter
- Cloud query could become `WHERE` with nothing after it

**How it was fixed**

- Only add `WHERE` when there is at least one condition
- Deploy updated Worker

---

### Problem 14: Print success callback but confusing user experience

**What happened**

- Sometimes Electron reported print success, but user expected a visible dialog
- Or silent mode failed silently across machines

**How it was fixed**

- Prefer silent to real thermal/default printer
- Keep dialog fallback without `deviceName`
- Show error text in receipt modal when needed
- Keep print window alive briefly after success so Windows can spool the job

---

## 17. Tips for shops / other PCs

1. Prefer the **portable EXE** for quick setup on another computer.
2. Install **VC++ 2015–2022 x64** if native SQLite module fails.
3. Set **XP-80C** (or your thermal printer) as the Windows default printer.
4. Change default passwords immediately.
5. Super Admin should renew the 365-day license before it expires.
6. If invoices look missing for Super Admin after a cloud change, redeploy the Worker.
7. For print issues, check Electron main-process logs for `[IPC][printer]`.
8. Local DB lives in `%APPDATA%\lanka-stores-pos\` — backup that folder for safety.

---

## Quick reference

| Task | Command / place |
|------|-----------------|
| Run in development | `npm run dev` |
| Build Windows app | `npm run build` |
| Deploy cloud Worker | `cd cloudflare/worker && npx wrangler deploy --config wrangler.toml` |
| Run 100 POS tests | `node --test --test-reporter=dot tests/pos_comprehensive_50.test.js tests/pos_extended_50.test.js` |
| Test print | `npm run test:print` |
| Delete invoices only | `node scripts/delete-all-invoices.js` |
| Default Super Admin | `superadmin` / `admin123` |
| Default Admin | `admin` / `admin123` |
| Bill number example | `INV-ABC-125` |
| High-value threshold | `total_amount > 10000` (Super Admin only) |

---

## Summary

Buyra is a full offline-first POS:

- Local SQLite for never losing a sale
- Electron desktop app for cashiers
- Cloudflare Worker + D1 for multi-terminal sync
- Role-based access
- Thermal printing
- Reports, returns, stock, approvals, and license control

Many real shop problems (printing crashes, invoice visibility, bill number format, item counts, receipt layout) were found during use and fixed directly in the code paths above.

---

*Document version: matches the project state after invoice-number format `INV-ABC-125`, Super Admin full invoice visibility, stabilized thermal printing, and receipt layout tweaks (12.5px font, column gaps, 81mm width, 4mm right shift).*
