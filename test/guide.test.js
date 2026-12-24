// Usage: node test/guide.test.js   (no SSH needed: the setup walkthrough and its commands)
const Module = require('module'); const mock = require('./mock-vscode');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const fs = require('fs'); const path = require('path');
const pkg = require('../package.json'); const guide = require('../guide');
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const root = path.join(__dirname, '..');
const declared = new Set(pkg.contributes.commands.map(c => c.command));
const w = pkg.contributes.walkthroughs[0];
ok(guide.WALKTHROUGH === `${pkg.publisher}.${pkg.name}#${w.id}`, 'the command opens the contributed walkthrough');
ok(new Set(w.steps.map(s => s.id)).size === w.steps.length, 'unique step ids');
for (const s of w.steps) {
  const cmds = [...s.description.matchAll(/\(command:([^)]+)\)/g)].map(m => m[1]);
  const events = s.completionEvents.map(e => e.replace(/^onCommand:/, ''));
  ok(cmds.length > 0 && [...cmds, ...events].every(c => declared.has(c)) && fs.existsSync(path.join(root, s.media.markdown)), `step ${s.id}: commands and media exist`);
}
const modes = pkg.contributes.configuration.properties['rustiumSsh.mountMode'].enum;
ok(modes.join() === guide.MODES.map(m => m.mode).join(), 'mode picker matches the mountMode setting');
const tools = fs.readFileSync(path.join(root, 'media/walkthrough/tools.md'), 'utf8').replace(/ \\\n +/g, ' ');
ok(['mutagen', 'sshfs'].every(t => tools.includes(guide.installCommand(t, 'darwin'))), 'guide shows the commands the button types');
ok(guide.installCommand('sshfs', 'linux') === undefined, 'other platforms open the install page');

(async () => {
  const reg = {}; const typed = []; const updates = []; let choose; let answer;
  mock.commands.registerCommand = (id, fn) => { reg[id] = fn; return {}; };
  mock.window.showQuickPick = async items => items.find(choose);
  mock.window.showInformationMessage = async () => undefined;
  mock.window.showWarningMessage = async () => answer;
  mock.window.createTerminal = () => ({ show() { }, sendText: (t, run) => typed.push([t, run]) });
  mock.env = { openExternal: async u => typed.push([u, false]) };
  mock.ConfigurationTarget = { Global: 1 };
  mock.workspace.getConfiguration = () => ({ get: () => undefined, update: async (...a) => updates.push(a) });
  // Nonexistent configured paths = tools reported as missing, whatever this machine has.
  guide.activate({ subscriptions: [] }, { opts: () => ({ mutagenPath: '/nonexistent/m', sshfsPath: '/nonexistent/s' }) });
  choose = i => i.tool === 'mutagen'; await reg['rustiumSsh.installTools']();
  ok(typed.length === 1 && typed[0][1] === false, 'install command is typed, never run');
  choose = i => i.mode === 'auto'; await reg['rustiumSsh.chooseMode']();
  ok(JSON.stringify(updates) === '[["mountMode","auto",1]]' && typed.length === 1, 'mode saved to user settings');
  answer = 'Install'; choose = i => i.mode === 'mount'; await reg['rustiumSsh.chooseMode']();
  ok(updates.length === 2 && typed.length === 2, 'mode without its tool offers to install it');
  choose = () => false; await reg['rustiumSsh.chooseMode'](); await reg['rustiumSsh.installTools']();
  ok(updates.length === 2 && typed.length === 2, 'cancelling changes nothing');
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
