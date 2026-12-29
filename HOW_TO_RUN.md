# How to Run & Deploy — Lanka Stores POS (Buyra)

Step-by-step guide for developers setting up, running, building, and deploying this POS system.

---

## 1. Prerequisites

- **Node.js** (LTS v20+ recommended) & `npm`
- **Git**
- **Cloudflare account** (for deploying Worker, D1 database, and Pages)
- **Windows** (required for building the Windows `.exe` installer / portable app and testing 80mm thermal receipt printing)

---

## 2. First-Time Setup

```powershell
npm install
```

Create or verify `.env` in the project root (copied from `.env.example`):

```env
CLOUD_API_URL=
VITE_CLOUD_API_URL=
```

Leave both blank for pure offline desktop testing, or set them to your local/deployed Cloudflare Worker URL.

---

## 3. Run Locally

### Option A: Desktop App (Electron + Local SQLite)
Runs the Vite frontend (`http://localhost:5173`) and opens the Electron desktop window:

```powershell
npm run dev
```

- Local SQLite database is created automatically on first launch at:
  `%APPDATA%\lanka-stores-pos\pos-database.sqlite`
- **Default logins** (seeded automatically on first migration; once changed on any PC connected to Cloudflare, all other PCs automatically receive the updated accounts and passwords):
  | Username | Password | Role |
  | --- | --- | --- |
  | `superadmin` | `admin123` | `SUPER_ADMIN` |
  | `admin` | `admin123` | `ADMIN` |

### Option B: Web Version + Local Cloudflare Worker
1. **Terminal 1 — Start local Worker + local D1:**
   ```powershell
   cd cloudflare/worker
   npx wrangler d1 execute lanka-stores-pos-d1 --local --file=schema.sql
   npx wrangler dev
   ```
2. Update `.env` in the project root with the local Worker URL (usually `http://127.0.0.1:8787`):
   ```env
   CLOUD_API_URL=http://127.0.0.1:8787
   VITE_CLOUD_API_URL=http://127.0.0.1:8787
   ```
3. **Terminal 2 — Start Vite frontend:**
   ```powershell
   npm run dev:vite
   ```
   Open `http://localhost:5173` in your browser.

---

## 4. Deploy to Cloudflare (New Shop / Separate Project)

### Step 1: Log in to Cloudflare
```powershell
cd cloudflare/worker
npx wrangler login
```

### Step 2: Create a New D1 Database
```powershell
npx wrangler d1 create lanka-stores-pos-d1
```
Copy the returned `database_id` into `cloudflare/worker/wrangler.toml`:
```toml
[[d1_databases]]
binding = "DB"
database_name = "lanka-stores-pos-d1"
database_id = "<PASTE_NEW_DATABASE_ID_HERE>"
```

### Step 3: Apply Database Schema & Deploy Worker
```powershell
npx wrangler d1 execute lanka-stores-pos-d1 --remote --file=schema.sql
npx wrangler deploy --config wrangler.toml
```
Note the deployed Worker URL, e.g.:
`https://lanka-stores-pos-worker.<your-subdomain>.workers.dev`

### Step 4: Connect Frontend & Desktop App to the Worker
Update `.env` in the project root:
```env
CLOUD_API_URL=https://lanka-stores-pos-worker.<your-subdomain>.workers.dev
VITE_CLOUD_API_URL=https://lanka-stores-pos-worker.<your-subdomain>.workers.dev
```

### Step 5: Build & Deploy Frontend to Cloudflare Pages
From the project root:
```powershell
npx vite build
npx wrangler pages deploy dist/renderer --project-name=lanka-stores-pos
```
> **Important:** If you connect Cloudflare Pages to GitHub for auto-deploys, add `VITE_CLOUD_API_URL` under **Pages Project → Settings → Environment variables**, set build command to `npx vite build`, and set output directory to `dist/renderer`.

---

## 5. Build Windows Desktop App (.exe)

Make sure `.env` contains the shop's live `CLOUD_API_URL` and `VITE_CLOUD_API_URL` **before** building, because `.env` is bundled into the installer/portable EXE.

```powershell
npx vite build
npm run build:electron
```

Output files are saved in `dist-electron/`:
- `Lanka Stores POS-1.0.0-portable.exe` (recommended for quick deployment on shop PCs — no install required)
- `Lanka Stores POS-1.0.0-win-x64.exe` (standard Windows installer)

---

## 6. Running Automated Tests (100 Test Cases)

Run the full 100-case POS test suite (covers auth, roles, multi-PC user/password sync, bulk Excel/CSV import & skip-existing, custom renewal dates, billing, returns, cancellations, stock, reports, and sync queue):

```powershell
node --test --test-reporter=dot tests/pos_comprehensive_50.test.js tests/pos_extended_50.test.js
```

---

## 7. Useful Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run Vite + Electron desktop app |
| `npm run dev:vite` | Run web frontend only (`http://localhost:5173`) |
| `npm run dev:electron` | Run Electron only (requires Vite running) |
| `npx vite build` | Build production web bundle into `dist/renderer` |
| `npm run build:electron` | Package Windows installer & portable `.exe` |
| `npm run test:print` | Smoke-test 80mm thermal receipt printing |
| `node --test --test-reporter=dot tests/pos_comprehensive_50.test.js tests/pos_extended_50.test.js` | Run all 100 POS tests |
