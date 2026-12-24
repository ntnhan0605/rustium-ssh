// Usage: node test/restore.test.js   (no SSH needed: what happens to a mounted folder when its window reopens)
const Module = require('module'); const mock = require('./mock-vscode');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const fs = require('fs'); const os = require('os'); const path = require('path');
const mnt = require('../mount'); const syncer = require('../sync'); const gitSsh = require('../git');
const t = require('../extension')._test;
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
Object.defineProperty(mock.Uri.prototype, 'fsPath', { get() { return this.path; } });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-'));
  Object.assign(mock.__config, { mountRoot: path.join(tmp, 'mnt'), syncRoot: path.join(tmp, 'sync') });
  mock.ProgressLocation = { Notification: 15 }; mock.ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
  mock.window.withProgress = (_o, fn) => fn({ report() { } });
  mock.window.showErrorMessage = async () => undefined;
  let tuned = 0; let mounted = false; let warned = 0; let answer; let calls = [];
  mock.workspace.getConfiguration = () => ({ get: (k, d) => mock.__config[k] ?? d, inspect: () => ({}), update: async () => { ok(mounted, 'settings are written only while mounted'); tuned++; } });
  mock.window.showWarningMessage = async () => { warned++; return answer; };
  mock.commands.executeCommand = async (...a) => { calls.push(a); };
  mock.workspace.updateWorkspaceFolders = (...a) => { calls.push(['update', ...a]); return true; };
  gitSsh.hideFromBuiltinGit = async () => false;
  t.init(); t.conns.connect = async () => '/home/u'; t.conns.run = async () => Buffer.from('');
  const state = { d: {}, get(k, def) { return this.d[k] ?? def; }, async update(k, v) { this.d[k] = v; } };
  const f = new t.Folders(state); t.setFolders(f); await f.remember('box', '/srv/app', 'prod');
  const o = { mountRoot: path.join(tmp, 'mnt'), syncRoot: path.join(tmp, 'sync') };
  const mp = mnt.mountPoint(o, 'box', '/srv/app'); const sp = syncer.syncPoint(o, 'box', '/srv/app');
  fs.mkdirSync(path.join(mp, '.vscode'), { recursive: true });
  const wf = { uri: mock.Uri.file(mp), name: 'prod', index: 0 }; const hit = f.byLocalPath(mp);
  mnt.isMounted = async () => mounted; mnt.mount = async () => { mounted = true; return mp; }; syncer.ensure = async () => sp;

  mock.__config.mountMode = 'sync';
  const to = await t.restoreMount(wf, hit);
  ok(to && to.fsPath === sp && tuned === 0, 'unmounted + sync mode: moves to the synced copy, writes nothing');
  mock.workspace.workspaceFolders = [wf];
  await t.moveFolders(new Map([[wf.uri.toString(), to]]));
  ok(calls.length === 1 && calls[0][0] === 'vscode.openFolder' && calls[0][1].fsPath === sp && warned === 0, 'the window opens the synced copy (.vscode alone is no reason to ask)');
  calls = []; const other = { uri: mock.Uri.file('/other'), name: 'other', index: 1 }; mock.workspace.workspaceFolders = [wf, other];
  await t.moveFolders(new Map([[wf.uri.toString(), to]]));
  ok(calls.length === 1 && calls[0][0] === 'update' && calls[0][2] === 2 && calls[0][3].uri.fsPath === sp && calls[0][3].name === 'prod' && calls[0][4].uri === other.uri, 'multi-root: only that folder is replaced, names kept');
  calls = []; mock.workspace.workspaceFolders = [wf]; fs.writeFileSync(path.join(mp, 'notes.txt'), 'x');
  await t.moveFolders(new Map([[wf.uri.toString(), to]]));
  ok(calls.length === 0 && warned === 1 && fs.existsSync(path.join(mp, 'notes.txt')), 'local-only files: asks first, touches nothing');
  answer = 'Open Synced Folder'; await t.moveFolders(new Map([[wf.uri.toString(), to]]));
  ok(calls.length === 1, 'local-only files: moves once confirmed');
  calls = []; await t.moveFolders(new Map()); ok(calls.length === 0, 'nothing moved: window left alone');

  mock.__config.mountMode = 'mount';
  ok(await t.restoreMount(wf, hit) === 'remounted' && tuned > 0, 'unmounted + mount mode: remounts, then tunes');
  mock.__config.mountMode = 'sync';
  ok(await t.restoreMount(wf, hit) === undefined, 'still mounted: stays, even if new folders would sync');
  await new Promise(r => setTimeout(r, 50)); // tuning runs in the background; let it finish while mounted
  mounted = false; t.conns.connect = async () => { throw Object.assign(new Error('down'), { kind: 'CONNECT' }); };
  ok(await t.restoreMount(wf, hit) === undefined, 'host unreachable: window left alone');
  fs.rmSync(tmp, { recursive: true });
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
