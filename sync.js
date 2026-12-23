'use strict';
// Pure Node helpers (no `vscode` import): keep a local copy of a remote folder in sync with
// Mutagen. The editor, language servers, formatters and linters then work on local files at
// local speed; Mutagen ships changes to the host in the background.
//
// Per remote folder:
//   - one two-way session: local copy <-> host, ignoring VCS dirs and node_modules
//     (git keeps running on the host through Git (SSH), so .git never needs to be copied);
//   - optionally one one-way-replica session per top-level node_modules dir, host -> local, so
//     TypeScript / Prettier / ESLint find packages locally without a second install.
// All sessions of a folder carry the label rustium-folder=<hash>.

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ssh = require('./ssh');
const mnt = require('./mount');

const DEFAULT_ROOT = path.join(os.homedir(), '.rustium-ssh', 'sync');
const BIN_DIR = path.join(os.homedir(), '.rustium-ssh', 'bin');

/**
 * Dependency / package folders: never synced either way, so each side installs its own
 * (packages built for the Linux host often carry native binaries that do not run on macOS).
 */
const DEFAULT_DEPENDENCY_DIRS = ['node_modules', 'bower_components', 'jspm_packages', '.pnpm-store', '.yarn/cache',
	'.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'target', '.gradle', 'Pods', '.dart_tool', '.bundle'];

/** Ignore list of the main (two-way) session. */
function mainIgnores(opts) {
	const deps = opts.syncDependencyDirs || DEFAULT_DEPENDENCY_DIRS;
	return [...new Set(['._*', '.DS_Store', 'node_modules', ...deps, ...(opts.syncIgnore || [])])];
}

/** Fingerprint of what the main session was created with; a change means it is recreated. */
function configTag(opts) {
	return crypto.createHash('sha1').update(JSON.stringify([opts.syncMode || 'two-way-safe', mainIgnores(opts)])).digest('hex').slice(0, 10);
}

/** Should host node_modules be copied to the local copy (one way)? Off = install locally. */
const replicateNodeModules = opts => opts.syncNodeModules === true;

function syncRoot(opts) {
	return path.resolve(ssh.expandHome((opts && opts.syncRoot) || DEFAULT_ROOT));
}

/** Local copy of a remote folder: <syncRoot>/<host>/<hash>/<basename>. */
function syncPoint(opts, authority, remotePath) {
	return mnt.mountPoint({ mountRoot: syncRoot(opts) }, authority, remotePath);
}

function folderHash(authority, remotePath) {
	return crypto.createHash('sha1').update(`${authority}:${remotePath}`).digest('hex').slice(0, 12);
}

const selector = (authority, remotePath) => `rustium-folder=${folderHash(authority, remotePath)}`;

/** mutagen binary: setting, then the usual install locations, then $PATH. */
function findMutagen(opts) {
	const configured = opts && opts.mutagenPath;
	if (configured) { return fs.existsSync(ssh.expandHome(configured)) ? ssh.expandHome(configured) : undefined; }
	for (const c of ['/opt/homebrew/bin/mutagen', '/usr/local/bin/mutagen', '/usr/bin/mutagen']) {
		if (fs.existsSync(c)) { return c; }
	}
	for (const dir of (process.env.PATH || '').split(path.delimiter)) {
		const c = path.join(dir, 'mutagen');
		if (dir && fs.existsSync(c)) { return c; }
	}
	return undefined;
}

/**
 * Mutagen runs `ssh` itself. Point it (MUTAGEN_SSH_PATH) at a wrapper that joins the extension's
 * ControlMaster, so a password / 2FA login done once in the editor is reused, and never prompts.
 */
function sshWrapperDir(opts) {
	const real = opts.sshPath && opts.sshPath !== 'ssh' ? ssh.expandHome(opts.sshPath) : '/usr/bin/ssh';
	const control = path.join(os.homedir(), '.ssh', 'rsm-%C');
	const script = `#!/bin/sh
exec ${ssh.q(real)} -o ControlMaster=auto -o ${ssh.q('ControlPath=' + control)} -o ControlPersist=${ssh.q(opts.controlPersist || '30m')} -o BatchMode=yes -o ServerAliveInterval=15 "$@"
`;
	fs.mkdirSync(BIN_DIR, { recursive: true });
	const f = path.join(BIN_DIR, 'ssh');
	let current = '';
	try { current = fs.readFileSync(f, 'utf8'); } catch { /* first run */ }
	if (current !== script) {
		fs.writeFileSync(f, script, { mode: 0o755 });
		fs.chmodSync(f, 0o755);
	}
	// mutagen also looks for scp next to ssh (only for agent install fallbacks).
	const scp = path.join(BIN_DIR, 'scp');
	if (!fs.existsSync(scp)) { try { fs.symlinkSync('/usr/bin/scp', scp); } catch { /* optional */ } }
	return BIN_DIR;
}

function run(opts, args, timeoutMs) {
	const bin = findMutagen(opts);
	if (!bin) {
		const e = new Error('Mutagen is not installed (brew install mutagen-io/mutagen/mutagen).');
		e.kind = 'NOMUTAGEN';
		return Promise.reject(e);
	}
	const env = { ...process.env, MUTAGEN_SSH_PATH: sshWrapperDir(opts) };
	return new Promise((resolve, reject) => {
		cp.execFile(bin, args, { env, timeout: timeoutMs || 60000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (!err) { resolve(String(stdout || '')); return; }
			const msg = String(stderr || '').trim() || err.message;
			const e = new Error(msg);
			e.kind = /Permission denied|Host key verification|passphrase|authentication/i.test(msg) ? 'AUTH' : 'OTHER';
			reject(e);
		});
	});
}

/** Mutagen URL of a remote path: [user@]host[:port]:path */
function remoteUrl(authority, remotePath) {
	const { dest, port } = ssh.parseAuthority(authority);
	return `${dest}${port ? ':' + port : ''}:${remotePath}`;
}

/** Sessions of a folder: [{ name, status, conflicts, problems, mode, alpha, beta }]. */
async function sessions(opts, authority, remotePath) {
	const out = await run(opts, ['sync', 'list', '--label-selector', selector(authority, remotePath), '--template', '{{ json . }}']);
	let list;
	try { list = JSON.parse(out.trim() || '[]') || []; } catch { list = []; }
	return list.map(s => ({
		name: s.name,
		status: s.status,
		mode: s.mode,
		paused: !!s.paused,
		conflicts: (s.conflicts || []).length,
		problems: [s.alpha, s.beta].reduce((n, e) => n + ((e && e.scanProblems) || []).length + ((e && e.transitionProblems) || []).length, 0),
		lastError: s.lastError || '',
		alphaConnected: !!(s.alpha && s.alpha.connected),
		betaConnected: !!(s.beta && s.beta.connected),
		labels: s.labels || {},
	}));
}

/** Top-level node_modules dirs on the host (not nested inside another node_modules). */
async function remoteNodeModules(conns, authority, remotePath) {
	const script = `cd ${ssh.q(remotePath)} 2>/dev/null || exit 0
find . -maxdepth 4 \\( -name .git -o -name node_modules \\) -prune -name node_modules -type d -print 2>/dev/null | head -n 20`;
	const out = (await conns(authority, script)).toString('utf8');
	return out.split('\n').map(s => s.trim().replace(/^\.\//, '')).filter(Boolean);
}

function baseArgs(opts, authority, remotePath, name) {
	return ['sync', 'create', '--name', name, '--label', selector(authority, remotePath), '--label', 'rustium=1',
		'--symlink-mode', 'portable'];
}

/**
 * Creates the folder's sessions if they do not exist (resumes paused ones) and waits for the
 * first pass of the main session. `conns(authority, script)` runs a script on the host.
 * Resolves with the local folder.
 */
async function ensure(opts, conns, authority, remotePath, onProgress) {
	const lp = syncPoint(opts, authority, remotePath);
	fs.mkdirSync(lp, { recursive: true });
	const hash = folderHash(authority, remotePath);
	const main = `rsm-${hash}`;
	let existing = await sessions(opts, authority, remotePath);
	const tag = configTag(opts);
	const stale = existing.filter(s => (s.name === main && s.labels['rustium-cfg'] !== tag)
		|| (s.labels['rustium-role'] === 'node_modules' && !replicateNodeModules(opts)));
	for (const s of stale) {
		// Mutagen cannot change a session's ignores: end it and create it again. The new two-way
		// session starts without history, so it only adds what is missing on either side.
		onProgress && onProgress(`updating ${s.name}`);
		await run(opts, ['sync', 'terminate', s.name]);
	}
	if (stale.length) { existing = existing.filter(s => !stale.includes(s)); }
	const names = new Set(existing.map(s => s.name));

	if (existing.some(s => s.paused)) {
		await run(opts, ['sync', 'resume', '--label-selector', selector(authority, remotePath)]);
	}

	if (!names.has(main)) {
		onProgress && onProgress('creating sync session');
		const args = baseArgs(opts, authority, remotePath, main);
		args.push('--label', `rustium-cfg=${tag}`, '--mode', opts.syncMode || 'two-way-safe', '--ignore-vcs');
		for (const ig of mainIgnores(opts)) { args.push('--ignore', ig); }
		// Linux hosts are watched by polling (default 10 s); a small tree can be rescanned often.
		args.push('--watch-polling-interval-beta', String(opts.syncPollSeconds || 2));
		args.push(lp, remoteUrl(authority, remotePath));
		// The first connection installs Mutagen's agent on the host (once, a few MB).
		await run(opts, args, 300000);
	}

	if (replicateNodeModules(opts)) {
		let dirs = [];
		try { dirs = await remoteNodeModules(conns, authority, remotePath); } catch { /* optional */ }
		for (const rel of dirs) {
			const nm = `rsm-${hash}-nm-${crypto.createHash('sha1').update(rel).digest('hex').slice(0, 6)}`;
			if (names.has(nm)) { continue; }
			const local = path.join(lp, ...rel.split('/'));
			fs.mkdirSync(local, { recursive: true });
			const args = baseArgs(opts, authority, remotePath, nm);
			args.push('--label', 'rustium-role=node_modules', '--mode', 'one-way-replica', '--ignore', '.cache', '--ignore', '._*', '--ignore', '.DS_Store');
			args.push('--watch-polling-interval-alpha', '10');
			args.push(remoteUrl(authority, path.posix.join(remotePath, rel)), local); // alpha = host, beta = local
			await run(opts, args, 300000);
		}
	}

	onProgress && onProgress('first sync');
	await flush(opts, authority, remotePath, main);
	return lp;
}

/** Waits until pending changes are synced (one session, or all of the folder's). */
async function flush(opts, authority, remotePath, name, timeoutMs) {
	const args = name ? ['sync', 'flush', name] : ['sync', 'flush', '--label-selector', selector(authority, remotePath)];
	await run(opts, args, timeoutMs || 600000);
}

/** Stops syncing a folder (the local copy stays on disk). */
async function terminate(opts, authority, remotePath) {
	await run(opts, ['sync', 'terminate', '--label-selector', selector(authority, remotePath)]);
}

async function pause(opts, authority, remotePath) {
	await run(opts, ['sync', 'pause', '--label-selector', selector(authority, remotePath)]);
}

module.exports = { DEFAULT_ROOT, DEFAULT_DEPENDENCY_DIRS, mainIgnores, configTag, syncRoot, syncPoint, folderHash, selector, findMutagen, remoteUrl, sessions, ensure, flush, terminate, pause, run, _test: { remoteNodeModules } };
