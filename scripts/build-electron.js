const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.join(__dirname, '..');
const tempOut = path.join(os.tmpdir(), 'lanka-stores-dist');
const projectOut = path.join(root, 'dist-electron');

console.log('[Build] Packaging Windows installer + portable EXE...');
execSync('npx electron-builder --win nsis portable --x64', {
  stdio: 'inherit',
  cwd: root,
});

if (!fs.existsSync(projectOut)) {
  fs.mkdirSync(projectOut, { recursive: true });
}

if (fs.existsSync(tempOut)) {
  const files = fs.readdirSync(tempOut);
  for (const file of files) {
    if (file.endsWith('.exe') || file.endsWith('.blockmap')) {
      const src = path.join(tempOut, file);
      const dest = path.join(projectOut, file);
      fs.copyFileSync(src, dest);
      console.log(`[Build] Output ready: ${file}`);
    }
  }
}

console.log('[Build] Done! Files are in dist-electron/');
console.log('[Build] On other PCs prefer: Lanka Stores POS-*-portable.exe (no install).');
console.log('[Build] If it still fails: install VC++ 2015-2022 x64, then run again.');
