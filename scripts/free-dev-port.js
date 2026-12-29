/**
 * Stop a previous `npm run dev` so port 5173 and the Electron
 * user-data folder are free before Vite and Electron start again.
 */
const { execFileSync } = require('child_process');

const PORT = 5173;

function exec(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (err) {
    return String(err.stdout || '');
  }
}

function listeningPids(port) {
  if (process.platform !== 'win32') return [];
  const out = exec('netstat', ['-ano', '-p', 'tcp']);
  const pids = new Set();
  const suffix = `:${port}`;
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[0] !== 'TCP') continue;
    if (parts[3] !== 'LISTENING') continue;
    if (!parts[1].endsWith(suffix)) continue;
    const pid = Number(parts[parts.length - 1]);
    if (pid > 0) pids.add(pid);
  }
  return [...pids];
}

function projectElectronPids() {
  if (process.platform !== 'win32') return [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | " +
    "Where-Object { $_.CommandLine -like '*lanka-stores-pos*' } | " +
    'Select-Object -ExpandProperty ProcessId';
  const out = exec('powershell', ['-NoProfile', '-Command', script]);
  return out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => pid > 0);
}

function kill(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    console.log(`[dev] Stopped leftover process ${pid}`);
  } catch {
    // Already gone — usually a child of a process stopped just above.
  }
}

const seen = new Set();
for (const pid of [...projectElectronPids(), ...listeningPids(PORT)]) {
  if (seen.has(pid) || pid === process.pid) continue;
  seen.add(pid);
  kill(pid);
}

if (seen.size === 0) {
  console.log('[dev] Port 5173 is free');
} else {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
}
