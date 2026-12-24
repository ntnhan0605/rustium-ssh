'use strict';
// Pure Node helpers (no `vscode` import): mount a remote folder as a local directory with
// sshfs (FUSE-T or macFUSE on macOS, FUSE on Linux) so editors that only accept file://
// workspace folders (VSRustium) get a real folder: Explorer, Search, git and watchers all work.

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ssh = require('./ssh');

const DEFAULT_ROOT = path.join(os.homedir(), '.rustium-ssh', 'mnt');

function mountRoot(opts) {
	return path.resolve(ssh.expandHome((opts && opts.mountRoot) || DEFAULT_ROOT));
}

/** Filesystem-safe form of a host alias / user@host:port. */
function safe(s) {
	return String(s).replace(/[^A-Za-z0-9._@-]+/g, '_').replace(/^\.+/, '_') || '_';
}

/**
 * Local mount point of a remote folder: <root>/<host>/<hash>/<basename>.
 * The last segment is the remote folder's own name, so a single-folder window shows it as is.
 */
function mountPoint(opts, authority, remotePath) {
	const hash = crypto.createHash('sha1').update(`${authority}:${remotePath}`).digest('hex').slice(0, 8);
	const base = path.posix.basename(remotePath) || 'root';
	return path.join(mountRoot(opts), safe(authority), hash, safe(base));
}

/** Is `p` the mount point or inside it? */
function isInside(p, mp) {
	return p === mp || p.startsWith(mp.endsWith(path.sep) ? mp : mp + path.sep);
}

/** sshfs binary: setting, then the usual install locations, then $PATH. */
function findSshfs(opts) {
	const configured = opts && opts.sshfsPath;
	if (configured) { return fs.existsSync(ssh.expandHome(configured)) ? ssh.expandHome(configured) : undefined; }
	for (const c of ['/usr/local/bin/sshfs', '/opt/homebrew/bin/sshfs', '/usr/bin/sshfs']) {
		if (fs.existsSync(c)) { return c; }
	}
	for (const dir of (process.env.PATH || '').split(path.delimiter)) {
		const c = path.join(dir, 'sshfs');
		if (dir && fs.existsSync(c)) { return c; }
	}
	return undefined;
}

function exec(file, args, timeoutMs, env) {
	return new Promise(resolve => {
		cp.execFile(file, args, { timeout: timeoutMs || 30000, env: env ? { ...process.env, ...env } : process.env }, (err, stdout, stderr) => {
			resolve({ ok: !err, code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') || (err && !err.code ? err.message : '') });
		});
	});
}

/** Mount points currently mounted, parsed from `mount` ("<src> on <mp> (<type>, ...)"). */
function parseMountTable(text) {
	const out = new Set();
	for (const line of text.split('\n')) {
		const m = / on (.+?) (\(|type )/.exec(line);
		if (m) { out.add(m[1]); }
	}
	return out;
}

async function mountedSet() {
	const r = await exec(fs.existsSync('/sbin/mount') ? '/sbin/mount' : 'mount', [], 5000);
	return parseMountTable(r.stdout);
}

// Never touch a mount point synchronously: if its NFS/FUSE server died, any stat/readdir on it
// blocks in the kernel, and a sync call would freeze the whole extension host. Only the mount
// table (`mount` output) is used to tell whether something is mounted.
async function isMounted(mp) {
	return (await mountedSet()).has(mp);
}

/** Resolves with the promise's value, or with `fallback` after `ms` (the operation keeps running). */
function withTimeout(promise, ms, fallback) {
	let timer;
	return Promise.race([
		promise.finally(() => clearTimeout(timer)),
		new Promise(res => { timer = setTimeout(() => res(fallback), ms); }),
	]);
}

// One mount/unmount at a time per mount point: concurrent ones wedge FUSE-T's NFS mount.
const locks = new Map();
function serialize(mp, fn) {
	const prev = locks.get(mp) || Promise.resolve();
	const next = prev.catch(() => undefined).then(fn);
	const tail = next.catch(() => undefined);
	locks.set(mp, tail);
	tail.then(() => { if (locks.get(mp) === tail) { locks.delete(mp); } });
	return next;
}

/** sshfs command line. Reuses the extension's ControlMaster, so a password login done once is shared. */
function sshfsArgs(opts, authority, remotePath, mp, volname) {
	const { dest, port } = ssh.parseAuthority(authority);
	const controlPath = path.join(os.homedir(), '.ssh', 'rsm-%C');
	const o = [
		'reconnect',
		'ServerAliveInterval=15',
		'ServerAliveCountMax=3',
		'follow_symlinks',
		'BatchMode=yes',
		`ConnectTimeout=${opts.connectTimeout || 15}`,
		'ControlMaster=auto',
		`ControlPath=${controlPath}`,
		// Every cache miss costs a network round trip. Longer than sshfs' 20 s defaults, but
		// bounded: git/terminal changes made on the host bypass the mount and only show up once
		// these expire. Override with rustiumSsh.sshfsOptions (later -o wins).
		'cache=yes',
		'cache_max_size=100000',
		'cache_stat_timeout=30',
		'cache_dir_timeout=60',
		'cache_link_timeout=60',
		'Compression=yes',
	];
	// macOS stores extended attributes it cannot write to the mount in "._<name>" files next to
	// each file, littering the host (and git status). macFUSE honours this option; FUSE-T's sshfs
	// accepts but ignores it, see nfsServerEnv().
	if (process.platform === 'darwin') { o.push('noappledouble'); }
	if (volname && process.platform === 'darwin') { o.push(`volname=${String(volname).replace(/[,=]/g, '_')}`); }
	if (opts.sshPath && opts.sshPath !== 'ssh') { o.push(`ssh_command=${opts.sshPath}`); }
	const args = [`${dest}:${remotePath}`, mp, '-o', o.join(',')];
	for (const extra of opts.sshfsOptions || []) { args.push('-o', extra); }
	if (port) { args.push('-p', port); }
	return args;
}

const NFS_SERVER = '/usr/local/bin/go-nfsv4';

/** Shell wrapper that starts FUSE-T's NFS server with --noappledouble. */
function nfsWrapper(server) {
	return `#!/bin/sh\n# Written by Rustium SSH: keeps macOS from creating ._* files on mounted folders.\nexec '${server.replace(/'/g, "'\\''")}' --noappledouble "$@"\n`;
}

/**
 * Extra environment for sshfs on macOS. FUSE-T's sshfs (1.0.2) is linked against an old libfuse
 * that drops `-o noappledouble`, although its NFS server supports the flag, so point it at a
 * wrapper that adds it. Best effort: any problem means mounting without it.
 */
async function nfsServerEnv(server = NFS_SERVER, dir = path.join(os.homedir(), '.rustium-ssh', 'bin')) {
	if (process.platform !== 'darwin' || process.env.FUSE_NFSSRV_PATH || !fs.existsSync(server)) { return undefined; }
	const help = await exec(server, ['--help'], 5000);
	if (!/--noappledouble\b/.test(help.stdout + help.stderr)) { return undefined; }
	const file = path.join(dir, 'go-nfsv4-noappledouble');
	try {
		await fs.promises.mkdir(dir, { recursive: true });
		const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
		await fs.promises.writeFile(tmp, nfsWrapper(server), { mode: 0o755 });
		await fs.promises.rename(tmp, file);
	} catch { return undefined; }
	return { FUSE_NFSSRV_PATH: file };
}

function classify(stderr) {
	if (/Permission denied|Host key verification failed|passphrase|Too many authentication failures/i.test(stderr)) { return 'AUTH'; }
	if (/No such file or directory/i.test(stderr)) { return 'ENOENT'; }
	return 'OTHER';
}

/**
 * Mounts authority:remotePath at its mount point (no-op if already mounted).
 * Resolves with the mount point; rejects with an Error carrying `.kind` ('NOSSHFS' | 'AUTH' | 'ENOENT' | 'OTHER').
 */
function mount(opts, authority, remotePath, volname) {
	return serialize(mountPoint(opts, authority, remotePath), () => doMount(opts, authority, remotePath, volname));
}

async function doMount(opts, authority, remotePath, volname) {
	const bin = findSshfs(opts);
	if (!bin) {
		const e = new Error('sshfs not found. Install FUSE-T and sshfs (brew install --cask macos-fuse-t/cask/fuse-t-sshfs) or set rustiumSsh.sshfsPath.');
		e.kind = 'NOSSHFS';
		throw e;
	}
	const mp = mountPoint(opts, authority, remotePath);
	if (await isMounted(mp)) { return mp; }
	const made = await withTimeout(fs.promises.mkdir(mp, { recursive: true }).then(() => true, () => false), 5000, false);
	if (!made) {
		const e = new Error(`Cannot use ${mp} as a mount point (a stale mount may hold it; restarting the Mac clears it).`);
		e.kind = 'OTHER';
		throw e;
	}
	const r = await exec(bin, sshfsArgs(opts, authority, remotePath, mp, volname), 60000, await nfsServerEnv());
	// FUSE-T's sshfs can exit successfully shortly before the mount shows up in the mount table.
	let mounted = await isMounted(mp);
	for (let i = 0; r.ok && !mounted && i < 25; i++) {
		await new Promise(res => setTimeout(res, 200));
		mounted = await isMounted(mp);
	}
	if (!r.ok || !mounted) {
		const msg = (r.stderr || r.stdout || `sshfs exited with code ${r.code}`).trim();
		const e = new Error(msg);
		e.kind = classify(msg);
		throw e;
	}
	return mp;
}

/** Unmounts (forcing if busy) and removes the empty directories. Resolves true if nothing is mounted there afterwards. */
function unmount(opts, mp) {
	return serialize(mp, async () => {
		if (await isMounted(mp)) {
			const tries = process.platform === 'darwin'
				? [['/sbin/umount', [mp]], ['/usr/sbin/diskutil', ['unmount', 'force', mp]]]
				: [['fusermount3', ['-u', mp]], ['fusermount', ['-u', mp]], ['umount', ['-l', mp]]];
			let done = false;
			for (const [file, args] of tries) {
				await exec(file, args, 15000);
				if (!(await isMounted(mp))) { done = true; break; }
			}
			if (!done) { return false; }
		}
		await removeDirs(opts, mp);
		return true;
	});
}

/** rmdir mp, its hash dir and host dir when empty; never walks or stats anything else. */
async function removeDirs(opts, mp) {
	const root = mountRoot(opts);
	for (let d = mp; d !== root && isInside(d, root); d = path.dirname(d)) {
		const ok = await withTimeout(fs.promises.rmdir(d).then(() => true, () => false), 3000, false);
		if (!ok) { break; }
	}
}

module.exports = { DEFAULT_ROOT, mountRoot, mountPoint, isInside, findSshfs, parseMountTable, mountedSet, isMounted, withTimeout, sshfsArgs, nfsServerEnv, mount, unmount };
