'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ssh = require('./ssh');
const mnt = require('./mount');
const syncer = require('./sync');
const gitSsh = require('./git');
const guide = require('./guide');
const { Tunnels } = require('./tunnelView');
const { StatusPanel } = require('./status');

const SCHEME = 'sshfs';
const MAX_PARALLEL = 4; // spawned sessions; + CHANNELS stays below sshd's default MaxSessions (10)
const CHANNELS = 3; // persistent shells per host
const CHANNEL_INPUT_MAX = 256 * 1024; // bigger uploads go through a dedicated ssh process

let log;

function opts() {
	const c = vscode.workspace.getConfiguration('rustiumSsh');
	return {
		sshPath: c.get('sshPath') || 'ssh',
		configFile: c.get('configFile') || '~/.ssh/config',
		controlPersist: c.get('controlPersist') || '30m',
		connectTimeout: c.get('connectTimeout') || 15,
		extraArgs: c.get('extraArgs') || [],
		cacheTtl: Math.max(0, Number(c.get('cacheTtl') ?? 10)) * 1000,
		persistentShell: c.get('persistentShell') !== false,
		mountMode: c.get('mountMode') || 'auto',
		sshfsPath: c.get('sshfsPath') || '',
		sshfsOptions: c.get('sshfsOptions') || [],
		mountRoot: c.get('mountRoot') || '',
		mutagenPath: c.get('mutagenPath') || '',
		syncRoot: c.get('syncRoot') || '',
		syncMode: c.get('syncMode') || 'two-way-safe',
		syncIgnore: c.get('syncIgnore') || [],
		syncNodeModules: c.get('syncNodeModules') === true,
		syncDependencyDirs: c.get('syncDependencyDirs'),
	};
}

/**
 * How remote folders are opened: 'sync' (local copy kept in sync by Mutagen), 'mount' (sshfs)
 * or 'virtual' (sshfs:// file system). auto = sync > mount > virtual, by what is installed.
 */
function folderMode(o = opts()) {
	if (o.mountMode === 'virtual' || o.mountMode === 'mount' || o.mountMode === 'sync') { return o.mountMode; }
	if (syncer.findMutagen(o)) { return 'sync'; }
	return mnt.findSshfs(o) ? 'mount' : 'virtual';
}

/** Local folders a saved remote folder can live in: its sshfs mount point and its sync copy. */
function localPoints(o, authority, p) {
	return [
		{ kind: 'mount', mp: mnt.mountPoint(o, authority, p) },
		{ kind: 'sync', mp: syncer.syncPoint(o, authority, p) },
	];
}

function remoteUri(authority, p) {
	return vscode.Uri.from({ scheme: SCHEME, authority, path: p || '/' });
}

// ---------------------------------------------------------------- connections

class Limiter {
	constructor(n) { this.n = n; this.active = 0; this.queue = []; }
	async run(fn) {
		if (this.active >= this.n) {
			await new Promise(r => this.queue.push(r));
		}
		this.active++;
		try {
			return await fn();
		} finally {
			this.active--;
			const next = this.queue.shift();
			if (next) { next(); }
		}
	}
}

class Connections {
	constructor() {
		this.ready = new Map(); // authority -> Promise<home>
		this.limiters = new Map();
		this.authPrompts = new Set();
		this.channels = new Map(); // authority -> Channel[]
		this.noChannel = new Set();
		this.channelFailures = new Map();
	}

	limiter(authority) {
		let l = this.limiters.get(authority);
		if (!l) { l = new Limiter(MAX_PARALLEL); this.limiters.set(authority, l); }
		return l;
	}

	/** Opens (or reuses) the control master; resolves with the remote $HOME. */
	connect(authority) {
		let p = this.ready.get(authority);
		if (!p) {
			log.appendLine(`[${authority}] connecting...`);
			p = ssh.run(opts(), authority, ssh.scripts.home()).then(
				buf => {
					const home = buf.toString('utf8').trim() || '/';
					log.appendLine(`[${authority}] connected, home=${home}`);
					return home;
				},
				err => {
					this.ready.delete(authority);
					log.appendLine(`[${authority}] connect failed (${err.kind}): ${err.message}`);
					throw err;
				});
			this.ready.set(authority, p);
		}
		return p;
	}

	/**
	 * @param {{spawn?: boolean, idempotent?: boolean}} [how] spawn = force a dedicated ssh
	 *   process (long-running commands); idempotent = safe to re-run if a channel dies mid-request.
	 */
	async run(authority, script, input, how = {}) {
		await this.connect(authority);
		const o = opts();
		const useChannel = o.persistentShell && !how.spawn && !this.noChannel.has(authority)
			&& !(input && input.length > CHANNEL_INPUT_MAX);
		if (useChannel) {
			try {
				return await this._channel(authority, o).run(script, input);
			} catch (err) {
				if (!err.channelDied || (err.sent && !how.idempotent)) { throw err; }
				log.appendLine(`[${authority}] shell channel lost (${firstLine(err.message)}), retrying via ssh`);
				this._noteChannelFailure(authority, err);
			}
		}
		return this.limiter(authority).run(() => ssh.run(o, authority, script, input));
	}

	_channel(authority, o) {
		let pool = (this.channels.get(authority) || []).filter(c => !c.dead);
		const idle = pool.find(c => c.load === 0);
		if (idle) { return idle; }
		if (pool.length < CHANNELS) {
			const ch = new ssh.Channel(o, authority);
			ch.ready.then(
				() => log.appendLine(`[${authority}] shell channel #${pool.length} ready`),
				() => { /* reported through the request that hit it */ });
			pool = [...pool, ch];
			this.channels.set(authority, pool);
			return ch;
		}
		this.channels.set(authority, pool);
		return pool.reduce((a, b) => (b.load < a.load ? b : a));
	}

	_noteChannelFailure(authority, err) {
		// Remote lacks base64/mktemp (exit 97/98), or channels keep failing: stop trying.
		const n = (this.channelFailures.get(authority) || 0) + 1;
		this.channelFailures.set(authority, n);
		if (err.exitCode === 97 || err.exitCode === 98 || n >= 5) {
			this.noChannel.add(authority);
			log.appendLine(`[${authority}] persistent shell disabled for this session`);
		}
	}

	forget(authority) {
		this.ready.delete(authority);
		for (const c of this.channels.get(authority) || []) { c.close(); }
		this.channels.delete(authority);
		this.noChannel.delete(authority);
		this.channelFailures.delete(authority);
	}

	dispose() {
		for (const a of [...this.channels.keys()]) { this.forget(a); }
	}

	/** Non-blocking "please log in" prompt, at most one per host at a time. */
	promptAuth(authority, err) {
		if (this.authPrompts.has(authority)) { return; }
		this.authPrompts.add(authority);
		vscode.window.showWarningMessage(
			`SSH: cannot log in to "${authority}" without a password/passphrase. ${firstLine(err.stderr)}`,
			'Log In', 'Show Log'
		).then(choice => {
			this.authPrompts.delete(authority);
			if (choice === 'Log In') { authenticate(authority); }
			if (choice === 'Show Log') { log.show(); }
		});
	}
}

function firstLine(s) {
	return String(s || '').split('\n').filter(Boolean).pop() || '';
}

const conns = new Connections();

// ---------------------------------------------------------------- file system

class SshFileSystem {
	constructor() {
		this._emitter = new vscode.EventEmitter();
		this.onDidChangeFile = this._emitter.event;
		this.statCache = new Map(); // uri string -> {v: FileStat, t}
		this.dirCache = new Map(); // uri string -> {v: [name, FileType][], t}
		this.inflight = new Map(); // 's:'|'d:' + uri string -> Promise
	}

	watch() {
		return new vscode.Disposable(() => { });
	}

	async _run(uri, script, input, how) {
		try {
			return await conns.run(uri.authority, script, input, how);
		} catch (err) {
			throw this._mapError(uri, err);
		}
	}

	_cached(map, key) {
		const ttl = opts().cacheTtl;
		const hit = map.get(key);
		if (hit && Date.now() - hit.t < ttl) { return hit.v; }
		if (hit) { map.delete(key); }
		return undefined;
	}

	/** Runs `fn` once for concurrent callers asking the same thing. */
	_once(key, fn) {
		let p = this.inflight.get(key);
		if (!p) {
			p = fn().finally(() => this.inflight.delete(key));
			this.inflight.set(key, p);
		}
		return p;
	}

	_toStat(type, link, writable, size, mtime) {
		let t = type === 'd' ? vscode.FileType.Directory : type === 'f' ? vscode.FileType.File : vscode.FileType.Unknown;
		if (link) { t |= vscode.FileType.SymbolicLink; }
		const ms = (Number(mtime) || 0) * 1000;
		const v = { type: t, size: Number(size) || 0, mtime: ms, ctime: ms };
		if (!writable) { v.permissions = vscode.FilePermission.Readonly; }
		return v;
	}

	_mapError(uri, err) {
		if (!(err instanceof ssh.SshError)) { return err; }
		switch (err.kind) {
			case 'ENOENT': return vscode.FileSystemError.FileNotFound(uri);
			case 'EEXIST': return vscode.FileSystemError.FileExists(uri);
			case 'ENOTDIR': return vscode.FileSystemError.FileNotADirectory(uri);
			case 'EISDIR': return vscode.FileSystemError.FileIsADirectory(uri);
			case 'EACCES': return vscode.FileSystemError.NoPermissions(uri);
			case 'AUTH':
				conns.promptAuth(uri.authority, err);
				return vscode.FileSystemError.Unavailable(`SSH login required for ${uri.authority}`);
			default:
				log.appendLine(`[${uri.authority}] ${err.kind}: ${err.message}`);
				return vscode.FileSystemError.Unavailable(`SSH ${uri.authority}: ${firstLine(err.message)}`);
		}
	}

	/** Drops cached data for `uri`, everything below it, and its parent's listing. */
	_invalidate(uri) {
		const key = uri.toString();
		const prefix = key.endsWith('/') ? key : key + '/';
		for (const map of [this.statCache, this.dirCache]) {
			map.delete(key);
			for (const k of [...map.keys()]) {
				if (k.startsWith(prefix)) { map.delete(k); }
			}
		}
		const parent = uri.with({ path: path.posix.dirname(uri.path) }).toString();
		this.dirCache.delete(parent);
		this.statCache.delete(parent);
	}

	async stat(uri) {
		const key = uri.toString();
		const hit = this._cached(this.statCache, key);
		if (hit) { return hit; }
		return this._once('s:' + key, async () => {
			const out = (await this._run(uri, ssh.scripts.stat(uri.path || '/'), undefined, { idempotent: true })).toString('utf8').trim();
			const [t, l, w, size, mtime] = out.split(/\s+/);
			const v = this._toStat(t, l === '1', w !== '0', size, mtime);
			this.statCache.set(key, { v, t: Date.now() });
			return v;
		});
	}

	async readDirectory(uri) {
		const key = uri.toString();
		const hit = this._cached(this.dirCache, key);
		if (hit) { return hit; }
		return this._once('d:' + key, async () => {
			const buf = await this._run(uri, ssh.scripts.readdir(uri.path || '/'), undefined, { idempotent: true });
			const now = Date.now();
			const base = uri.path.endsWith('/') ? uri.path : uri.path + '/';
			const result = [];
			for (const e of ssh.parseReaddir(buf)) {
				const st = this._toStat(e.type, e.link, e.stat ? e.stat.writable : true, e.stat && e.stat.size, e.stat && e.stat.mtime);
				result.push([e.name, st.type]);
				if (e.stat) { // prefill: the explorer and editors stat children right after listing
					this.statCache.set(uri.with({ path: base + e.name }).toString(), { v: st, t: now });
				}
			}
			this.dirCache.set(key, { v: result, t: now });
			return result;
		});
	}

	async readFile(uri) {
		return new Uint8Array(await this._run(uri, ssh.scripts.readFile(uri.path), undefined, { idempotent: true }));
	}

	async writeFile(uri, content, options) {
		const existed = this.statCache.has(uri.toString());
		await this._run(uri, ssh.scripts.writeFile(uri.path, options.create, options.overwrite), content);
		this._invalidate(uri);
		this._emitter.fire([{ type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
	}

	async createDirectory(uri) {
		await this._run(uri, ssh.scripts.mkdir(uri.path));
		this._invalidate(uri);
		this._emitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
	}

	async delete(uri, options) {
		await this._run(uri, ssh.scripts.delete(uri.path, options.recursive));
		this._invalidate(uri);
		this._emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
	}

	async rename(oldUri, newUri, options) {
		this._sameHost(oldUri, newUri);
		await this._run(oldUri, ssh.scripts.rename(oldUri.path, newUri.path, options.overwrite));
		this._invalidate(oldUri);
		this._invalidate(newUri);
		this._emitter.fire([
			{ type: vscode.FileChangeType.Deleted, uri: oldUri },
			{ type: vscode.FileChangeType.Created, uri: newUri },
		]);
	}

	async copy(source, destination, options) {
		this._sameHost(source, destination);
		await this._run(source, ssh.scripts.copy(source.path, destination.path, options.overwrite));
		this._invalidate(destination);
		this._emitter.fire([{ type: vscode.FileChangeType.Created, uri: destination }]);
	}

	_sameHost(a, b) {
		if (a.authority !== b.authority) {
			// VS Code falls back to read+write when a provider refuses cross-host operations.
			throw vscode.FileSystemError.Unavailable('Cross-host operation');
		}
	}

	clearCache(authority) {
		for (const map of [this.statCache, this.dirCache]) {
			for (const k of [...map.keys()]) {
				if (!authority || vscode.Uri.parse(k).authority === authority) { map.delete(k); }
			}
		}
	}
}

let fsProvider;

// ---------------------------------------------------------------- environments
// Every remote folder is an "environment": a name and a color that follow it into the
// hosts view, the explorer, the status bar and every terminal opened in it.

const COLORS = ['cyan', 'green', 'yellow', 'magenta', 'blue', 'red'];
const colorId = c => `terminal.ansi${c[0].toUpperCase()}${c.slice(1)}`;

/** Saved folders per host, kept in globalState: { [authority]: [{ path, name, color }] }. */
class Folders {
	constructor(state) {
		this.state = state;
		this._emitter = new vscode.EventEmitter();
		this.onDidChange = this._emitter.event;
	}

	_all() {
		let all = this.state.get('folders');
		if (!all) { // 0.2.x kept only the last path per host
			all = {};
			let i = 0;
			for (const [a, p] of Object.entries(this.state.get('lastPaths', {}))) {
				all[a] = [{ path: p, name: path.posix.basename(p) || '/', color: COLORS[i++ % COLORS.length] }];
			}
		}
		return all;
	}

	async _save(all) {
		await this.state.update('folders', all);
		this._emitter.fire();
	}

	list(authority) { return this._all()[authority] || []; }

	get(authority, p) { return this.list(authority).find(f => f.path === p); }

	/** Saved folder that contains `p` (deepest one wins). */
	containing(authority, p) {
		let best;
		for (const f of this.list(authority)) {
			const inside = p === f.path || p.startsWith(f.path.endsWith('/') ? f.path : f.path + '/');
			if (inside && (!best || f.path.length > best.path.length)) { best = f; }
		}
		return best;
	}

	/** Least-used color, so folders open side by side rarely share one. */
	_nextColor(all) {
		const used = new Map(COLORS.map(c => [c, 0]));
		for (const list of Object.values(all)) {
			for (const f of list) { used.set(f.color, (used.get(f.color) || 0) + 1); }
		}
		return COLORS.reduce((a, b) => (used.get(b) < used.get(a) ? b : a));
	}

	async remember(authority, p, name) {
		const all = this._all();
		const list = all[authority] = all[authority] || [];
		let f = list.find(x => x.path === p);
		if (!f) {
			f = { path: p, name: name || path.posix.basename(p) || '/', color: this._nextColor(all) };
			list.push(f);
		} else if (name) {
			f.name = name;
		}
		await this._save(all);
		return f;
	}

	async update(authority, p, changes) {
		const all = this._all();
		const f = (all[authority] || []).find(x => x.path === p);
		if (!f) { return; }
		Object.assign(f, changes);
		await this._save(all);
	}

	/** Every saved folder as { authority, folder }. */
	entries() {
		return Object.entries(this._all()).flatMap(([authority, list]) => list.map(folder => ({ authority, folder })));
	}

	/** Saved folder whose local mount point contains the local path `fp` (deepest wins). */
	byLocalPath(fp) {
		const o = opts();
		let best;
		for (const e of this.entries()) {
			for (const { kind, mp } of localPoints(o, e.authority, e.folder.path)) {
				if (mnt.isInside(fp, mp) && (!best || mp.length > best.mp.length)) { best = { ...e, mp, kind }; }
			}
		}
		return best;
	}

	async remove(authority, p) {
		const all = this._all();
		all[authority] = (all[authority] || []).filter(x => x.path !== p);
		if (!all[authority].length) { delete all[authority]; }
		await this._save(all);
	}
}

let folders;

function hashColor(s) {
	let h = 0;
	for (const ch of s) { h = (h * 31 + ch.charCodeAt(0)) | 0; }
	return COLORS[Math.abs(h) % COLORS.length];
}

/**
 * Remote location of a uri: an sshfs:// uri, or a file:// uri inside a local sshfs mount.
 * Returns { authority, path } or undefined for anything local.
 */
function toRemote(uri) {
	if (!uri) { return undefined; }
	if (uri.scheme === SCHEME) { return { authority: uri.authority, path: uri.path }; }
	if (uri.scheme !== 'file') { return undefined; }
	const fp = uri.fsPath || uri.path;
	const o = opts();
	if (!mnt.isInside(fp, mnt.mountRoot(o)) && !mnt.isInside(fp, syncer.syncRoot(o))) { return undefined; }
	const hit = folders.byLocalPath(fp);
	if (!hit) { return undefined; }
	const rel = path.relative(hit.mp, fp).split(path.sep).join('/');
	return { authority: hit.authority, path: rel ? path.posix.join(hit.folder.path, rel) : hit.folder.path };
}

const isRemote = uri => !!toRemote(uri);

/** Uri to open a remote path with: inside a mounted workspace folder -> file://, else sshfs://. */
function localUriFor(authority, p) {
	for (const wf of vscode.workspace.workspaceFolders || []) {
		const r = wf.uri.scheme === 'file' ? toRemote(wf.uri) : undefined;
		if (!r || r.authority !== authority) { continue; }
		const rel = path.posix.relative(r.path, p);
		if (!rel.startsWith('..') && !path.posix.isAbsolute(rel)) {
			return rel ? vscode.Uri.file(path.join(wf.uri.fsPath, ...rel.split('/'))) : wf.uri;
		}
	}
	return remoteUri(authority, p);
}

/** Remote workspace folders of this window (virtual or mounted). */
const remoteWorkspaceFolders = () => (vscode.workspace.workspaceFolders || []).filter(f => isRemote(f.uri));

/** The environment a remote uri belongs to: saved folder > workspace folder > the path itself. */
function envFor(uri) {
	const r = toRemote(uri);
	if (!r) { return undefined; }
	const authority = r.authority;
	const saved = folders.containing(authority, r.path);
	if (saved) {
		return { authority, root: saved.path, label: saved.name, color: saved.color };
	}
	const wf = vscode.workspace.getWorkspaceFolder(uri);
	const root = wf && wf.uri.scheme === SCHEME ? wf.uri.path : r.path;
	return {
		authority, root,
		label: path.posix.basename(root) || '/',
		color: hashColor(`${authority}:${root}`),
	};
}

const envTitle = env => `${env.label} · ${env.authority}`;

// ---------------------------------------------------------------- terminals

const terminalEnvs = new Map(); // Terminal -> env

function terminalOptions(authority, dir) {
	const o = opts();
	const env = dir ? envFor(remoteUri(authority, dir)) : undefined;
	const args = ['-t', ...ssh.sshArgs(o, authority, true)];
	if (dir) {
		const exp = `export RUSTIUM_ENV=${ssh.q(env.label)} RUSTIUM_ENV_ROOT=${ssh.q(env.root)}`;
		args.push(`${exp}; cd ${ssh.q(dir)} 2>/dev/null; exec "$SHELL" -l`);
	}
	let name = env ? envTitle(env) : `SSH: ${authority}`;
	const same = vscode.window.terminals.filter(t => t.name === name || t.name.startsWith(name + ' #')).length;
	if (same) { name += ` #${same + 1}`; }
	return {
		options: {
			name,
			shellPath: o.sshPath,
			shellArgs: args,
			cwd: os.homedir(),
			iconPath: new vscode.ThemeIcon(env ? 'remote-explorer' : 'remote'),
			color: env ? new vscode.ThemeColor(colorId(env.color)) : undefined,
		},
		env,
	};
}

function openTerminal(authority, dir) {
	const { options, env } = terminalOptions(authority, dir);
	const t = vscode.window.createTerminal(options);
	if (env) { terminalEnvs.set(t, env); }
	t.show();
	return t;
}

/**
 * Where a terminal without explicit target should go: the active remote editor, the only
 * remote folder, or the one the user picks. Returns a uri, null (cancelled) or undefined (none).
 */
async function pickRemoteTarget(placeHolder) {
	const ed = vscode.window.activeTextEditor;
	if (ed && isRemote(ed.document.uri)) { return ed.document.uri; }
	const wfs = remoteWorkspaceFolders();
	if (wfs.length === 1) { return wfs[0].uri; }
	if (wfs.length > 1) {
		const picked = await vscode.window.showQuickPick(wfs.map(f => {
			const env = envFor(f.uri);
			return {
				label: env.label,
				description: `${env.authority}:${env.root} · ${env.color}`,
				iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(colorId(env.color))),
				uri: f.uri,
			};
		}), { placeHolder: placeHolder || 'Open SSH terminal in which environment?', matchOnDescription: true });
		return picked ? picked.uri : null;
	}
	return undefined;
}

/** Interactive login in a terminal; the session becomes the shared ControlMaster. */
async function authenticate(authority) {
	const o = opts();
	conns.forget(authority);
	const t = vscode.window.createTerminal({
		name: `SSH login: ${authority}`,
		shellPath: o.sshPath,
		shellArgs: ['-t', ...ssh.sshArgs(o, authority, true)],
		cwd: os.homedir(),
		iconPath: new vscode.ThemeIcon('key'),
	});
	t.show();

	const ok = await vscode.window.withProgress({
		location: vscode.ProgressLocation.Notification,
		title: `SSH: log in to ${authority} in the terminal (password / passphrase / 2FA)...`,
		cancellable: true,
	}, async (_p, token) => {
		const deadline = Date.now() + 5 * 60 * 1000;
		while (!token.isCancellationRequested && Date.now() < deadline) {
			const r = await ssh.control(o, authority, 'check');
			if (r.ok) { return true; }
			await new Promise(res => setTimeout(res, 1500));
		}
		return false;
	});

	if (ok) {
		fsProvider.clearCache(authority);
		vscode.window.showInformationMessage(`SSH: connected to ${authority}. You can keep or close the login terminal.`);
		vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
	}
	return ok;
}

// ---------------------------------------------------------------- hosts view

/** Saved folders of a host entry, under its name or any of its aliases. */
function hostFolders(h) {
	return [h.name, ...(h.aliases || [])].flatMap(a => folders.list(a).map(f => ({ kind: 'folder', host: a, ...f })));
}

/** Remote Explorer-style tree: SSH group -> hosts (from ~/.ssh/config) -> saved folders. */
class HostsProvider {
	constructor() {
		this._emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this._emitter.event;
		this.connected = new Set(); // hosts with a live ControlMaster
		this._checking = false;
	}
	refresh() { this._emitter.fire(); this.checkConnections(); }

	/** Asks each host's ControlMaster whether it is alive (local socket, no network). */
	async checkConnections() {
		if (this._checking) { return; }
		this._checking = true;
		try {
			const o = opts();
			const names = this._hosts().map(h => h.name);
			const alive = new Set();
			await Promise.all(names.map(async n => { if ((await ssh.control(o, n, 'check')).ok) { alive.add(n); } }));
			const changed = alive.size !== this.connected.size || [...alive].some(n => !this.connected.has(n));
			this.connected = alive;
			if (changed) { this._emitter.fire(); }
			indicatorRef && indicatorRef.render();
		} finally {
			this._checking = false;
		}
	}

	_hosts() {
		const hosts = ssh.listHosts(opts().configFile);
		// Hosts typed by hand (user@host:port) are not in ~/.ssh/config but may have saved folders.
		const known = new Set(hosts.flatMap(h => [h.name, ...h.aliases]));
		for (const a of Object.keys(folders._all())) {
			if (!known.has(a)) { hosts.push({ name: a, aliases: [] }); }
		}
		return hosts;
	}

	getTreeItem(h) {
		if (h.kind === 'group') {
			const item = new vscode.TreeItem('SSH', vscode.TreeItemCollapsibleState.Expanded);
			item.contextValue = 'sshGroup';
			item.tooltip = `Hosts from ${opts().configFile}`;
			return item;
		}
		if (h.kind === 'folder') {
			const item = new vscode.TreeItem(h.name, vscode.TreeItemCollapsibleState.None);
			item.description = h.path;
			item.tooltip = `${h.name} (${h.color})\n${h.host}:${h.path}`;
			item.contextValue = 'folder';
			item.iconPath = new vscode.ThemeIcon('folder', new vscode.ThemeColor(colorId(h.color)));
			return item;
		}
		const has = hostFolders(h).length > 0;
		const on = this.connected.has(h.name);
		const item = new vscode.TreeItem(h.name, has ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
		const target = (h.user ? h.user + '@' : '') + (h.hostName || '');
		item.description = on ? 'connected' : undefined;
		item.tooltip = [h.name, ...h.aliases].join(', ') + (target ? `\n${target}` : '') + (on ? '\nConnected' : '');
		item.contextValue = on ? 'host connected' : 'host';
		item.iconPath = new vscode.ThemeIcon(on ? 'vm-active' : 'vm', on ? new vscode.ThemeColor('charts.green') : undefined);
		return item;
	}

	getChildren(el) {
		if (!el) { return [{ kind: 'group' }]; }
		if (el.kind === 'group') { return this._hosts(); }
		if (el.kind === 'folder') { return []; }
		return hostFolders(el);
	}
}

/** Bottom-left remote indicator, like VS Code's "><" button. */
class RemoteIndicator {
	constructor() {
		this.item = vscode.window.createStatusBarItem('rustiumSsh.remote', vscode.StatusBarAlignment.Left, 10001);
		this.item.name = 'Remote Host (SSH)';
		this.item.command = 'rustiumSsh.showRemoteMenu';
	}
	hosts() {
		return [...new Set(remoteWorkspaceFolders().map(f => toRemote(f.uri).authority))];
	}
	render() {
		const hosts = this.hosts();
		if (!hosts.length) {
			this.item.text = '$(remote)';
			this.item.tooltip = 'Open a Remote Window (SSH)';
			this.item.backgroundColor = undefined;
			this.item.color = undefined;
		} else {
			this.item.text = hosts.length === 1 ? `$(remote) SSH: ${hosts[0]}` : `$(remote) SSH: ${hosts.length} hosts`;
			this.item.tooltip = `Editing on ${hosts.join(', ')} over SSH`;
			this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.remoteBackground');
			this.item.color = new vscode.ThemeColor('statusBarItem.remoteForeground');
		}
		this.item.show();
	}
	dispose() { this.item.dispose(); }
}

let hostsView;
let tunnels;
let indicatorRef;

async function cmdRemoteMenu() {
	const remote = indicatorRef ? indicatorRef.hosts() : [];
	const items = [
		{ label: 'SSH', kind: vscode.QuickPickItemKind.Separator },
		{ label: 'Connect to Host...', c: 'rustiumSsh.connect' },
		{ label: 'Connect Current Window to Host...', c: 'rustiumSsh.connectCurrentWindow' },
		{ label: 'Add New SSH Host...', c: 'rustiumSsh.addNewHost' },
		{ label: 'Open SSH Configuration File...', c: 'rustiumSsh.editConfig' },
	];
	if (remote.length) {
		items.push(
			{ label: remote.join(', '), kind: vscode.QuickPickItemKind.Separator },
			{ label: 'Open SSH Terminal', c: 'rustiumSsh.openTerminal' },
			{ label: 'Refresh Remote Files', c: 'rustiumSsh.refresh' },
			{ label: 'Close Remote Connection', c: 'rustiumSsh.closeRemote' },
		);
	}
	items.push(
		{ label: '', kind: vscode.QuickPickItemKind.Separator },
		{ label: 'Forward Port...', c: 'rustiumSsh.tunnel.add' },
		{ label: 'Show Status', c: 'rustiumSsh.status' },
		{ label: 'Setup Guide', c: 'rustiumSsh.setupGuide' },
		{ label: 'Show Log', c: 'rustiumSsh.showLog' },
		{ label: 'Settings', c: 'rustiumSsh.settings' },
	);
	const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select an option to open a Remote Window' });
	if (pick && pick.c) { vscode.commands.executeCommand(pick.c); }
}

/** Closes the remote folders of this window (the whole folder if the window is remote only). */
async function cmdCloseRemote() {
	const all = vscode.workspace.workspaceFolders || [];
	const remote = remoteWorkspaceFolders();
	if (!remote.length) { return; }
	if (remote.length === all.length) { return vscode.commands.executeCommand('workbench.action.closeFolder'); }
	for (const f of [...remote].sort((a, b) => b.index - a.index)) {
		vscode.workspace.updateWorkspaceFolders(f.index, 1);
	}
}

/** "Add New SSH Host...": `ssh user@host -p 2222 -i key` -> a Host block in the ssh config. */
async function cmdAddNewHost() {
	const cmd = await vscode.window.showInputBox({
		title: 'Enter SSH Connection Command',
		placeHolder: 'ssh hello@example.com -A',
		prompt: 'For example: ssh user@host -p 2222 -i ~/.ssh/id_ed25519 -J jump-host',
		validateInput: v => {
			if (!v || !v.trim()) { return undefined; }
			try { ssh.parseSshCommand(v); return undefined; } catch (e) { return e.message; }
		},
	});
	if (!cmd || !cmd.trim()) { return; }
	const { host, options } = ssh.parseSshCommand(cmd);
	const o = opts();
	const existing = new Set(ssh.listHosts(o.configFile).flatMap(h => [h.name, ...h.aliases]));
	let alias = host;
	for (let i = 2; existing.has(alias); i++) { alias = `${host}-${i}`; }
	alias = await vscode.window.showInputBox({
		title: 'Host name in the SSH config',
		value: alias,
		validateInput: v => !v || /\s|[*?!]/.test(v) ? 'One word, no wildcards' : existing.has(v) ? `"${v}" already exists` : undefined,
	});
	if (!alias) { return; }
	const files = [...new Set([o.configFile, '~/.ssh/config'])];
	const file = await vscode.window.showQuickPick(files.map(f => ({ label: ssh.expandHome(f), f })), { placeHolder: 'Select SSH configuration file to update' });
	if (!file) { return; }
	const written = ssh.appendHost(file.f, alias, options);
	log.appendLine(`added host ${alias} to ${written}`);
	hostsView && hostsView.refresh();
	const c = await vscode.window.showInformationMessage(`Host "${alias}" added to ${written}.`, 'Connect', 'Open Config');
	if (c === 'Connect') { connectFlow(alias); }
	if (c === 'Open Config') { vscode.window.showTextDocument(vscode.Uri.file(written)); }
}

// ---------------------------------------------------------------- commands

function hostFromArg(arg) {
	if (!arg) { return undefined; }
	if (typeof arg === 'string') { return arg; }
	if (arg instanceof vscode.Uri) { const r = toRemote(arg); return r && r.authority; }
	if (arg.kind === 'folder') { return arg.host; } // saved folder in the hosts view
	if (arg.name) { return arg.name; } // host in the hosts view
	return undefined;
}

async function pickHost(placeHolder) {
	const hosts = ssh.listHosts(opts().configFile);
	const items = hosts.map(h => ({
		label: h.name,
		description: (h.user ? h.user + '@' : '') + (h.hostName || ''),
		host: h.name,
	}));
	items.push({ label: '$(add) Enter user@host[:port]...', host: undefined });
	const picked = await vscode.window.showQuickPick(items, { placeHolder: placeHolder || 'Select an SSH host', matchOnDescription: true });
	if (!picked) { return undefined; }
	if (picked.host) { return picked.host; }
	const typed = await vscode.window.showInputBox({ prompt: 'SSH destination', placeHolder: 'user@example.com:22' });
	return typed ? typed.trim() : undefined;
}

/** Connects, and on auth failure offers interactive login. Returns $HOME or undefined. */
async function ensureConnected(authority) {
	try {
		return await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `SSH: connecting to ${authority}...` },
			() => conns.connect(authority));
	} catch (err) {
		if (err.kind === 'AUTH') {
			const ok = await authenticate(authority);
			if (ok) { return conns.connect(authority); }
			return undefined;
		}
		const choice = await vscode.window.showErrorMessage(`SSH: cannot connect to ${authority}: ${firstLine(err.message)}`, 'Show Log', 'Open Terminal');
		if (choice === 'Show Log') { log.show(); }
		if (choice === 'Open Terminal') { authenticate(authority); }
		return undefined;
	}
}

/** Absolute, normalized remote path from user input (~ = remote $HOME). */
function normalizeRemotePath(input, home) {
	let p = input.trim();
	if (p === '~' || p.startsWith('~/')) { p = path.posix.join(home, p.slice(1)); }
	p = path.posix.normalize(p);
	if (p.length > 1) { p = p.replace(/\/+$/, ''); }
	return p;
}

async function connectFlow(arg, action) {
	const authority = hostFromArg(arg) || await pickHost();
	if (!authority) { return; }
	const home = await ensureConnected(authority);
	if (home === undefined) { return; }
	hostsView && hostsView.checkConnections();

	let p;
	if (arg && arg.kind === 'folder') {
		p = arg.path;
	} else {
		const saved = folders.list(authority).map(f => f.path);
		const input = await vscode.window.showInputBox({
			title: `Open folder on ${authority}`,
			prompt: 'Absolute remote path (~ = home)' + (saved.length ? `. Saved: ${saved.join(', ')}` : ''),
			value: home,
			validateInput: v => v && (v.startsWith('/') || v.startsWith('~')) ? undefined : 'Enter an absolute path',
		});
		if (!input) { return; }
		p = normalizeRemotePath(input, home);
	}

	const uri = remoteUri(authority, p);
	try {
		const st = await fsProvider.stat(uri);
		if (!(st.type & vscode.FileType.Directory)) {
			vscode.window.showErrorMessage(`SSH: ${p} is not a directory.`);
			return;
		}
	} catch (err) {
		vscode.window.showErrorMessage(`SSH: ${p}: ${err.message}`);
		return;
	}

	// A new folder gets an environment name (shown on its terminals, explorer root, status bar).
	let f = folders.get(authority, p);
	if (!f) {
		const name = await vscode.window.showInputBox({
			title: `Environment name for ${authority}:${p}`,
			prompt: 'Shown on terminals, the explorer and the status bar (e.g. prod, staging, api)',
			value: path.posix.basename(p) || '/',
			validateInput: v => v && v.trim() ? undefined : 'Enter a name',
		});
		if (!name) { return; }
		f = await folders.remember(authority, p, name.trim());
	}

	if (!action) {
		const pick = await vscode.window.showQuickPick([
			{ label: '$(empty-window) Open in New Window', a: 'new' },
			{ label: '$(window) Open in Current Window', a: 'current' },
			{ label: '$(add) Add to Workspace (next to the other folders)', a: 'add' },
			{ label: '$(terminal) Open Terminal Only', a: 'terminal' },
		], { placeHolder: `${f.name} · ${authority}:${p}` });
		if (!pick) { return; }
		action = pick.a;
	}

	if (action === 'terminal') {
		openTerminal(authority, p);
		return;
	}
	const target = await folderUri(authority, p, f);
	if (!target) { return; }
	switch (action) {
		case 'new':
			return vscode.commands.executeCommand('vscode.openFolder', target, { forceNewWindow: true });
		case 'current':
			return vscode.commands.executeCommand('vscode.openFolder', target, { forceReuseWindow: true });
		case 'add': {
			const wfs = vscode.workspace.workspaceFolders || [];
			if (wfs.some(w => w.uri.toString() === target.toString())) {
				vscode.window.showInformationMessage(`SSH: ${f.name} is already in the workspace.`);
				return;
			}
			vscode.workspace.updateWorkspaceFolders(wfs.length, 0, { uri: target, name: `${f.name} · ${authority}` });
			return;
		}
	}
}

/**
 * The uri to open for a remote folder: a local sshfs mount (file://) when sshfs is available,
 * otherwise the sshfs:// virtual file system. Undefined if mounting failed (already reported).
 */
async function folderUri(authority, p, f) {
	const o = opts();
	const mode = folderMode(o);
	if (mode === 'virtual') { return remoteUri(authority, p); }
	if (mode === 'sync') { return syncUri(authority, p, f); }
	try {
		const mp = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `SSH: mounting ${f ? f.name + ' · ' : ''}${authority}:${p}...` },
			() => mnt.mount(o, authority, p, f && f.name));
		log.appendLine(`[${authority}] mounted ${p} at ${mp}`);
		await hideMountFromBuiltinGit(authority, p, mp);
		return vscode.Uri.file(mp);
	} catch (err) {
		log.appendLine(`[${authority}] mount ${p} failed (${err.kind}): ${err.message}`);
		if (err.kind === 'AUTH') {
			if (await authenticate(authority)) { return folderUri(authority, p, f); }
			return undefined;
		}
		if (err.kind === 'NOSSHFS') {
			const c = await vscode.window.showErrorMessage(`SSH: ${err.message}`, 'Use Virtual File System', 'Show Log');
			if (c === 'Use Virtual File System') { return remoteUri(authority, p); }
			if (c === 'Show Log') { log.show(); }
			return undefined;
		}
		const c = await vscode.window.showErrorMessage(`SSH: cannot mount ${authority}:${p}: ${firstLine(err.message)}`, 'Show Log');
		if (c === 'Show Log') { log.show(); }
		return undefined;
	}
}

// Settings that stop typing from waiting on the network in an sshfs-mounted folder: no
// format + save round trip every second, no node_modules scans for auto-import suggestions.
const MOUNT_TUNING = {
	'files.autoSave': 'onFocusChange',
	'editor.formatOnSave': false,
	'editor.formatOnPaste': false,
	'typescript.preferences.includePackageJsonAutoImports': 'off',
	'javascript.preferences.includePackageJsonAutoImports': 'off',
	'typescript.disableAutomaticTypeAcquisition': true,
	'search.followSymlinks': false,
};

/**
 * Writes MOUNT_TUNING into the mounted folder's workspace settings (keys the folder already sets
 * are left alone) and keeps .vscode/settings.json out of git on the host if it is not tracked.
 */
async function tuneMountedFolder(wf, hit) {
	if (!vscode.workspace.getConfiguration('rustiumSsh').get('tuneMountedFolders', true)) { return; }
	const cfg = vscode.workspace.getConfiguration(undefined, wf.uri);
	const single = (vscode.workspace.workspaceFolders || []).length === 1;
	let changed = 0;
	for (const [key, value] of Object.entries(MOUNT_TUNING)) {
		const i = cfg.inspect(key);
		if (!i || i.workspaceFolderValue !== undefined || (single && i.workspaceValue !== undefined)) { continue; }
		try {
			await cfg.update(key, value, single ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.WorkspaceFolder);
			changed++;
		} catch (e) { log.appendLine(`tune ${key}: ${e.message}`); }
	}
	if (!changed) { return; }
	log.appendLine(`[${hit.authority}] tuned ${changed} setting(s) for the mounted folder ${hit.folder.path}`);
	const p = hit.folder.path;
	await conns.run(hit.authority, `cd ${ssh.q(p)} 2>/dev/null || exit 0
top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
rel=$(git ls-files --full-name --error-unmatch .vscode/settings.json 2>/dev/null) && exit 0
ex="$(git rev-parse --git-path info/exclude)"; mkdir -p "$(dirname "$ex")"
pre=$(git rev-parse --show-prefix)
line="/\${pre}.vscode/settings.json"
grep -qxF "$line" "$ex" 2>/dev/null || printf '%s\n' "$line" >> "$ex"`).catch(e => log.appendLine(`git exclude: ${e.message}`));
}

/** Local copy of a remote folder, created or resumed with Mutagen. */
async function syncUri(authority, p, f, quiet) {
	const o = opts();
	const label = `${f ? f.name + ' · ' : ''}${authority}:${p}`;
	const work = progress => syncer.ensure(o, (a, script) => conns.run(a, script), authority, p,
		step => progress && progress.report({ message: step }));
	try {
		const lp = quiet ? await work()
			: await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `SSH: syncing ${label}` }, work);
		log.appendLine(`[${authority}] syncing ${p} <-> ${lp}`);
		syncStatusRef && syncStatusRef.poke();
		return vscode.Uri.file(lp);
	} catch (err) {
		log.appendLine(`[${authority}] sync ${p} failed (${err.kind}): ${err.message}`);
		if (err.kind === 'AUTH') {
			if (await authenticate(authority)) { return syncUri(authority, p, f, quiet); }
			return undefined;
		}
		const c = await vscode.window.showErrorMessage(`SSH: cannot sync ${label}: ${firstLine(err.message)}`, 'Use sshfs Mount', 'Show Log');
		if (c === 'Use sshfs Mount') {
			await vscode.workspace.getConfiguration('rustiumSsh').update('mountMode', 'mount', vscode.ConfigurationTarget.Global);
			return folderUri(authority, p, f);
		}
		if (c === 'Show Log') { log.show(); }
		return undefined;
	}
}

/**
 * Brings back a workspace folder that lives in an sshfs mount point. Returns 'remounted', the uri
 * the folder moved to (it is synced now, so the mount point is an empty local directory), or
 * undefined if there is nothing to do. Nothing may be written there before it is mounted.
 */
async function restoreMount(wf, hit) {
	const { authority, folder, mp } = hit;
	let mounted = await mnt.isMounted(mp);
	const was = mounted;
	if (!mounted) {
		log.appendLine(`[${authority}] ${mp} is not mounted, reopening`);
		if ((await ensureConnected(authority)) === undefined) { return undefined; }
		const uri = await folderUri(authority, folder.path, folder);
		if (!uri || uri.scheme !== 'file') { return undefined; }
		if (uri.fsPath !== mp) { return uri; }
		mounted = await mnt.isMounted(mp);
	}
	if (!mounted) { return undefined; }
	tuneMountedFolder(wf, hit);
	if (await hideMountFromBuiltinGit(authority, folder.path, mp)) {
		vscode.window.showInformationMessage(`SSH: ${folder.name} now uses Git (SSH). Reload the window so the built-in Git lets go of it.`, 'Reload Window')
			.then(c => { if (c) { vscode.commands.executeCommand('workbench.action.reloadWindow'); } });
	}
	return was ? undefined : 'remounted';
}

/** Points the window at the new location of moved folders (Map: old uri string -> new uri). */
async function moveFolders(moved) {
	if (!moved.size) { return; }
	// Files created in the unmounted directory never reached the host: do not hide them silently.
	const stray = [];
	for (const from of moved.keys()) {
		const dir = (vscode.workspace.workspaceFolders || []).find(w => w.uri.toString() === from);
		const names = dir ? await mnt.withTimeout(fs.promises.readdir(dir.uri.fsPath).catch(() => []), 3000, []) : [];
		if (names.some(n => n !== '.vscode' && n !== '.DS_Store' && !n.startsWith('._'))) { stray.push(dir.uri.fsPath); }
	}
	if (stray.length) {
		log.appendLine(`files that exist only on this machine: ${stray.join(', ')}`);
		const c = await vscode.window.showWarningMessage(`SSH: this folder is synced now and opens from another location. ${stray.join(', ')} has files that were never sent to the host; copy them over if you need them.`, 'Open Synced Folder');
		if (!c) { return; }
	}
	const all = vscode.workspace.workspaceFolders || [];
	if (!all.some(w => moved.has(w.uri.toString()))) { return; } // changed meanwhile
	log.appendLine(`opening the synced copy: ${[...moved.values()].map(u => u.fsPath).join(', ')}`);
	if (all.length === 1 && !vscode.workspace.workspaceFile) {
		await vscode.commands.executeCommand('vscode.openFolder', moved.get(all[0].uri.toString()), { forceReuseWindow: true });
		return;
	}
	vscode.workspace.updateWorkspaceFolders(0, all.length, ...all.map(w => ({ uri: moved.get(w.uri.toString()) || w.uri, name: w.name })));
}

/** Status bar item for Mutagen sessions of the open synced folders. */
class SyncStatus {
	constructor() {
		this.item = vscode.window.createStatusBarItem('rustiumSsh.sync', vscode.StatusBarAlignment.Left, 9999);
		this.item.name = 'SSH Sync';
		this.item.command = 'rustiumSsh.syncStatus';
		this.timer = undefined;
		this.last = [];
	}
	synced() {
		return remoteWorkspaceFolders().map(wf => {
			if (wf.uri.scheme !== 'file') { return undefined; }
			const hit = folders.byLocalPath(wf.uri.fsPath);
			return hit && hit.kind === 'sync' && hit.mp === wf.uri.fsPath ? hit : undefined;
		}).filter(Boolean);
	}
	poke() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.update(), 300);
	}
	async update() {
		clearTimeout(this.timer);
		const list = this.synced();
		if (!list.length) { this.item.hide(); return; }
		const o = opts();
		let all = [];
		try {
			for (const h of list) { all = all.concat((await syncer.sessions(o, h.authority, h.folder.path)).map(s => ({ ...s, folder: h }))); }
		} catch (e) {
			all = [{ status: 'error', lastError: e.message, conflicts: 0, problems: 0 }];
		}
		this.last = all;
		const conflicts = all.reduce((n, s) => n + s.conflicts, 0);
		const errors = all.filter(s => s.lastError || !s.alphaConnected || !s.betaConnected || s.paused);
		const busy = all.some(s => !/^watching|^waiting/i.test(s.status || ''));
		if (!all.length) {
			this.item.text = '$(sync-ignored) not syncing';
			this.item.tooltip = 'No Mutagen session for this folder. Reopen it from the SSH view.';
			this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else if (conflicts || errors.length) {
			this.item.text = conflicts ? `$(warning) ${conflicts} sync conflict${conflicts > 1 ? 's' : ''}` : '$(warning) sync problem';
			this.item.tooltip = errors.map(s => `${s.name || ''}: ${s.paused ? 'paused' : s.lastError || s.status}`).join('\n') || 'Click for details';
			this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			this.item.text = busy ? '$(sync~spin) syncing' : '$(check-all) synced';
			this.item.tooltip = all.map(s => `${s.mode}: ${s.status}`).join('\n');
			this.item.backgroundColor = undefined;
		}
		this.item.show();
		this.timer = setTimeout(() => this.update(), busy ? 1000 : 5000);
	}
	dispose() { clearTimeout(this.timer); this.item.dispose(); }
}

let syncStatusRef;

/** After a save in a synced folder: push it now, then let Git (SSH) look at the host. */
async function flushAfterSave(doc) {
	if (doc.uri.scheme !== 'file') { return; }
	const hit = folders.byLocalPath(doc.uri.fsPath);
	if (!hit || hit.kind !== 'sync') { return; }
	try {
		await syncer.flush(opts(), hit.authority, hit.folder.path, `rsm-${syncer.folderHash(hit.authority, hit.folder.path)}`, 60000);
		vscode.commands.executeCommand('rustiumSsh.git.refresh');
	} catch (e) {
		log.appendLine(`[${hit.authority}] flush after save failed: ${e.message}`);
	}
	syncStatusRef && syncStatusRef.poke();
}

async function cmdSyncStatus() {
	const o = opts();
	log.show(true);
	log.appendLine('---- sync sessions ----');
	try {
		log.appendLine(await syncer.run(o, ['sync', 'list', '--label-selector', 'rustium=1', '--long']));
	} catch (e) { log.appendLine(e.message); }
	const conflicted = (syncStatusRef ? syncStatusRef.last : []).filter(s => s.conflicts);
	if (conflicted.length) {
		vscode.window.showWarningMessage('SSH: sync conflicts are listed in the log. Edit or delete the file on one side to resolve them.');
	}
}

/**
 * The built-in Git would run git through the mount (one network round trip per file); add the
 * mount point, and the repo top level if it is inside it, to git.ignoredRepositories.
 */
async function hideMountFromBuiltinGit(authority, p, mp) {
	const paths = [mp];
	try {
		const top = (await conns.run(authority, `cd ${ssh.q(p)} && git rev-parse --show-toplevel 2>/dev/null || true`)).toString('utf8').trim();
		const rel = top ? path.posix.relative(p, top) : '..';
		if (top && rel && !rel.startsWith('..')) { paths.push(path.join(mp, ...rel.split('/'))); }
	} catch { /* not fatal */ }
	try { return await gitSsh.hideFromBuiltinGit(paths); } catch (e) { log.appendLine(`cannot update git.ignoredRepositories: ${e.message}`); return false; }
}

/** Unmounts the local mounts of a host (all of them, or only `p`). Returns the ones still busy. */
async function unmountHost(authority, p) {
	const o = opts();
	const busy = [];
	for (const e of folders.entries()) {
		if (e.authority !== authority || (p && e.folder.path !== p)) { continue; }
		if (e.authority === authority && syncer.findMutagen(o)) {
			// Keep the session (and the local copy) so the next connect resumes quickly.
			await syncer.pause(o, e.authority, e.folder.path).catch(() => undefined);
		}
		const mp = mnt.mountPoint(o, e.authority, e.folder.path);
		if (!(await mnt.isMounted(mp))) { continue; }
		if (await mnt.unmount(o, mp)) { log.appendLine(`[${authority}] unmounted ${mp}`); } else { busy.push(mp); }
	}
	return busy;
}

async function cmdOpenTerminal(arg) {
	if (arg && arg.kind === 'folder') { return openTerminal(arg.host, arg.path); }
	let uri = arg instanceof vscode.Uri && isRemote(arg) ? arg : undefined;
	let authority = uri ? toRemote(uri).authority : hostFromArg(arg);
	if (!authority) {
		uri = await pickRemoteTarget();
		if (uri === null) { return; }
		authority = uri ? toRemote(uri).authority : await pickHost('Open SSH terminal on...');
	}
	if (!authority) { return; }
	let dir;
	if (uri) {
		dir = toRemote(uri).path;
		try {
			// Over ssh, not the mount: a stale mount would hang a local stat.
			const st = await fsProvider.stat(remoteUri(authority, dir));
			if (!(st.type & vscode.FileType.Directory)) { dir = path.posix.dirname(dir); }
		} catch { /* fall back to the path as is */ }
	}
	return openTerminal(authority, dir);
}

/** Renames a saved environment, and its workspace folder if it is open. */
async function cmdRenameEnv(arg) {
	if (!arg || arg.kind !== 'folder') { return; }
	const name = await vscode.window.showInputBox({ title: `Rename environment ${arg.host}:${arg.path}`, value: arg.name });
	if (!name || !name.trim()) { return; }
	await folders.update(arg.host, arg.path, { name: name.trim() });
	renameWorkspaceFolder(arg.host, arg.path, name.trim());
}

async function cmdChangeColor(arg) {
	if (!arg || arg.kind !== 'folder') { return; }
	const pick = await vscode.window.showQuickPick(COLORS.map(c => ({
		label: c, description: c === arg.color ? 'current' : undefined,
		iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(colorId(c))),
	})), { placeHolder: `Color for ${arg.name}` });
	if (pick) { await folders.update(arg.host, arg.path, { color: pick.label }); }
}

async function cmdRemoveFolder(arg) {
	if (!arg || arg.kind !== 'folder') { return; }
	const o = opts();
	const mp = mnt.mountPoint(o, arg.host, arg.path);
	const sp = syncer.syncPoint(o, arg.host, arg.path);
	const open = (vscode.workspace.workspaceFolders || []).some(w => w.uri.scheme === 'file' && (w.uri.fsPath === mp || w.uri.fsPath === sp));
	if (!open) {
		await unmountHost(arg.host, arg.path);
		if (syncer.findMutagen(o)) { await syncer.terminate(o, arg.host, arg.path).catch(() => undefined); } // local copy is kept
	}
	await folders.remove(arg.host, arg.path);
}

function renameWorkspaceFolder(authority, p, name) {
	const uri = remoteUri(authority, p).toString();
	const wfs = vscode.workspace.workspaceFolders || [];
	const i = wfs.findIndex(w => w.uri.toString() === uri);
	if (i >= 0 && wfs.length > 1) { // a single-folder window cannot rename its folder
		vscode.workspace.updateWorkspaceFolders(i, 1, { uri: wfs[i].uri, name: `${name} · ${authority}` });
	}
}

async function cmdDisconnect(arg) {
	let authority = hostFromArg(arg);
	if (!authority) {
		const t = await pickRemoteTarget('Disconnect the host of which environment?');
		if (t === null) { return; }
		authority = t ? t.authority : await pickHost('Disconnect from...');
	}
	if (!authority) { return; }
	if (tunnels) { await tunnels.stopAll(authority); }
	const busy = await unmountHost(authority);
	const r = await ssh.control(opts(), authority, 'exit');
	conns.forget(authority);
	fsProvider.clearCache(authority);
	hostsView && hostsView.refresh();
	if (busy.length) {
		vscode.window.showWarningMessage(`SSH: disconnected from ${authority}, but ${busy.length} mount(s) are busy: ${busy.join(', ')}. Close files that use them and disconnect again.`);
	} else {
		vscode.window.showInformationMessage(r.ok ? `SSH: disconnected from ${authority}.` : `SSH: no open connection to ${authority}.`);
	}
}

async function cmdSearch(arg) {
	let uri = arg instanceof vscode.Uri && isRemote(arg) ? arg : undefined;
	if (!uri) {
		const wfs = remoteWorkspaceFolders();
		if (wfs.length === 1) {
			uri = wfs[0].uri;
		} else if (wfs.length > 1) {
			const f = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Search in which SSH folder?' });
			uri = f && isRemote(f.uri) ? f.uri : undefined;
		}
	}
	if (!uri) {
		vscode.window.showInformationMessage('SSH: open an SSH folder first.');
		return;
	}
	const ed = vscode.window.activeTextEditor;
	const seed = ed && !ed.selection.isEmpty ? ed.document.getText(ed.selection) : '';
	const pattern = await vscode.window.showInputBox({
		title: `grep in ${toRemote(uri).authority}:${toRemote(uri).path}`,
		prompt: 'Text to search (prefix with "re:" for a regular expression, "case:" for case-sensitive)',
		value: seed,
	});
	if (!pattern) { return; }
	let pat = pattern;
	let fixed = true;
	let ignoreCase = true;
	for (;;) {
		if (pat.startsWith('re:')) { fixed = false; pat = pat.slice(3); continue; }
		if (pat.startsWith('case:')) { ignoreCase = false; pat = pat.slice(5); continue; }
		break;
	}

	const remote = toRemote(uri);
	const out = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `SSH: searching "${pat}"...` },
		() => conns.run(remote.authority, ssh.scripts.grep(remote.path, pat, fixed, ignoreCase, 2000), undefined, { spawn: true }));
	const items = [];
	for (const line of out.toString('utf8').split('\n')) {
		const m = /^\.\/(.*?):(\d+):(.*)$/.exec(line);
		if (!m) { continue; }
		items.push({
			label: m[3].trim().slice(0, 200) || ' ',
			description: `${m[1]}:${m[2]}`,
			file: m[1],
			line: Number(m[2]),
		});
	}
	if (!items.length) {
		vscode.window.showInformationMessage(`SSH: no matches for "${pat}".`);
		return;
	}
	const picked = await vscode.window.showQuickPick(items, {
		placeHolder: `${items.length}${items.length >= 2000 ? '+' : ''} matches`,
		matchOnDescription: true,
	});
	if (!picked) { return; }
	const target = uri.scheme === 'file'
		? vscode.Uri.file(path.join(uri.fsPath, ...picked.file.split('/')))
		: uri.with({ path: path.posix.join(uri.path, picked.file) });
	const pos = new vscode.Position(Math.max(0, picked.line - 1), 0);
	await vscode.window.showTextDocument(target, { selection: new vscode.Range(pos, pos) });
}

// ---------------------------------------------------------------- activate

/** Colors the root of every environment in the explorer and the open-editor tabs. */
class EnvDecorations {
	constructor() {
		this._emitter = new vscode.EventEmitter();
		this.onDidChangeFileDecorations = this._emitter.event;
	}
	refresh() { this._emitter.fire(undefined); }
	provideFileDecoration(uri) {
		const r = toRemote(uri);
		if (!r) { return undefined; }
		const f = folders.get(r.authority, r.path);
		if (!f) { return undefined; }
		return new vscode.FileDecoration('●', `SSH environment: ${f.name}`, new vscode.ThemeColor(colorId(f.color)));
	}
}

/** Status bar: the environment of whatever has focus (remote editor or SSH terminal). */
class EnvStatus {
	constructor() {
		this.item = vscode.window.createStatusBarItem('rustiumSsh.env', vscode.StatusBarAlignment.Left, 10000);
		this.item.name = 'SSH Environment';
		this.env = undefined;
	}
	fromEditor(ed) {
		if (ed && isRemote(ed.document.uri)) { this.env = envFor(ed.document.uri); }
		this.render();
	}
	fromTerminal(t) {
		if (t && terminalEnvs.has(t)) { this.env = terminalEnvs.get(t); }
		this.render();
	}
	render() {
		const wfs = remoteWorkspaceFolders();
		let env = this.env;
		if (env) { env = envFor(remoteUri(env.authority, env.root)); } // pick up renames/colors
		else if (wfs.length === 1) { env = envFor(wfs[0].uri); }
		if (!env) {
			if (wfs.length > 1) {
				this.item.text = `$(remote) SSH: ${wfs.length} environments`;
				this.item.color = undefined;
				this.item.tooltip = 'Click to open a terminal in one of them';
				this.item.command = 'rustiumSsh.openTerminal';
				this.item.show();
			} else {
				this.item.hide();
			}
			return;
		}
		this.item.text = `$(remote) ${envTitle(env)}`;
		this.item.color = new vscode.ThemeColor(colorId(env.color));
		this.item.tooltip = `SSH environment "${env.label}"\n${env.authority}:${env.root}\nClick: open a terminal here`;
		this.item.command = { command: 'rustiumSsh.openTerminal', title: 'Open SSH Terminal', arguments: [remoteUri(env.authority, env.root)] };
		this.item.show();
	}
	dispose() { this.item.dispose(); }
}

function activate(context) {
	log = vscode.window.createOutputChannel('Rustium SSH');
	fsProvider = new SshFileSystem();
	folders = new Folders(context.globalState);
	const hosts = hostsView = new HostsProvider();
	const decorations = new EnvDecorations();
	const status = new EnvStatus();
	const indicator = indicatorRef = new RemoteIndicator();
	const syncStatus = syncStatusRef = new SyncStatus();

	const reg = (id, fn) => vscode.commands.registerCommand(id, fn);
	context.subscriptions.push(
		log,
		status,
		indicator,
		vscode.workspace.registerFileSystemProvider(SCHEME, fsProvider, { isCaseSensitive: true }),
		vscode.window.registerTreeDataProvider('rustiumSsh.hosts', hosts),
		reg('rustiumSsh.connectCurrentWindow', arg => connectFlow(arg, 'current')),
		reg('rustiumSsh.addNewHost', cmdAddNewHost),
		reg('rustiumSsh.showRemoteMenu', cmdRemoteMenu),
		reg('rustiumSsh.closeRemote', cmdCloseRemote),
		reg('rustiumSsh.showLog', () => log.show()),
		reg('rustiumSsh.settings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ntnhan0605.rustium-ssh')),
		vscode.window.onDidChangeWindowState(w => { if (w.focused) { hosts.checkConnections(); } }),
		vscode.window.registerFileDecorationProvider(decorations),
		vscode.window.registerTerminalProfileProvider('rustiumSsh.terminal', {
			async provideTerminalProfile() {
				const uri = await pickRemoteTarget();
				if (!uri) { throw new Error('No SSH folder selected'); }
				const { options } = terminalOptions(uri.authority, envFor(uri).root);
				return new vscode.TerminalProfile(options);
			},
		}),
		reg('rustiumSsh.connect', arg => connectFlow(arg)),
		reg('rustiumSsh.addFolder', arg => connectFlow(arg)),
		reg('rustiumSsh.openInNewWindow', arg => connectFlow(arg, 'new')),
		reg('rustiumSsh.openInCurrentWindow', arg => connectFlow(arg, 'current')),
		reg('rustiumSsh.addToWorkspace', arg => connectFlow(arg, 'add')),
		reg('rustiumSsh.openTerminal', cmdOpenTerminal),
		reg('rustiumSsh.renameEnvironment', cmdRenameEnv),
		reg('rustiumSsh.changeColor', cmdChangeColor),
		reg('rustiumSsh.removeFolder', cmdRemoveFolder),
		reg('rustiumSsh.authenticate', async arg => {
			const a = hostFromArg(arg) || await pickHost('Log in to...');
			if (a) { authenticate(a); }
		}),
		reg('rustiumSsh.disconnect', cmdDisconnect),
		syncStatus,
		reg('rustiumSsh.syncStatus', cmdSyncStatus),
		vscode.workspace.onDidSaveTextDocument(flushAfterSave),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (!['syncDependencyDirs', 'syncIgnore', 'syncNodeModules', 'syncMode'].some(k => e.affectsConfiguration('rustiumSsh.' + k))) { return; }
			// Re-apply to the open synced folders (sessions whose ignores changed are recreated).
			for (const h of syncStatus.synced()) { syncUri(h.authority, h.folder.path, h.folder, true); }
		}),
		reg('rustiumSsh.search', cmdSearch),
		reg('rustiumSsh.refreshHosts', () => hosts.refresh()),
		reg('rustiumSsh.refresh', () => {
			fsProvider.clearCache();
			return vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
		}),
		{ dispose: () => conns.dispose() },
		reg('rustiumSsh.editConfig', () =>
			vscode.window.showTextDocument(vscode.Uri.file(ssh.expandHome(opts().configFile)))),
		folders.onDidChange(() => { hosts.refresh(); decorations.refresh(); status.render(); indicator.render(); }),
		vscode.window.onDidChangeActiveTextEditor(ed => status.fromEditor(ed)),
		vscode.window.onDidChangeActiveTerminal(t => status.fromTerminal(t)),
		vscode.window.onDidCloseTerminal(t => terminalEnvs.delete(t)),
	);

	// Folders opened from other windows / older versions: make sure each has an environment.
	// Mounted folders (file://) are remounted if the mount went away (reboot, sleep, unmount).
	const syncWorkspace = async () => {
		const wfs = remoteWorkspaceFolders();
		vscode.commands.executeCommand('setContext', 'rustiumSsh.hasRemote', wfs.length > 0);
		status.render();
		indicator.render();
		syncStatus.poke();
		let remounted = false;
		const moved = new Map(); // folder uri -> where it lives now
		for (const wf of wfs) {
			if (wf.uri.scheme === SCHEME) {
				if (!folders.get(wf.uri.authority, wf.uri.path)) {
					await folders.remember(wf.uri.authority, wf.uri.path || '/');
				}
				continue;
			}
			const hit = folders.byLocalPath(wf.uri.fsPath);
			if (!hit || hit.mp !== wf.uri.fsPath) { continue; }
			if (hit.kind === 'sync') {
				// Resume or recreate the Mutagen sessions; the local copy is usable meanwhile.
				ensureConnected(hit.authority).then(home => home !== undefined && syncUri(hit.authority, hit.folder.path, hit.folder, true));
				continue;
			}
			const uri = await restoreMount(wf, hit);
			if (uri === 'remounted') { remounted = true; } else if (uri) { moved.set(wf.uri.toString(), uri); }
		}
		await moveFolders(moved);
		if (remounted) { vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer'); }
	};
	context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(syncWorkspace));
	guide.activate(context, { opts });
	const run = async (authority, script) => (await conns.run(authority, script, undefined, { idempotent: true })).toString('utf8');
	tunnels = new Tunnels(context.workspaceState, { opts, run, ensureConnected, pickHost, hostFromArg, log: m => log.appendLine(m) });
	tunnels.register(context);
	const statusPanel = new StatusPanel({
		opts, run, folderMode, ensureConnected, tunnels,
		log: m => log.appendLine(m),
		hosts: () => hosts._hosts(),
		isAlive: async a => (await ssh.control(opts(), a, 'check')).ok,
		folders: () => folders.entries(),
	});
	context.subscriptions.push(statusPanel, reg('rustiumSsh.status', () => statusPanel.show()));
	gitSsh.activate(context, { conns, toRemote, localUriFor, remoteWorkspaceFolders, log, openTerminal });
	syncWorkspace().then(() => gitSsh.discover());
	status.fromEditor(vscode.window.activeTextEditor);
	hosts.checkConnections();
}

/** The shared connection outlives the window, so its forwards have to be closed here. */
function deactivate() { return tunnels && tunnels.stopAll(); }

module.exports = { activate, deactivate };

// Test hook (not used by the editor).
module.exports._test = { restoreMount, moveFolders, SshFileSystem, conns, Folders, folderMode, localPoints, envFor, toRemote, localUriFor, terminalOptions, setFolders: f => { folders = f; }, init: () => { log = log || { appendLine() { }, show() { } }; fsProvider = fsProvider || new SshFileSystem(); return fsProvider; } };
