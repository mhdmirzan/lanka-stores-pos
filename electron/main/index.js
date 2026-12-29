const { app, BrowserWindow, ipcMain, dialog, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { initializeDatabase, getDatabase, closeDatabase } = require('../../database/connection');
const { runMigrations } = require('../../database/migrations/runner');
const { registerIpcHandlers } = require('../ipc/handlers');

const DEFAULT_CLOUD_API_URL = 'https://lanka-stores-pos-worker.lanka-stores-pos.workers.dev';

function writeStartupLog(message) {
  try {
    const logDir = app.isReady() ? app.getPath('userData') : process.env.TEMP || process.cwd();
    const logPath = path.join(logDir, 'startup-error.log');
    fs.writeFileSync(
      logPath,
      `[${new Date().toISOString()}]\n${message}\n`,
      'utf8'
    );
    return logPath;
  } catch {
    return null;
  }
}

function showStartupError(error) {
  const msg = error instanceof Error ? `${error.message}\n\n${error.stack || ''}` : String(error);
  const logPath = writeStartupLog(msg);
  const isSqlite = /SqliteError|FOREIGN KEY|SQLITE_/i.test(msg);
  const isNative =
    !isSqlite &&
    /NODE_MODULE_VERSION|was compiled against|dynamic link library|not a valid Win32|Cannot find module .*better-sqlite/i.test(
      msg
    );
  let hint = '';
  if (isSqlite) {
    hint =
      '\n\nDatabase setup failed. Uninstall the app, delete this folder, then reinstall:\n%APPDATA%\\lanka-stores-pos';
  } else if (isNative) {
    hint =
      '\n\nThis PC may be missing Microsoft Visual C++ Redistributable (x64).\nInstall “VC++ 2015–2022 x64” from Microsoft, then try again.';
  }
  const logHint = logPath ? `\n\nDetails saved to:\n${logPath}` : '';
  try {
    dialog.showErrorBox('Buyra failed to start', `${msg.slice(0, 1200)}${hint}${logHint}`);
  } catch {
    console.error('[Main] Startup error:', msg);
  }
}

// Load environment variables from .env file if present
function loadEnv() {
  const candidatePaths = [
    path.join(__dirname, '..', '..', '.env'),
    path.join(process.cwd(), '.env'),
    process.resourcesPath ? path.join(process.resourcesPath, '.env') : null,
  ].filter(Boolean);

  for (const envPath of candidatePaths) {
    try {
      if (fs.existsSync(envPath)) {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith('#')) {
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx !== -1) {
              const key = trimmed.slice(0, eqIdx).trim();
              const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
              if (key && !process.env[key]) {
                process.env[key] = val;
              }
            }
          }
        }
        console.log(`[Main] Loaded .env from: ${envPath}`);
        break;
      }
    } catch (envErr) {
      console.warn(`[Main] Could not read .env at ${envPath}:`, envErr);
    }
  }

  if (!process.env.CLOUD_API_URL) {
    process.env.CLOUD_API_URL = DEFAULT_CLOUD_API_URL;
  }
}
loadEnv();

let mainWindow = null;
let allowAppQuit = false;

function createWindow() {
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
  mainWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    minWidth: 1024,
    minHeight: 700,
    title: 'Buyra',
    fullscreen: true,
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    show: false,
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.removeMenu();

  // Show window full-screen covering the entire display on startup
  mainWindow.once('ready-to-show', () => {
    const bounds = screen.getPrimaryDisplay().bounds;
    mainWindow.setBounds(bounds);
    mainWindow.setFullScreen(true);
    mainWindow.show();
    mainWindow.focus();
  });

  // Block Alt+F4 / Ctrl+W so the app can only be closed via the confirmed ✕ button
  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = (input.key || '').toLowerCase();
    if (
      (input.alt && key === 'f4') ||
      ((input.control || input.meta) && key === 'w')
    ) {
      event.preventDefault();
    }
  });

  // Only allow closing when explicitly confirmed via the top-right ✕ button
  mainWindow.on('close', (event) => {
    if (!allowAppQuit) {
      event.preventDefault();
    }
  });

  // Load the app
  if (!app.isPackaged || process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173');
    if (process.env.OPEN_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools();
    }
  } else {
    const indexHtml = path.join(app.getAppPath(), 'dist', 'renderer', 'index.html');
    mainWindow.loadFile(indexHtml).catch((err) => {
      showStartupError(err);
      app.quit();
    });
  }

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    showStartupError(new Error(`Failed to load UI (${code}): ${desc}\nURL: ${url}`));
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  try {
    // Initialize SQLite database
    const dbPath = path.join(app.getPath('userData'), 'pos-database.sqlite');
    initializeDatabase(dbPath);

    // Run database migrations
    const db = getDatabase();
    runMigrations(db);

    // Device ID resolution for multi-terminal tracking
    const deviceIdPath = path.join(app.getPath('userData'), 'device-id.txt');
    let deviceId = 'POS-TERMINAL';
    try {
      if (fs.existsSync(deviceIdPath)) {
        deviceId = fs.readFileSync(deviceIdPath, 'utf8').trim();
      } else {
        const { v4: uuidv4 } = require('uuid');
        deviceId = `POS-${uuidv4().substring(0, 8).toUpperCase()}`;
        fs.writeFileSync(deviceIdPath, deviceId);
      }
    } catch (idErr) {
      console.warn('[Main] Device ID resolution warning:', idErr);
    }

    // Start background sync service (offline-first sync queue uploader)
    let syncService = null;
    try {
      const { SyncUploaderService } = require('../../sync/uploader/syncService');
      syncService = new SyncUploaderService(db, { deviceId });
      syncService.start();
    } catch (syncErr) {
      console.error('[Main] Sync service initialization error:', syncErr);
    }

    // Register IPC handlers
    registerIpcHandlers(ipcMain, syncService);

    // Window control IPC handlers (Minimize, Maximize/Restore, and confirmed Exit)
    ipcMain.handle('window:minimize', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isFullScreen()) {
          mainWindow.setFullScreen(false);
        }
        mainWindow.minimize();
      }
      return { success: true };
    });

    ipcMain.handle('window:toggleMaximize', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return { success: false, isMaximized: false };
      if (mainWindow.isFullScreen() || mainWindow.isMaximized()) {
        mainWindow.setFullScreen(false);
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        const { width, height } = screen.getPrimaryDisplay().workAreaSize;
        const targetW = Math.min(1280, width - 80);
        const targetH = Math.min(800, height - 80);
        mainWindow.setSize(targetW, targetH);
        mainWindow.center();
        return { success: true, isMaximized: false };
      } else {
        const bounds = screen.getPrimaryDisplay().bounds;
        mainWindow.setBounds(bounds);
        mainWindow.setFullScreen(true);
        return { success: true, isMaximized: true };
      }
    });

    ipcMain.handle('app:quit', () => {
      allowAppQuit = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(false);
        mainWindow.close();
      }
      app.quit();
      return { success: true };
    });

    // Create the main window
    createWindow();

    console.log('[Main] Application started successfully');
    console.log('[Main] Database path:', dbPath);
  } catch (error) {
    console.error('[Main] Failed to start application:', error);
    showStartupError(error);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  closeDatabase();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// Security: Prevent new windows
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(() => {
    return { action: 'deny' };
  });
});
