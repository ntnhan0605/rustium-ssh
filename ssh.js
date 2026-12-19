'use strict';
// Pure Node helpers (no `vscode` import) so they can be tested outside the editor.
// All remote work runs through the system OpenSSH client with a shared
// ControlMaster connection, so ~/.ssh/config, keys, agent, ProxyJump etc. just work.

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Exit codes used by the remote scripts below.
const E = { ENOENT: 2, EEXIST: 3, ENOTDIR: 4, EISDIR: 5, EACCES: 6 };

class SshError extends Error {
	constructor(message, kind, exitCode, stderr) {
		super(message);
		this.kind = kind; // 'ENOENT' | 'EEXIST' | 'ENOTDIR' | 'EISDIR' | 'EACCES' | 'AUTH' | 'CONNECT' | 'OTHER'
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

/** Single-quote a string for a POSIX shell. */
function q(s) {
	return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function expandHome(p) {
	return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** URI authority -> ssh destination. Supports "alias", "user@host", "host:port", "user@host:port". */
function parseAuthority(authority) {
	const m = /^(.*):(\d+)$/.exec(authority);
	if (m && !m[1].includes(':')) {
		return { dest: m[1], port: m[2] };
	}
	return { dest: authority, port: undefined };
}

/** Options shared by every ssh call. `interactive` = may prompt the user (terminal). */
function sshArgs(opts, authority, interactive) {
	const { dest, port } = parseAuthority(authority);
	const controlPath = path.join(os.homedir(), '.ssh', 'rsm-%C');
	const args = [
		'-o', 'ControlMaster=auto',
		'-o', `ControlPath=${controlPath}`,
		'-o', `ControlPersist=${opts.controlPersist || '30m'}`,
		'-o', `ConnectTimeout=${opts.connectTimeout || 15}`,
		'-o', 'ServerAliveInterval=15',
	];
	if (!interactive) {
		args.push('-o', 'BatchMode=yes', '-T');
	}
	if (port) {
		args.push('-p', port);
	}
	args.push(...(opts.extraArgs || []));
	args.push(dest);
	return args;
}

function classify(code, stderr) {
	const s = stderr || '';
	switch (code) {
		case E.ENOENT: return 'ENOENT';
		case E.EEXIST: return 'EEXIST';
		case E.ENOTDIR: return 'ENOTDIR';
		case E.EISDIR: return 'EISDIR';
		case E.EACCES: return 'EACCES';
	}
	if (/Permission denied \(|Host key verification failed|passphrase|Too many authentication failures|keyboard-interactive/i.test(s)) {
		return 'AUTH';
	}
	if (code === 255) {
		return 'CONNECT';
	}
	if (/Permission denied|Read-only file system|Operation not permitted/i.test(s)) {
		return 'EACCES';
	}
	return 'OTHER';
}

/**
 * Run a POSIX sh script on the remote host. Resolves with stdout (Buffer).
 * @param {object} opts settings ({sshPath, controlPersist, connectTimeout, extraArgs})
 * @param {string} authority ssh destination
 * @param {string} script POSIX sh script
 * @param {Buffer|Uint8Array} [input] data piped to the script's stdin
 */
function run(opts, authority, script, input) {
	return new Promise((resolve, reject) => {
		// The remote login shell (bash/zsh/fish...) parses this; force POSIX sh for the script.
		const args = [...sshArgs(opts, authority, false), 'sh -c ' + q(script)];
		let child;
		try {
			child = cp.spawn(opts.sshPath || 'ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
		} catch (err) {
			reject(new SshError(String(err && err.message || err), 'CONNECT', -1, ''));
			return;
		}
		const out = [];
		const errOut = [];
		child.stdout.on('data', d => out.push(d));
		child.stderr.on('data', d => errOut.push(d));
		child.on('error', err => reject(new SshError(`Cannot run ssh: ${err.message}`, 'CONNECT', -1, '')));
		child.on('close', code => {
			const stdout = Buffer.concat(out);
			const stderr = Buffer.concat(errOut).toString('utf8').trim();
			if (code === 0) {
				resolve(stdout);
			} else {
				const kind = classify(code, stderr);
				reject(new SshError(stderr || `ssh exited with code ${code}`, kind, code, stderr));
			}
		});
		child.stdin.on('error', () => { /* remote closed early; the exit code tells the story */ });
		if (input && input.length) {
			child.stdin.end(Buffer.from(input));
		} else {
			child.stdin.end();
		}
	});
}

/** `ssh -O <cmd>` against the control master (check / exit). */
function control(opts, authority, cmd) {
	return new Promise(resolve => {
		const args = ['-O', cmd, ...sshArgs(opts, authority, false)];
		cp.execFile(opts.sshPath || 'ssh', args, { timeout: 10000 }, (err, _o, stderr) => {
			resolve({ ok: !err, stderr: String(stderr || '').trim() });
		});
	});
}

// ---------- persistent shell channel ----------
// One long-lived `ssh host sh` session; each request is one round trip instead of
// opening a new mux session (which costs 2-3 round trips).
// Wire format, client -> remote: "<base64 script>\n<base64 stdin | ->\n"
//              remote -> client: "RSM <exit> <outLen> <errLen>\n" + out + err

const CHANNEL_BOOT = `T=$(mktemp -d 2>/dev/null) || { T=/tmp/rsm.$$; mkdir -p "$T"; } || exit 97
trap 'rm -rf "$T"' EXIT HUP INT TERM
if printf 'eA==' | base64 -d >/dev/null 2>&1; then D='base64 -d'; elif printf 'eA==' | base64 -D >/dev/null 2>&1; then D='base64 -D'; else exit 98; fi
printf '\\nRSM-READY\\n'
while IFS= read -r s && IFS= read -r i; do
  printf '%s' "$s" | $D > "$T/s"
  if [ "$i" = "-" ]; then : > "$T/in"; else printf '%s' "$i" | $D > "$T/in"; fi
  ( . "$T/s" ) < "$T/in" > "$T/out" 2> "$T/err"
  rc=$?
  printf 'RSM %s %s %s\\n' "$rc" $(wc -c < "$T/out") $(wc -c < "$T/err")
  cat "$T/out" "$T/err"
done`;

class Channel {
	constructor(opts, authority, onLog) {
		this.opts = opts;
		this.authority = authority;
		this.log = onLog || (() => { });
		this.queue = [];
		this.current = null;
		this.buf = Buffer.alloc(0);
		this.need = 0;
		this.pending = [];
		this.pendingLen = 0;
		this.dead = false;
		this.ready = new Promise((resolve, reject) => { this._ready = resolve; this._readyFail = reject; });
		this.isReady = false;

		const args = [...sshArgs(opts, authority, false), 'sh -c ' + q(CHANNEL_BOOT)];
		this.proc = cp.spawn(opts.sshPath || 'ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
		const errChunks = [];
		this.proc.stdout.on('data', d => this._onData(d));
		this.proc.stderr.on('data', d => { errChunks.push(d); });
		this.proc.stdin.on('error', () => { });
		this.proc.on('error', err => this._die(new SshError(`Cannot run ssh: ${err.message}`, 'CONNECT', -1, '')));
		this.proc.on('close', code => {
			const stderr = Buffer.concat(errChunks).toString('utf8').trim();
			this._die(new SshError(stderr || `channel closed (${code})`, classify(code === 0 ? 255 : code, stderr), code, stderr));
		});
	}

	get load() {
		return this.queue.length + (this.current ? 1 : 0);
	}

	_die(err) {
		if (this.dead) { return; }
		this.dead = true;
		this._readyFail(err);
		const pending = this.current ? [this.current, ...this.queue] : this.queue;
		this.current = null;
		this.queue = [];
		for (const r of pending) {
			clearTimeout(r.timer);
			// `sent: false` = never reached the remote, safe to retry anywhere.
			r.reject(Object.assign(new SshError(err.message, 'CONNECT', err.exitCode, err.stderr), { channelDied: true, sent: !!r.sent }));
		}
		try { this.proc.kill(); } catch { /* already gone */ }
	}

	close() {
		this._die(new SshError('channel closed', 'CONNECT', -1, ''));
	}

	_onData(d) {
		// Large bodies: collect chunks and concatenate once, instead of on every chunk.
		if (this.need) {
			this.pending.push(d);
			this.pendingLen += d.length;
			if (this.pendingLen < this.need) { return; }
			d = Buffer.concat(this.pending, this.pendingLen);
			this.need = 0;
			this.pending = [];
			this.pendingLen = 0;
		}
		this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
		if (!this.isReady) {
			const marker = this.buf.indexOf('\nRSM-READY\n');
			if (marker < 0) { return; }
			this.buf = this.buf.subarray(marker + 11); // drop anything rc-files printed
			this.isReady = true;
			this._ready();
			this._next();
		}
		while (this.current) {
			const nl = this.buf.indexOf(10);
			if (nl < 0) { return; }
			const header = this.buf.subarray(0, nl).toString('utf8').trim().split(/\s+/);
			if (header[0] !== 'RSM') {
				this._die(new SshError(`protocol error: ${header.join(' ').slice(0, 80)}`, 'OTHER', -1, ''));
				return;
			}
			const rc = Number(header[1]);
			const outLen = Number(header[2]);
			const errLen = Number(header[3]);
			if (this.buf.length < nl + 1 + outLen + errLen) {
				const total = nl + 1 + outLen + errLen;
				if (total > 1024 * 1024) { // wait for the whole frame without re-concatenating
					this.pending = [this.buf];
					this.pendingLen = this.buf.length;
					this.need = total;
					this.buf = Buffer.alloc(0);
				}
				return;
			}
			const out = Buffer.from(this.buf.subarray(nl + 1, nl + 1 + outLen));
			const err = this.buf.subarray(nl + 1 + outLen, nl + 1 + outLen + errLen).toString('utf8').trim();
			this.buf = this.buf.subarray(nl + 1 + outLen + errLen);
			const r = this.current;
			this.current = null;
			clearTimeout(r.timer);
			if (rc === 0) {
				r.resolve(out);
			} else {
				r.reject(new SshError(err || `exit ${rc}`, classify(rc === 255 ? 1 : rc, err), rc, err));
			}
			this._next();
		}
	}

	_next() {
		if (!this.isReady || this.current || this.dead) { return; }
		const r = this.queue.shift();
		if (!r) { return; }
		this.current = r;
		r.sent = true;
		r.timer = setTimeout(() => {
			this._die(new SshError('request timed out', 'CONNECT', -1, ''));
		}, r.timeoutMs);
		const input = r.input && r.input.length ? Buffer.from(r.input).toString('base64') : '-';
		this.proc.stdin.write(Buffer.from(r.script, 'utf8').toString('base64') + '\n' + input + '\n');
	}

	run(script, input, timeoutMs) {
		if (this.dead) {
			return Promise.reject(Object.assign(new SshError('channel closed', 'CONNECT', -1, ''), { channelDied: true }));
		}
		return new Promise((resolve, reject) => {
			this.queue.push({ script, input, resolve, reject, timeoutMs: timeoutMs || 120000 });
			this._next();
		});
	}
}

// ---------- remote scripts ----------

const scripts = {
	home: () => 'printf %s "$HOME"',

	// "<type> <isLink> <writable> <size> <mtime>"; type d|f|o
	stat: p => `p=${q(p)}
if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit ${E.ENOENT}; fi
if [ -d "$p" ]; then t=d; elif [ -f "$p" ]; then t=f; else t=o; fi
l=0; [ -L "$p" ] && l=1
w=1; [ -w "$p" ] || w=0
s=$(stat -L -c '%s %Y' -- "$p" 2>/dev/null || stat -L -f '%z %m' "$p" 2>/dev/null || echo '0 0')
echo "$t $l $w $s"`,

	// NUL-separated records. With GNU find (one process, includes stat data):
	//   "S\\t<w|r>\\t<%y>\\t<%Y>\\t<size>\\t<mtime>\\t<name>"
	// Fallback (busybox/BSD): "<type>[l]\\t<name>"
	readdir: p => `p=${q(p)}
if [ ! -e "$p" ]; then exit ${E.ENOENT}; fi
if [ ! -d "$p" ]; then exit ${E.ENOTDIR}; fi
cd -- "$p" 2>/dev/null || exit ${E.EACCES}
if find . -maxdepth 0 -writable -printf '' 2>/dev/null; then
  exec find . -mindepth 1 -maxdepth 1 \\( -writable -printf 'S\\tw\\t' -o -printf 'S\\tr\\t' \\) -printf '%y\\t%Y\\t%s\\t%T@\\t%P\\000' 2>/dev/null
fi
for f in * .*; do
  case "$f" in .|..) continue;; esac
  [ -e "$f" ] || [ -L "$f" ] || continue
  if [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; else t=o; fi
  [ -L "$f" ] && t="\${t}l"
  printf '%s\\t%s\\000' "$t" "$f"
done`,

	readFile: p => `p=${q(p)}
if [ ! -e "$p" ]; then exit ${E.ENOENT}; fi
if [ -d "$p" ]; then exit ${E.EISDIR}; fi
[ -r "$p" ] || exit ${E.EACCES}
exec cat -- "$p"`,

	writeFile: (p, create, overwrite) => `p=${q(p)}
if [ -e "$p" ]; then
  [ -d "$p" ] && exit ${E.EISDIR}
  ${overwrite ? ':' : `exit ${E.EEXIST}`}
  [ -w "$p" ] || exit ${E.EACCES}
else
  ${create ? ':' : `exit ${E.ENOENT}`}
  d=$(dirname -- "$p"); [ -d "$d" ] || exit ${E.ENOENT}
fi
cat > "$p" || exit ${E.EACCES}`,

	mkdir: p => `p=${q(p)}
[ -e "$p" ] && exit ${E.EEXIST}
d=$(dirname -- "$p"); [ -d "$d" ] || exit ${E.ENOENT}
mkdir -- "$p" || exit ${E.EACCES}`,

	delete: (p, recursive) => `p=${q(p)}
if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit ${E.ENOENT}; fi
if [ -d "$p" ] && [ ! -L "$p" ]; then
  ${recursive ? 'rm -rf -- "$p"' : 'rmdir -- "$p"'} || exit ${E.EACCES}
else
  rm -f -- "$p" || exit ${E.EACCES}
fi`,

	rename: (a, b, overwrite) => `a=${q(a)}; b=${q(b)}
if [ ! -e "$a" ] && [ ! -L "$a" ]; then exit ${E.ENOENT}; fi
d=$(dirname -- "$b"); [ -d "$d" ] || exit ${E.ENOENT}
if [ -e "$b" ] || [ -L "$b" ]; then
  ${overwrite ? 'rm -rf -- "$b" || exit ' + E.EACCES : `exit ${E.EEXIST}`}
fi
mv -- "$a" "$b" || exit ${E.EACCES}`,

	copy: (a, b, overwrite) => `a=${q(a)}; b=${q(b)}
if [ ! -e "$a" ]; then exit ${E.ENOENT}; fi
d=$(dirname -- "$b"); [ -d "$d" ] || exit ${E.ENOENT}
if [ -e "$b" ] || [ -L "$b" ]; then
  ${overwrite ? 'rm -rf -- "$b" || exit ' + E.EACCES : `exit ${E.EEXIST}`}
fi
cp -R -p -- "$a" "$b" || exit ${E.EACCES}`,

	// grep -rnI, prints "path:line:text"; exit 1 (no match) is fine
	grep: (dir, pattern, fixed, ignoreCase, maxCount) => `cd -- ${q(dir)} || exit ${E.ENOENT}
X=''
if grep --exclude-dir=.git -q x /dev/null 2>/dev/null; [ $? -le 1 ]; then X='--exclude-dir=.git --exclude-dir=node_modules'; fi
grep -rnI ${fixed ? '-F' : '-E'} ${ignoreCase ? '-i' : ''} $X -e ${q(pattern)} . 2>/dev/null | head -n ${maxCount | 0}
exit 0`,
};

// ---------- ~/.ssh/config hosts ----------

function listHosts(configFile) {
	const seen = new Set();
	const hosts = [];
	const visited = new Set();

	const readOne = file => {
		file = expandHome(file);
		if (visited.has(file)) {
			return;
		}
		visited.add(file);
		let text;
		try {
			text = fs.readFileSync(file, 'utf8');
		} catch {
			return;
		}
		let current = null;
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.replace(/#.*/, '').trim();
			if (!line) {
				continue;
			}
			const m = /^(\S+)\s*=?\s*(.*)$/.exec(line);
			if (!m) {
				continue;
			}
			const key = m[1].toLowerCase();
			const value = m[2].trim();
			if (key === 'include') {
				for (const pattern of value.split(/\s+/)) {
					let p = expandHome(pattern);
					if (!path.isAbsolute(p)) {
						p = path.join(os.homedir(), '.ssh', p);
					}
					for (const f of globSimple(p)) {
						readOne(f);
					}
				}
			} else if (key === 'host') {
				current = null;
				for (const name of value.split(/\s+/)) {
					if (/[*?!]/.test(name) || seen.has(name)) {
						continue;
					}
					seen.add(name);
					current = current || { name, aliases: [], hostName: undefined, user: undefined };
					if (current.name !== name) {
						current.aliases.push(name);
					} else {
						hosts.push(current);
					}
				}
			} else if (key === 'match') {
				current = null;
			} else if (current && key === 'hostname') {
				current.hostName = value;
			} else if (current && key === 'user') {
				current.user = value;
			}
		}
	};

	readOne(configFile || '~/.ssh/config');
	return hosts;
}

/** Minimal glob: supports `*` in the last path segment only. */
function globSimple(p) {
	if (!/[*?]/.test(p)) {
		return [p];
	}
	const dir = path.dirname(p);
	const re = new RegExp('^' + path.basename(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
	try {
		return fs.readdirSync(dir).filter(f => re.test(f)).sort().map(f => path.join(dir, f));
	} catch {
		return [];
	}
}

/** Parses readdir output into [{name, type: 'd'|'f'|'o', link, stat?: {writable,size,mtime}}]. */
function parseReaddir(buf) {
	const out = [];
	for (const rec of buf.toString('utf8').split('\0')) {
		if (!rec) { continue; }
		if (rec.startsWith('S\t')) {
			// S \t w|r \t %y \t %Y \t size \t mtime \t name
			const parts = rec.split('\t');
			const name = parts.slice(6).join('\t');
			const y = parts[2];
			const Y = parts[3];
			const link = y === 'l';
			const t = link ? Y : y;
			const type = t === 'd' ? 'd' : t === 'f' ? 'f' : 'o';
			const e = { name, type, link };
			if (!link) { // a link's own size/mtime would differ from what stat() reports
				e.stat = { writable: parts[1] === 'w', size: Number(parts[4]) || 0, mtime: Math.floor(Number(parts[5]) || 0) };
			}
			out.push(e);
		} else {
			const tab = rec.indexOf('\t');
			const code = rec.slice(0, tab);
			out.push({ name: rec.slice(tab + 1), type: code[0] === 'd' ? 'd' : code[0] === 'f' ? 'f' : 'o', link: code[1] === 'l' });
		}
	}
	return out;
}

// ---------- "Add New SSH Host..." ----------

/** Splits a command line like a POSIX shell would (quotes and backslashes). */
function splitArgs(s) {
	const out = [];
	let cur = '', inArg = false, quote = null;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote) {
			if (ch === quote) { quote = null; } else if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[++i]; } else { cur += ch; }
		} else if (ch === '"' || ch === "'") { quote = ch; inArg = true; }
		else if (ch === '\\' && i + 1 < s.length) { cur += s[++i]; inArg = true; }
		else if (/\s/.test(ch)) { if (inArg) { out.push(cur); cur = ''; inArg = false; } }
		else { cur += ch; inArg = true; }
	}
	if (inArg) { out.push(cur); }
	return out;
}

const SSH_OPT_KEYS = {
	'-p': 'Port', '-i': 'IdentityFile', '-J': 'ProxyJump', '-l': 'User', '-F': null,
	'-L': 'LocalForward', '-R': 'RemoteForward', '-D': 'DynamicForward', '-b': 'BindAddress', '-c': 'Ciphers', '-m': 'MACs',
};
const SSH_FLAG_KEYS = { '-A': ['ForwardAgent', 'yes'], '-X': ['ForwardX11', 'yes'], '-Y': ['ForwardX11Trusted', 'yes'], '-C': ['Compression', 'yes'], '-4': ['AddressFamily', 'inet'], '-6': ['AddressFamily', 'inet6'] };

/**
 * Parses "ssh [options] [user@]host[:port]" (the "ssh" is optional) into a config entry:
 * { host, options: [[Key, Value], ...] }. Throws on input it cannot understand.
 */
function parseSshCommand(cmd) {
	const args = splitArgs(String(cmd).trim());
	if (args[0] === 'ssh' || /\/ssh$/.test(args[0] || '')) { args.shift(); }
	const options = [];
	let dest;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '-o') {
			const m = /^([^=\s]+)\s*[= ]\s*(.+)$/.exec(args[++i] || '');
			if (!m) { throw new Error(`Bad -o option: ${args[i] || ''}`); }
			options.push([m[1], m[2]]);
		} else if (a in SSH_OPT_KEYS) {
			const v = args[++i];
			if (v === undefined) { throw new Error(`${a} needs a value`); }
			if (SSH_OPT_KEYS[a]) { options.push([SSH_OPT_KEYS[a], v]); }
		} else if (/^-[pilJ]./.test(a)) { // -p2222, -ikey
			options.push([SSH_OPT_KEYS[a.slice(0, 2)], a.slice(2)]);
		} else if (/^-[A-Za-z0-9]+$/.test(a)) {
			for (const f of a.slice(1)) {
				const kv = SSH_FLAG_KEYS['-' + f];
				if (kv) { options.push(kv); }
			}
		} else if (!dest) {
			dest = a;
		} else {
			throw new Error('Remote commands are not supported here; enter only the connection part.');
		}
	}
	if (!dest) { throw new Error('No host given.'); }
	let m = /^ssh:\/\/(?:([^@]+)@)?([^:/]+)(?::(\d+))?\/?$/.exec(dest);
	let user, host, port;
	if (m) { [, user, host, port] = m; } else {
		m = /^(?:(.+)@)?([^@:]+|\[[^\]]+\])(?::(\d+))?$/.exec(dest);
		if (!m) { throw new Error(`Cannot read host "${dest}".`); }
		[, user, host, port] = m;
	}
	host = host.replace(/^\[|\]$/g, '');
	const entry = [['HostName', host]];
	if (user && !options.some(o => o[0] === 'User')) { entry.push(['User', user]); }
	if (port && !options.some(o => o[0] === 'Port')) { entry.push(['Port', port]); }
	return { host, options: [...entry, ...options] };
}

/** Text block to append to an ssh config file. */
function hostBlock(alias, options) {
	return `Host ${alias}\n` + options.map(([k, v]) => `  ${k} ${/\s/.test(v) ? `"${v}"` : v}`).join('\n') + '\n';
}

/** Appends a Host block to `file` (created with 0600 if missing), separated by a blank line. */
function appendHost(file, alias, options) {
	file = expandHome(file);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	let prev = '';
	try { prev = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
	const sep = !prev ? '' : prev.endsWith('\n\n') ? '' : prev.endsWith('\n') ? '\n' : '\n\n';
	fs.appendFileSync(file, sep + hostBlock(alias, options), { mode: 0o600 });
	return file;
}

module.exports = { E, SshError, Channel, parseReaddir, q, run, control, sshArgs, parseAuthority, scripts, listHosts, expandHome, splitArgs, parseSshCommand, hostBlock, appendHost };
