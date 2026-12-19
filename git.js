'use strict';
// "Git (SSH)": a Source Control provider that runs git ON the remote host over the shared ssh
// connection. Git through a local sshfs mount pays one network round trip per stat/read
// (git status on a few hundred files took minutes over a 150 ms link); on the host it takes ms.
// The built-in Git extension is told to ignore mounted folders (git.ignoredRepositories).

const vscode = require('vscode');
const path = require('path');
const ssh = require('./ssh');

const SCHEME = 'rustium-git';
let d; // deps from extension.js: { conns, toRemote, localUriFor, remoteWorkspaceFolders, log, openTerminal }

// ---------------------------------------------------------------- pure helpers (tested)

/** Parses `git status --porcelain=v2 -z --branch --untracked-files=all`. */
function parseStatus(buf) {
	const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
	const tok = s.split('\0');
	const out = { branch: { oid: '', head: '', upstream: '', ahead: 0, behind: 0 }, entries: [] };
	for (let i = 0; i < tok.length; i++) {
		const t = tok[i];
		if (!t) { continue; }
		if (t.startsWith('# ')) {
			const [k, ...v] = t.slice(2).split(' ');
			const val = v.join(' ');
			if (k === 'branch.oid') { out.branch.oid = val; }
			else if (k === 'branch.head') { out.branch.head = val; }
			else if (k === 'branch.upstream') { out.branch.upstream = val; }
			else if (k === 'branch.ab') { const m = /^\+(\d+) -(\d+)$/.exec(val); if (m) { out.branch.ahead = +m[1]; out.branch.behind = +m[2]; } }
			continue;
		}
		const type = t[0];
		if (type === '1') {
			const f = t.split(' '); // 1 XY sub mH mI mW hH hI path
			out.entries.push({ x: f[1][0], y: f[1][1], path: f.slice(8).join(' ') });
		} else if (type === '2') {
			const f = t.split(' '); // 2 XY sub mH mI mW hH hI Xscore path \0 orig
			out.entries.push({ x: f[1][0], y: f[1][1], path: f.slice(9).join(' '), orig: tok[++i] });
		} else if (type === 'u') {
			const f = t.split(' '); // u XY sub m1 m2 m3 mW h1 h2 h3 path
			out.entries.push({ x: f[1][0], y: f[1][1], path: f.slice(10).join(' '), conflict: true });
		} else if (type === '?') {
			out.entries.push({ x: '?', y: '?', path: t.slice(2), untracked: true });
		}
	}
	return out;
}

/** Splits status entries into the three SCM groups, with a one-letter status each. */
function groupEntries(entries) {
	const merge = [], index = [], workingTree = [];
	for (const e of entries) {
		if (e.conflict) { merge.push({ path: e.path, status: '!' }); continue; }
		if (e.untracked) { workingTree.push({ path: e.path, status: 'U' }); continue; }
		if (e.x !== '.') { index.push({ path: e.path, orig: e.orig, status: e.x === 'R' ? 'R' : e.x === 'C' ? 'C' : e.x }); }
		if (e.y !== '.') { workingTree.push({ path: e.path, status: e.y }); }
	}
	return { merge, index, workingTree };
}

const STATUS = {
	M: { letter: 'M', label: 'Modified', color: 'gitDecoration.modifiedResourceForeground' },
	A: { letter: 'A', label: 'Added', color: 'gitDecoration.addedResourceForeground' },
	D: { letter: 'D', label: 'Deleted', color: 'gitDecoration.deletedResourceForeground', strike: true },
	R: { letter: 'R', label: 'Renamed', color: 'gitDecoration.renamedResourceForeground' },
	C: { letter: 'C', label: 'Copied', color: 'gitDecoration.addedResourceForeground' },
	T: { letter: 'T', label: 'Type Changed', color: 'gitDecoration.modifiedResourceForeground' },
	U: { letter: 'U', label: 'Untracked', color: 'gitDecoration.untrackedResourceForeground' },
	'!': { letter: '!', label: 'Conflict', color: 'gitDecoration.conflictingResourceForeground' },
};

// ---------------------------------------------------------------- repository

class Repo {
	/**
	 * @param authority ssh host
	 * @param root remote repository top level
	 * @param label environment name shown in the SCM view
	 * @param rootUri the workspace uri the SCM view anchors to
	 */
	constructor(authority, root, label, rootUri) {
		this.authority = authority;
		this.root = root;
		this.label = label;
		this.status = { branch: {}, entries: [] };
		this.sc = vscode.scm.createSourceControl('rustiumGit', `Git (SSH) · ${label}`, rootUri);
		this.sc.inputBox.placeholder = 'Message (Ctrl+Enter to commit)';
		this.sc.acceptInputCommand = { command: 'rustiumSsh.git.commit', title: 'Commit', arguments: [this] };
		this.sc.quickDiffProvider = { provideOriginalResource: uri => this.originalFor(uri) };
		this.merge = this.sc.createResourceGroup('merge', 'Merge Changes');
		this.index = this.sc.createResourceGroup('index', 'Staged Changes');
		this.workingTree = this.sc.createResourceGroup('workingTree', 'Changes');
		this.merge.hideWhenEmpty = true;
		this.index.hideWhenEmpty = true;
		for (const g of [this.merge, this.index, this.workingTree]) { g.repo = this; }
		this.busy = Promise.resolve();
		this._timer = undefined;
	}

	key() { return `${this.authority}:${this.root}`; }

	/** Runs `git <args>` in the repo on the remote host. Resolves with stdout (Buffer). */
	git(args, opts = {}) {
		const env = 'GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C';
		const script = `cd ${ssh.q(this.root)} && ${env} git ${args.map(ssh.q).join(' ')}`;
		return d.conns.run(this.authority, script, opts.input, { spawn: !!opts.long });
	}

	remotePath(rel) { return path.posix.join(this.root, rel); }

	uriFor(rel) { return d.localUriFor(this.authority, this.remotePath(rel)); }

	/** Remote-relative path of a local/sshfs uri inside this repo, or undefined. */
	relOf(uri) {
		const r = d.toRemote(uri);
		if (!r || r.authority !== this.authority) { return undefined; }
		const rel = path.posix.relative(this.root, r.path);
		return rel && !rel.startsWith('..') ? rel : undefined;
	}

	/** rustium-git: uri of a file at a ref ('' = index, 'HEAD', ...). */
	gitUri(rel, ref) {
		return vscode.Uri.from({ scheme: SCHEME, authority: this.authority, path: this.remotePath(rel), query: JSON.stringify({ root: this.root, rel, ref }) });
	}

	originalFor(uri) {
		const rel = this.relOf(uri);
		if (!rel) { return undefined; }
		const e = this.status.entries.find(x => x.path === rel);
		if (e && (e.untracked || e.x === 'A')) { return undefined; }
		return this.gitUri(rel, ''); // gutter compares with the index, like VS Code
	}

	/** Serializes write operations, then refreshes. */
	run(fn) {
		this.busy = this.busy.catch(() => undefined).then(fn).finally(() => this.refresh());
		return this.busy;
	}

	scheduleRefresh(ms = 400) {
		clearTimeout(this._timer);
		this._timer = setTimeout(() => this.refresh(), ms);
	}

	async refresh() {
		if (this._refreshing) { this._again = true; return this._refreshing; }
		this._refreshing = (async () => {
			try {
				const buf = await this.git(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']);
				this.status = parseStatus(buf);
				this.render();
			} catch (err) {
				d.log.appendLine(`[${this.authority}] git status in ${this.root} failed: ${firstLine(err.message)}`);
			}
		})();
		await this._refreshing;
		this._refreshing = undefined;
		if (this._again) { this._again = false; return this.refresh(); }
	}

	render() {
		const g = groupEntries(this.status.entries);
		const mk = (e, group) => {
			const st = STATUS[e.status] || STATUS.M;
			const name = path.posix.basename(e.path);
			return {
				resourceUri: this.uriFor(e.path),
				rel: e.path, status: e.status, group, repo: this,
				contextValue: e.status,
				command: { command: 'rustiumSsh.git.openChange', title: 'Open Changes', arguments: [{ rel: e.path, status: e.status, group, repo: this }] },
				decorations: {
					strikeThrough: !!st.strike,
					tooltip: `${st.label}${e.orig ? ` (from ${e.orig})` : ''}`,
				},
				name,
			};
		};
		this.merge.resourceStates = g.merge.map(e => mk(e, 'merge'));
		this.index.resourceStates = g.index.map(e => mk(e, 'index'));
		this.workingTree.resourceStates = g.workingTree.map(e => mk(e, 'workingTree'));
		this.sc.count = g.merge.length + g.index.length + g.workingTree.length;
		const b = this.status.branch;
		const head = b.head === '(detached)' ? (b.oid || '').slice(0, 8) : b.head;
		const dirty = this.sc.count ? '*' : '';
		const cmds = [{ command: 'rustiumSsh.git.checkout', title: `$(git-branch) ${head}${dirty}`, tooltip: `${this.label} · ${head} (Git over SSH)`, arguments: [this] }];
		if (b.upstream) {
			cmds.push({ command: 'rustiumSsh.git.sync', title: `$(sync) ${b.behind}↓ ${b.ahead}↑`, tooltip: `Synchronize with ${b.upstream}`, arguments: [this] });
		} else if (head && b.head !== '(detached)') {
			cmds.push({ command: 'rustiumSsh.git.publish', title: '$(cloud-upload)', tooltip: 'Publish Branch', arguments: [this] });
		}
		this.sc.statusBarCommands = cmds;
		this.sc.inputBox.placeholder = `Message (Ctrl+Enter to commit on "${head}")`;
		decorationsRef && decorationsRef.refresh();
	}

	dispose() { clearTimeout(this._timer); this.sc.dispose(); }
}

function firstLine(s) { return String(s || '').split('\n').filter(Boolean).pop() || ''; }

// ---------------------------------------------------------------- model

const repos = new Map(); // key -> Repo
let decorationsRef;

let discovering = Promise.resolve();
/** Finds the repos of the remote workspace folders; adds/removes SCM providers to match. */
function discover() {
	discovering = discovering.catch(() => undefined).then(doDiscover);
	return discovering;
}

async function doDiscover() {
	if (vscode.workspace.getConfiguration('rustiumSsh').get('git.enabled') === false) { return; }
	const wanted = new Map();
	for (const wf of d.remoteWorkspaceFolders()) {
		const r = d.toRemote(wf.uri);
		let top;
		try {
			const out = await d.conns.run(r.authority, `cd ${ssh.q(r.path)} && git rev-parse --show-toplevel 2>/dev/null || true`);
			top = out.toString('utf8').trim();
		} catch { continue; }
		if (!top) { continue; }
		const key = `${r.authority}:${top}`;
		if (!wanted.has(key)) { wanted.set(key, { authority: r.authority, root: top, wf }); }
	}
	for (const [key, repo] of repos) {
		if (!wanted.has(key)) { repo.dispose(); repos.delete(key); }
	}
	for (const [key, w] of wanted) {
		if (repos.has(key)) { continue; }
		const label = w.wf.name.split(' · ')[0] || path.posix.basename(w.root);
		const repo = new Repo(w.authority, w.root, label, w.wf.uri);
		repos.set(key, repo);
		d.log.appendLine(`[${w.authority}] Git (SSH) repository ${w.root}`);
		repo.refresh();
	}
	vscode.commands.executeCommand('setContext', 'rustiumSsh.gitRepos', repos.size);
}

function repoFor(uri) {
	for (const r of repos.values()) { if (r.relOf(uri) !== undefined) { return r; } }
	return undefined;
}

/** Repo from a command argument: Repo, resource group, resource state, uri, or a pick. */
async function pickRepo(arg) {
	if (arg instanceof Repo) { return arg; }
	if (arg && arg.repo instanceof Repo) { return arg.repo; }
	if (arg && arg.resourceUri) { return repoFor(arg.resourceUri); }
	if (arg instanceof vscode.Uri) { return repoFor(arg); }
	const ed = vscode.window.activeTextEditor;
	const fromEditor = ed && repoFor(ed.document.uri);
	if (fromEditor) { return fromEditor; }
	const all = [...repos.values()];
	if (all.length <= 1) { return all[0]; }
	const p = await vscode.window.showQuickPick(all.map(r => ({ label: r.label, description: `${r.authority}:${r.root}`, r })), { placeHolder: 'Choose a repository' });
	return p && p.r;
}

/** Resource states from (clicked, selected...) arguments. */
function statesOf(args) {
	const flat = args.flat().filter(x => x && x.rel !== undefined && x.repo);
	return flat;
}

async function report(repo, what, fn) {
	try {
		return await fn();
	} catch (err) {
		const msg = firstLine(err.stderr || err.message);
		d.log.appendLine(`[${repo.authority}] git ${what} failed: ${err.stderr || err.message}`);
		const c = await vscode.window.showErrorMessage(`Git (SSH) ${what}: ${msg}`, 'Open Terminal', 'Show Log');
		if (c === 'Open Terminal') { d.openTerminal(repo.authority, repo.root); }
		if (c === 'Show Log') { d.log.show(); }
		return undefined;
	}
}

// ---------------------------------------------------------------- commands

async function cmdOpenChange(s) {
	const { repo, rel, status, group } = s;
	const name = path.posix.basename(rel);
	const local = repo.uriFor(rel);
	if (status === 'U' || (group === 'index' && status === 'A')) {
		return vscode.window.showTextDocument(group === 'index' ? repo.gitUri(rel, '') : local);
	}
	if (status === 'D') {
		return vscode.window.showTextDocument(repo.gitUri(rel, group === 'index' ? 'HEAD' : ''));
	}
	if (group === 'index') {
		return vscode.commands.executeCommand('vscode.diff', repo.gitUri(rel, 'HEAD'), repo.gitUri(rel, ''), `${name} (Index)`);
	}
	if (group === 'merge') {
		return vscode.window.showTextDocument(local);
	}
	return vscode.commands.executeCommand('vscode.diff', repo.gitUri(rel, ''), local, `${name} (Working Tree)`);
}

async function cmdOpenFile(...args) {
	for (const s of statesOf(args)) {
		await vscode.window.showTextDocument(s.status === 'D' ? s.repo.gitUri(s.rel, 'HEAD') : s.repo.uriFor(s.rel), { preview: false });
	}
}

function byRepo(states) {
	const m = new Map();
	for (const s of states) { if (!m.has(s.repo)) { m.set(s.repo, []); } m.get(s.repo).push(s); }
	return m;
}

async function stage(...args) {
	for (const [repo, ss] of byRepo(statesOf(args))) {
		await repo.run(() => report(repo, 'stage', () => repo.git(['add', '-A', '--', ...ss.map(s => s.rel)])));
	}
}

async function unstage(...args) {
	for (const [repo, ss] of byRepo(statesOf(args))) {
		await repo.run(() => report(repo, 'unstage', () => repo.git(['reset', '-q', 'HEAD', '--', ...ss.map(s => s.rel)])
			.catch(() => repo.git(['rm', '--cached', '-q', '-r', '--', ...ss.map(s => s.rel)])))); // no HEAD yet
	}
}

async function discard(...args) {
	const states = statesOf(args).filter(s => s.group === 'workingTree');
	if (!states.length) { return; }
	const untracked = states.filter(s => s.status === 'U');
	const tracked = states.filter(s => s.status !== 'U');
	const what = states.length === 1 ? `changes in "${path.posix.basename(states[0].rel)}"` : `changes in ${states.length} files`;
	const action = untracked.length && !tracked.length ? 'Delete' : 'Discard';
	const c = await vscode.window.showWarningMessage(
		`${action === 'Delete' ? 'Delete' : 'Discard'} ${what}?${untracked.length ? ' Untracked files will be DELETED on the server.' : ''} This cannot be undone.`,
		{ modal: true }, action === 'Delete' ? 'Delete' : 'Discard Changes');
	if (!c) { return; }
	for (const [repo, ss] of byRepo(states)) {
		await repo.run(() => report(repo, 'discard', async () => {
			const t = ss.filter(s => s.status !== 'U').map(s => s.rel);
			const u = ss.filter(s => s.status === 'U').map(s => s.rel);
			if (t.length) { await repo.git(['checkout', '-q', '--', ...t]); }
			if (u.length) { await repo.git(['clean', '-f', '-q', '--', ...u]); }
		}));
	}
}

const groupArg = async (arg, name) => {
	if (arg && arg.repo && arg.id) { return { repo: arg.repo, states: arg.resourceStates }; }
	const repo = await pickRepo(arg);
	return repo && { repo, states: repo[name].resourceStates };
};

async function stageAll(arg) {
	const g = await groupArg(arg, 'workingTree');
	if (!g) { return; }
	await g.repo.run(() => report(g.repo, 'stage', () => g.repo.git(['add', '-A'])));
}

async function unstageAll(arg) {
	const g = await groupArg(arg, 'index');
	if (g && g.states.length) { await unstage(g.states); }
}

async function discardAll(arg) {
	const g = await groupArg(arg, 'workingTree');
	if (g && g.states.length) { await discard(g.states); }
}

async function commit(arg, opts = {}) {
	const repo = await pickRepo(arg);
	if (!repo) { return; }
	await repo.refresh();
	let msg = repo.sc.inputBox.value.trim();
	const staged = repo.index.resourceStates.length;
	const changed = repo.workingTree.resourceStates.length;
	let all = !!opts.all || (!staged && !!vscode.workspace.getConfiguration('rustiumSsh').get('git.smartCommit'));
	if (all && !changed && !staged && !opts.amend) { vscode.window.showInformationMessage('Git (SSH): there are no changes to commit.'); return; }
	if (!opts.amend && !staged && !all) {
		if (!changed) { vscode.window.showInformationMessage('Git (SSH): there are no changes to commit.'); return; }
		const c = await vscode.window.showWarningMessage('There are no staged changes to commit. Stage all your changes and commit them directly?', { modal: true }, 'Yes', 'Always');
		if (!c) { return; }
		if (c === 'Always') { await vscode.workspace.getConfiguration('rustiumSsh').update('git.smartCommit', true, vscode.ConfigurationTarget.Global); }
		all = true;
	}
	if (!msg && !opts.amend) {
		msg = (await vscode.window.showInputBox({ prompt: 'Commit message', placeHolder: 'Message' }) || '').trim();
		if (!msg) { return; }
	}
	const args = ['commit', '--quiet'];
	if (all) { args.push('--all'); }
	if (opts.amend) { args.push('--amend'); if (!msg) { args.push('--no-edit'); } }
	if (msg) { args.push('-F', '-'); }
	await repo.run(async () => {
		if (all) { await report(repo, 'stage', () => repo.git(['add', '-A'])); }
		const ok = await report(repo, 'commit', () => repo.git(args, { input: msg ? Buffer.from(msg + '\n') : undefined }));
		if (ok !== undefined) { repo.sc.inputBox.value = ''; }
	});
}

function remoteOp(name, argsFn) {
	return async arg => {
		const repo = await pickRepo(arg);
		if (!repo) { return; }
		const args = await argsFn(repo);
		if (!args) { return; }
		await repo.run(() => vscode.window.withProgress(
			{ location: vscode.ProgressLocation.SourceControl, title: `git ${name}` },
			() => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Git (SSH): ${name}...` },
				() => report(repo, name, () => repo.git(args, { long: true })))));
	};
}

const pull = remoteOp('pull', () => ['pull', '--no-rebase', '--quiet']);
const push = remoteOp('push', repo => repo.status.branch.upstream ? ['push', '--quiet'] : ['push', '--quiet', '-u', 'origin', repo.status.branch.head]);
const fetch = remoteOp('fetch', () => ['fetch', '--quiet', '--prune']);
const publish = remoteOp('publish', async repo => {
	const remotes = (await repo.git(['remote'])).toString('utf8').split('\n').filter(Boolean);
	if (!remotes.length) { vscode.window.showWarningMessage('Git (SSH): this repository has no remote.'); return undefined; }
	const remote = remotes.length === 1 ? remotes[0] : await vscode.window.showQuickPick(remotes, { placeHolder: `Publish ${repo.status.branch.head} to...` });
	return remote && ['push', '--quiet', '-u', remote, repo.status.branch.head];
});

async function sync(arg) {
	const repo = await pickRepo(arg);
	if (!repo) { return; }
	await pull(repo);
	await push(repo);
}

async function checkout(arg) {
	const repo = await pickRepo(arg);
	if (!repo) { return; }
	const out = await report(repo, 'list branches', () => repo.git(['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(refname:short)%00%(objectname:short)%00%(subject)', 'refs/heads', 'refs/remotes', 'refs/tags']));
	if (out === undefined) { return; }
	const items = [{ label: '$(plus) Create new branch...', create: true }];
	const kinds = { heads: 'Branches', remotes: 'Remote Branches', tags: 'Tags' };
	let last;
	for (const line of out.toString('utf8').split('\n').filter(Boolean)) {
		const [full, short, oid, subject] = line.split('\0');
		const kind = full.split('/')[1];
		if (full.endsWith('/HEAD')) { continue; }
		if (kind !== last) { items.push({ label: kinds[kind] || kind, kind: vscode.QuickPickItemKind.Separator }); last = kind; }
		items.push({ label: `$(${kind === 'tags' ? 'tag' : kind === 'remotes' ? 'cloud' : 'git-branch'}) ${short}`, description: `${oid} · ${subject}`, ref: short, kind });
	}
	const p = await vscode.window.showQuickPick(items, { placeHolder: `Select a ref to checkout (current: ${repo.status.branch.head})`, matchOnDescription: true });
	if (!p) { return; }
	if (p.create) { return createBranch(repo); }
	let args = ['checkout', '-q', p.ref];
	if (p.kind === 'remotes') { args = ['checkout', '-q', '--track', p.ref]; }
	await repo.run(() => report(repo, 'checkout', () => repo.git(args).catch(err => {
		// local branch with that name already exists: just switch to it
		if (p.kind === 'remotes' && /already exists/.test(err.stderr || '')) { return repo.git(['checkout', '-q', p.ref.split('/').slice(1).join('/')]); }
		throw err;
	})));
}

async function createBranch(arg) {
	const repo = await pickRepo(arg);
	if (!repo) { return; }
	const name = await vscode.window.showInputBox({ prompt: 'Please provide a new branch name', placeHolder: 'Branch name', validateInput: v => !v || /\s|\.\.|[~^:?*[\\]/.test(v) ? 'Invalid branch name' : undefined });
	if (!name) { return; }
	await repo.run(() => report(repo, 'create branch', () => repo.git(['checkout', '-q', '-b', name])));
}

async function refreshAll(arg) {
	if (arg) { const r = await pickRepo(arg); if (r) { return r.refresh(); } }
	await discover();
	await Promise.all([...repos.values()].map(r => r.refresh()));
}

// ---------------------------------------------------------------- providers

/** File contents at a ref: `git show <ref>:<path>` (ref '' = index). */
const contentProvider = {
	async provideTextDocumentContent(uri) {
		const { root, rel, ref } = JSON.parse(uri.query);
		const script = `cd ${ssh.q(root)} && git show ${ssh.q(`${ref}:${rel}`)} 2>/dev/null || true`;
		const out = await d.conns.run(uri.authority, script);
		return out.toString('utf8');
	},
};

/** Explorer + SCM letters and colors (M, A, D, U...), like the built-in Git. */
class GitDecorations {
	constructor() {
		this._emitter = new vscode.EventEmitter();
		this.onDidChangeFileDecorations = this._emitter.event;
	}
	refresh() { this._emitter.fire(undefined); }
	provideFileDecoration(uri) {
		if (uri.scheme === SCHEME) { return undefined; }
		const repo = repoFor(uri);
		if (!repo) { return undefined; }
		const rel = repo.relOf(uri);
		const g = groupEntries(repo.status.entries);
		const hit = g.merge.find(e => e.path === rel) || g.workingTree.find(e => e.path === rel) || g.index.find(e => e.path === rel);
		if (hit) {
			const st = STATUS[hit.status] || STATUS.M;
			return new vscode.FileDecoration(st.letter, st.label, new vscode.ThemeColor(st.color));
		}
		// folders that contain changes get a dot, like the built-in Git
		const prefix = rel + '/';
		if (repo.status.entries.some(e => e.path.startsWith(prefix))) {
			return { badge: undefined, tooltip: 'Contains changes', color: new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'), propagate: false };
		}
		return undefined;
	}
}

// ---------------------------------------------------------------- built-in Git off for mounts

/** Adds mount points to git.ignoredRepositories so the built-in Git never scans them. */
async function hideFromBuiltinGit(localPaths) {
	if (vscode.workspace.getConfiguration('rustiumSsh').get('git.hideMountsFromBuiltinGit') === false) { return false; }
	const cfg = vscode.workspace.getConfiguration('git');
	const cur = cfg.get('ignoredRepositories') || [];
	const add = localPaths.filter(p => p && !cur.includes(p));
	if (!add.length) { return false; }
	await cfg.update('ignoredRepositories', [...cur, ...add], vscode.ConfigurationTarget.Global);
	d.log.appendLine(`git.ignoredRepositories += ${add.join(', ')}`);
	return true;
}

// ---------------------------------------------------------------- activate

function activate(context, deps) {
	d = deps;
	decorationsRef = new GitDecorations();
	const reg = (id, fn) => vscode.commands.registerCommand(id, fn);
	const rediscover = () => discover();

	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, contentProvider),
		vscode.window.registerFileDecorationProvider(decorationsRef),
		reg('rustiumSsh.git.openChange', cmdOpenChange),
		reg('rustiumSsh.git.openFile', cmdOpenFile),
		reg('rustiumSsh.git.stage', stage),
		reg('rustiumSsh.git.unstage', unstage),
		reg('rustiumSsh.git.discard', discard),
		reg('rustiumSsh.git.stageAll', stageAll),
		reg('rustiumSsh.git.unstageAll', unstageAll),
		reg('rustiumSsh.git.discardAll', discardAll),
		reg('rustiumSsh.git.commit', arg => commit(arg)),
		reg('rustiumSsh.git.commitAll', arg => commit(arg, { all: true })),
		reg('rustiumSsh.git.commitAmend', arg => commit(arg, { amend: true })),
		reg('rustiumSsh.git.pull', pull),
		reg('rustiumSsh.git.push', push),
		reg('rustiumSsh.git.fetch', fetch),
		reg('rustiumSsh.git.sync', sync),
		reg('rustiumSsh.git.publish', publish),
		reg('rustiumSsh.git.checkout', checkout),
		reg('rustiumSsh.git.createBranch', createBranch),
		reg('rustiumSsh.git.refresh', refreshAll),
		reg('rustiumSsh.git.openTerminal', async arg => { const r = await pickRepo(arg); if (r) { d.openTerminal(r.authority, r.root); } }),
		vscode.workspace.onDidChangeWorkspaceFolders(rediscover),
		vscode.workspace.onDidSaveTextDocument(doc => { const r = repoFor(doc.uri); if (r) { r.scheduleRefresh(); } }),
		vscode.workspace.onDidCreateFiles(e => e.files.forEach(u => { const r = repoFor(u); if (r) { r.scheduleRefresh(); } })),
		vscode.workspace.onDidDeleteFiles(e => e.files.forEach(u => { const r = repoFor(u); if (r) { r.scheduleRefresh(); } })),
		vscode.workspace.onDidRenameFiles(e => e.files.forEach(f => { const r = repoFor(f.newUri); if (r) { r.scheduleRefresh(); } })),
		vscode.window.onDidChangeWindowState(w => { if (w.focused) { for (const r of repos.values()) { r.scheduleRefresh(100); } } }),
		vscode.window.onDidCloseTerminal(() => { for (const r of repos.values()) { r.scheduleRefresh(500); } }), // git run by hand
		{ dispose: () => { for (const r of repos.values()) { r.dispose(); } repos.clear(); } },
	);
	// Changes made on the server by other tools: poll while the window has focus.
	const poll = setInterval(() => {
		if (!vscode.window.state.focused) { return; }
		for (const r of repos.values()) { r.refresh(); }
	}, 30000);
	context.subscriptions.push({ dispose: () => clearInterval(poll) });
}

module.exports = { activate, hideFromBuiltinGit, discover, _test: { parseStatus, groupEntries } };
