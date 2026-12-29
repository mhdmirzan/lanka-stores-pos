# Important Notes & Shop Setup Checklist

Critical rules, pitfalls to avoid, and the checklist every developer must follow when customizing or deploying this POS template for a new shop.

---

## 1. Critical Rules (Do Not Break)

1. **Never share a D1 database or Worker URL between two shops.**
   - Always create a brand-new D1 database (`npx wrangler d1 create <shop>-pos-d1`) and replace `database_id` in `cloudflare/worker/wrangler.toml`.
   - Always update `.env` (`CLOUD_API_URL` and `VITE_CLOUD_API_URL`) before building the `.exe` or deploying Pages.
2. **Never commit secrets, `.env`, `.wrangler/`, or `.sqlite` files.**
   - `.gitignore` already excludes `.env`, `.wrangler/`, `*.sqlite`, `dist/`, and `dist-electron/`. Double-check `git status` before pushing.
3. **Keep core business rules intact unless the client explicitly asks to change them:**
   - **Offline-first SQLite + fast multi-PC sync:** Sales and writes save locally first (non-blocking UI), trigger an immediate cloud upload (~150ms debounce, 5s retry cycle), and pull incremental catalog updates (`GET /api/products?since=`) every **10 seconds** plus shared user accounts (`GET /api/sync/users`) every **15 seconds**.
   - **Shared multi-PC logins:** Creating users or changing passwords on any PC/Web syncs automatically through Cloudflare D1 to all other PCs (and retries a cloud user pull on login if a fresh PC hasn't synced yet).
   - **Bulk Excel/CSV import (skip-existing only):** Stock page supports importing `.xlsx`, `.xls`, and `.csv` files (plus exporting and downloadable sample templates). Any item whose `item_code` is already in stock is **automatically skipped** and never overwritten or restocked.
   - **50-item pagination:** Stock and Invoices pages render a maximum of **50 rows per page** with Previous/Next controls while search works across the entire dataset.
   - **Invoice number format:** `INV-ABC-125` (`INV` + 3 random letters + 3 random digits).
   - **High-value bill visibility:** Bills over `LKR 10,000` are hidden from `ADMIN` and `CASHIER` in lists/reports, and visible only to `SUPER_ADMIN`.
   - **Customizable access renewal date:** Managed exclusively under **Super Admin → Settings → System** (date picker + quick `+365 Days` shortcut). Synced across Cloudflare D1 (`/api/license/status`, `/api/license/renew`) so all Electron PCs and Web bottom countdown bars update within seconds. When expired, only `SUPER_ADMIN` can log in.
   - **Bill item deletions:** Removing items from an open bill logs a notification for Admins (`bill_item_deletions`).
   - **Sri Lanka Standard Time (UTC+5:30):** All daily/monthly reports and receipts use Sri Lanka time (`database/utils/sriLankaTime.js`, `src/utils/datetime.ts`, and Worker helpers).
4. **Do not break Windows thermal printing (80mm / XP-80C):**
   - `electron/ipc/printer.js` uses a hidden window (`show: false`), attempts silent print first, and falls back to the Windows print dialog without forcing `deviceName`. Avoid off-screen visible windows (they can hang or crash Electron on Windows).

---

## 2. New Shop Customization Checklist

When copying this template for a new client shop (e.g., `abc-mart-pos`), update **every** item below:

### A. Project & Build Identity
- [ ] `package.json` → update `name`, `repository.url`, `bugs.url`, `homepage`
- [ ] `electron-builder.yml` → update `appId`, `productName`, `copyright`, `directories.output`, `nsis.shortcutName`
- [ ] `scripts/build-electron.js` → update `tempOut` folder name and log text
- [ ] `scripts/free-dev-port.js` → update process filter string (`*<shop-folder-name>*`)
- [ ] `electron/main/index.js` → update `%APPDATA%\\<package-name>` hint in `showStartupError`
- [ ] `scripts/test-print-receipt.js` → update test receipt shop name

### B. Cloudflare Isolation (Separate Project)
- [ ] `cloudflare/worker/wrangler.toml` → unique `name` (`<shop>-pos-worker`), unique `database_name` (`<shop>-pos-d1`), and newly created `database_id`
- [ ] `wrangler.jsonc` → unique Pages project `name` (`<shop>-pos`)
- [ ] Run `npx wrangler d1 execute <shop>-pos-d1 --remote --file=schema.sql`
- [ ] Deploy Worker: `npx wrangler deploy --config wrangler.toml`
- [ ] `.env` → set both `CLOUD_API_URL` and `VITE_CLOUD_API_URL` to the new Worker URL
- [ ] Cloudflare Pages → set `VITE_CLOUD_API_URL` in **Settings → Environment variables**

### C. Security & First-Launch Shop Setup
- [ ] Log in as `superadmin` (`admin123`) and **change both `superadmin` and `admin` passwords immediately** (changes sync automatically to all other PCs & Web)
- [ ] Open **Settings** and configure:
  - Shop Name, Address, Phone, and Receipt Footer
  - Billing With Stock Count (ON/OFF per client preference)
  - Max Users limit
- [ ] Open **Settings → System** (Super Admin) and set the client's **Next Renewal Date** (countdown updates across all Electron PCs & Web bottom bars)
- [ ] If onboarding an existing inventory, use **Stock → Import Excel/CSV** (existing items are automatically skipped)

### D. Pre-Handover Verification Checklist
- [ ] Run the 100-case automated test suite (`node --test --test-reporter=dot tests/pos_comprehensive_50.test.js tests/pos_extended_50.test.js`) and confirm **100/100 pass**
- [ ] Test **multi-PC login sync**: create a cashier or change `admin` password on PC 1 and verify login works immediately on PC 2 and Web
- [ ] Test **offline sale**: disconnect internet, create a bill, confirm it saves locally, reconnect internet, confirm it syncs to the new D1 database
- [ ] Test **80mm receipt printing** on the client's real thermal printer (silent print + reprint from Invoices)
- [ ] Test **product search, bulk import/export, stock receive, return, and invoice cancel** (verify stock adjusts accurately)
- [ ] Test **role permissions**: log in as `CASHIER`, `ADMIN`, and `SUPER_ADMIN` to verify access restrictions and high-value bill visibility
- [ ] Test **portable `.exe`** on a clean Windows PC (if SQLite native module fails, install **Microsoft Visual C++ 2015–2022 Redistributable x64**)

---

## 3. Known Technical Notes

- **Cloudflare Account Limits:**
  - Cloudflare **Free** plan allows up to **10 D1 databases** per account.
  - For 10+ separate shops in one account, use the **Workers Paid** plan (\$5/month, supports up to 50,000 D1 databases) — or create a separate Cloudflare account per client.
- **Frontend Build Command:**
  - `npx vite build` builds `dist/renderer` cleanly.
  - Note that `npm run build:vite` runs `tsc` first; verify `npx tsc --noEmit` if using `npm run build:vite` in CI/Pages.
- **Local Backup:**
  - Always remind shop owners to periodically back up `%APPDATA%\<package-name>\pos-database.sqlite` in addition to Cloudflare D1 sync.
