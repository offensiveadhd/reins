// For scripts/smoke-electron.mjs, scenario `lifetime`: two executables that are not simply
// "the app", as `reins-electron --debug-port` meets them.
//
//   REINS_SMOKE_STARTER=starter   a starter: it takes the debugging switch off itself, starts
//                                 the real app (REINS_SMOKE_APP, the Notes example, with
//                                 --foreign) with the same switch, and exits. What an
//                                 installer's small launcher does.
//   REINS_SMOKE_STARTER=relaunch  an app that starts itself again: it shows a window, and a
//                                 few seconds later it relaunches itself with the same
//                                 switches and exits. The second instance stays.
//
//   electron scripts/smoke/electron-starter.cjs --user-data-dir=<throwaway>
const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mode = process.env.REINS_SMOKE_STARTER;
const profile = process.argv.find((a) => a.startsWith('--user-data-dir='));

if (mode === 'starter') {
  const port = app.commandLine.getSwitchValue('remote-debugging-port');
  app.commandLine.removeSwitch('remote-debugging-port');
  spawn(process.execPath, [`--remote-debugging-port=${port}`, process.env.REINS_SMOKE_APP, '--foreign', profile], { detached: true, stdio: 'ignore' }).unref();
  setTimeout(() => app.exit(0), 400);
} else {
  const second = process.argv.includes('--second');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 420, height: 320 });
    await win.loadURL(pathToFileURL(path.join(__dirname, 'other-file.html')).href).catch(() => {});
    console.log(`starter: ${second ? 'second' : 'first'} instance, window loaded`);
    if (second) return;
    setTimeout(() => {
      // The same switches, the debugging port among them: the app comes back as another process.
      app.relaunch({ args: process.argv.slice(1).concat(['--second']) });
      app.exit(0);
    }, Number(process.env.REINS_SMOKE_RELAUNCH_MS ?? 4000));
  });
}
