'use strict';
// Setup guide: the walkthrough (package.json > contributes.walkthroughs) and the commands behind its buttons.

const os = require('os');
const vscode = require('vscode');
const mnt = require('./mount');
const syncer = require('./sync');

const WALKTHROUGH = 'ntnhan0605.rustium-ssh#setup';

const MODES = [
	{ mode: 'auto', detail: 'Sync if Mutagen is installed, else mount if sshfs is installed, else virtual' },
	{ mode: 'sync', needs: 'mutagen', detail: 'Local copy kept in sync by Mutagen; best on slow links' },
	{ mode: 'mount', needs: 'sshfs', detail: 'Remote folder mounted with sshfs' },
	{ mode: 'virtual', detail: 'sshfs:// folder, nothing to install; not supported by VSRustium' },
];

/** Shell command that installs a tool, or undefined when there is no single command for the platform. */
function installCommand(tool, platform = process.platform) {
	if (platform === 'darwin') {
		return tool === 'mutagen'
			? 'brew install mutagen-io/mutagen/mutagen'
			: 'brew install --cask macos-fuse-t/cask/fuse-t macos-fuse-t/cask/fuse-t-sshfs';
	}
	return undefined;
}

const INSTALL_PAGE = { mutagen: 'https://mutagen.io/documentation/introduction/installation', sshfs: 'https://github.com/libfuse/sshfs#installation' };

function activate(context, { opts }) {
	const found = () => ({ mutagen: syncer.findMutagen(opts()), sshfs: mnt.findSshfs(opts()) });

	const install = tool => {
		const cmd = installCommand(tool);
		if (!cmd) { return vscode.env.openExternal(vscode.Uri.parse(INSTALL_PAGE[tool])); }
		const term = vscode.window.createTerminal({ name: `Install ${tool}`, cwd: os.homedir() });
		term.show();
		term.sendText(cmd, false); // typed, not run: the user presses Enter
	};

	const installTools = async () => {
		const have = found();
		const pick = await vscode.window.showQuickPick([
			{ tool: 'mutagen', label: 'Mutagen', description: have.mutagen ? `installed: ${have.mutagen}` : 'not installed', detail: 'Sync mode: edit a local copy. Recommended for slow links' },
			{ tool: 'sshfs', label: 'sshfs', description: have.sshfs ? `installed: ${have.sshfs}` : 'not installed', detail: 'Mount mode: open the remote folder itself' },
		], { title: 'Install Tools', placeHolder: 'Either one is enough' });
		if (!pick) { return; }
		if (have[pick.tool]) { return void vscode.window.showInformationMessage(`SSH: ${pick.label} is already installed (${have[pick.tool]}).`); }
		return install(pick.tool);
	};

	const chooseMode = async () => {
		const have = found();
		const current = opts().mountMode || 'auto';
		const pick = await vscode.window.showQuickPick(MODES.map(m => ({
			...m, label: m.mode,
			description: [m.mode === current && 'current', m.needs && !have[m.needs] && `needs ${m.needs}`].filter(Boolean).join(', '),
		})), { title: 'Choose How Folders Open', placeHolder: 'Applies to folders you open from now on' });
		if (!pick) { return; }
		await vscode.workspace.getConfiguration('rustiumSsh').update('mountMode', pick.mode, vscode.ConfigurationTarget.Global);
		if (pick.needs && !have[pick.needs]) {
			const c = await vscode.window.showWarningMessage(`SSH: "${pick.mode}" needs ${pick.needs}, which is not installed.`, 'Install');
			if (c) { return install(pick.needs); }
		}
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('rustiumSsh.setupGuide', () => vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH, false)),
		vscode.commands.registerCommand('rustiumSsh.installTools', installTools),
		vscode.commands.registerCommand('rustiumSsh.chooseMode', chooseMode),
	);
}

module.exports = { WALKTHROUGH, MODES, installCommand, activate };
