/* global __dirname, __filename, process, console, setTimeout, clearTimeout */
const fs = require('node:fs');
const path = require('node:path');
const { getTempFilePath } = require('../electron/bridges/tempDirBridge.cjs');

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(`${getTempFilePath('agent-approval')}-`);
  try {
    fs.writeFileSync(path.join(dir, 'stub-url.js'), 'export default "";\n');
    require('esbuild').buildSync({
      absWorkingDir: path.join(__dirname, '..'),
      entryPoints: ['scripts/agent-approval.fixture.tsx'],
      outfile: path.join(dir, 'bundle.js'), bundle: true, platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
      format: 'esm',
      alias: { 'pdfjs-dist/build/pdf.worker.min.mjs?url': path.join(dir, 'stub-url.js') },
      loader: { '.woff2': 'empty', '.svg': 'empty', '.ttf': 'empty' },
    });
    fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'none'">
      <div id="root"></div><script type="module" src="bundle.js"></script>`);
    fs.writeFileSync(path.join(dir, 'preload.cjs'), `
      const { contextBridge, ipcRenderer } = require('electron');
      const invoke = (name, args) => ipcRenderer.invoke('huntian:agent:session:' + name, args);
      contextBridge.exposeInMainWorld('huntian', {
        huntianSessionSetPlan: (chatSessionId, record) => invoke('plan:set', { chatSessionId, record }),
        huntianSessionClaimPlan: chatSessionId => invoke('plan:claim', { chatSessionId }),
        huntianSessionReleasePlan: chatSessionId => invoke('plan:release', { chatSessionId }),
        huntianSessionPlanHeartbeat: chatSessionId => invoke('plan:heartbeat', { chatSessionId }),
        huntianSessionListPlans: () => invoke('plan:list'),
        huntianSessionGetDeferred: chatSessionId => invoke('deferred:get', { chatSessionId }),
        huntianSessionSetDeferred: (chatSessionId, questions) => invoke('deferred:set', { chatSessionId, questions }),
      });
    `);
    for (const stage of ['run', 'reopen']) {
      const result = require('node:child_process').spawnSync(require('electron'), [__filename, stage, dir], {
        env: require('../electron/launchEnv.cjs').applyElectronLaunchEnv(process.env), stdio: 'inherit', timeout: 45000,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) { process.exitCode = result.status ?? 1; break; }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  const { app, BrowserWindow, session, ipcMain } = require('electron');
  const assert = require('node:assert/strict');
  const dir = process.argv.at(-1);
  app.setPath('userData', fs.mkdtempSync(path.join(dir, 'profile-')));
  const watchdog = setTimeout(() => { console.error('Approval test timed out'); app.exit(1); }, 30000);
  const run = (win, script) => win.webContents.executeJavaScript(`window.fixture.${script}`);
  async function test() {
    const { createSessionStore } = require('../electron/bridges/ai/huntianAgent/sessionStore.cjs');
    const sessionStore = createSessionStore({ root: path.join(dir, 'agent') });
    const trusted = new Set();
    require('../electron/bridges/ai/huntianAgent/handlers.cjs').registerHuntianAgentHandlers({
      ipcMain, stores: { sessionStore }, validateSender: event => trusted.has(event.sender),
    });
    const isolated = session.fromPartition('agent-approval-test');
    isolated.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_event, cb) => cb({ cancel: true }));
    async function open(id) {
      const win = new BrowserWindow({ show: false, width: 460, height: 740, webPreferences: {
        preload: path.join(dir, 'preload.cjs'), sandbox: true, session: isolated, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, webSecurity: false,
      } });
      trusted.add(win.webContents);
      win.webContents.on('console-message', (event) => {
        const p = event.params || event;
        console.log('[renderer]', p.message ?? JSON.stringify(p).slice(0, 200));
      });
      win.webContents.on('did-fail-load', (_e, code, desc, url) => console.log('[fail-load]', code, desc, url));
      win.webContents.on('render-process-gone', (_e, details) => console.log('[gone]', details.reason));
      await win.loadFile(path.join(dir, 'index.html'));
      await run(win, `select('${id}')`);
      return win;
    }
    const a = await open('a');
    if (process.argv.at(-2) === 'reopen') {
      assert.deepEqual(await run(a, 'reopen()'), { status: 'completed', version: 2, ended: 'aborted', resumable: false });
      console.log('PASS: fresh Electron process restored v2 and did not reopen the ended plan');
      return;
    }
    const b = await open('b');
    await run(a, "ask('permit')");
    await run(a, 'waitForCard(true)');
    await run(b, 'waitForCard(false)');
    await run(a, 'locate()');
    assert.deepEqual(await run(a, 'results()'), []);
    await run(b, "select('a')");
    await run(b, 'waitForCard(true)');
    await run(a, "select('b')");
    await run(a, 'waitForCard(false)');
    await run(a, "select('a')");
    await run(a, 'waitForCard(true)');
    await run(b, "click('once')");
    await run(a, 'waitForCard(false)');
    await run(b, 'waitForCard(false)');
    await run(a, "late('permit')");
    assert.deepEqual(await run(a, 'results()'), [true]);
    for (const action of ['reject', 'stop', 'timeout']) {
      await run(a, `ask('${action}')`);
      await run(a, 'waitForCard(true)');
      await run(b, 'waitForCard(true)');
      if (action === 'reject') await run(a, "click('reject')");
      if (action === 'stop') await run(a, 'stop()');
      await run(a, 'waitForCard(false)');
      await run(b, 'waitForCard(false)');
      await run(b, `late('${action}')`);
    }
    assert.deepEqual(await run(a, 'results()'), [true, false, false, false]);
    await run(a, 'question()');
    await run(b, 'waitForQuestion(true)');
    await run(a, 'stop()');
    await run(b, 'waitForQuestion(false)');
    const a2ui = await run(a, 'a2uiCard()');
    if (!/apply/.test(a2ui) || !/8080/.test(a2ui)) throw new Error('a2ui card result: ' + a2ui);
    console.log('PASS: official @a2ui surface rendered and answered in a real window');
    await run(a, 'inspect()');
    await run(b, 'approveInspection()');
    assert.deepEqual(await run(a, 'inspectionResult()'), {
      calls: ['huntian/sftp/stat'], evidence: [{ hostId: 'demo', kind: 'file', size: 128 }], paused: true,
    });
    await run(a, 'beginRepair()');
    await run(b, 'checkForeign()');
    await run(b, 'approveRepair()');
    assert.deepEqual(await run(a, 'finishRepair()'), ['corrected']);
    console.log('PASS: foreign window cannot end a claimed failure; revision approved across windows');
    assert.deepEqual(await run(a, 'closePlan()'), { reason: 'aborted', status: 'aborted', approvals: 1, goal: 'New' });
    console.log('PASS: collapse, expand and end failed plan during reply');
    console.log('PASS: two windows, session switching, locate, approve, reject, stop, timeout, stale replies, input and file inspection');
  }
  app.whenReady().then(test).then(() => { clearTimeout(watchdog); app.exit(0); }, error => { console.error(error); app.exit(1); });
}
