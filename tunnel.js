'use strict';
// Pure Node helpers (no `vscode` import): local port forwarding (ssh -L) over the shared
// ControlMaster, so a port on the host is reachable as localhost:<port> on this machine.

const cp = require('child_process');
const net = require('net');
const ssh = require('./ssh');

const READY = 'RSM-READY';

const validPort = n => Number.isInteger(n) && n > 0 && n < 65536;

/**
 * "3000" | "8080:3000" (local:remote) | "db:5432" | "8080:db:5432" -> { local?, host, port }.
 * `host` is resolved on the remote side; localhost = the host itself. undefined if malformed.
 */
function parseTarget(text) {
	const m = /^(?:(\d+):)?(?:([A-Za-z0-9][A-Za-z0-9._-]*):)?(\d+)$/.exec(String(text || '').trim());
	if (!m) { return undefined; }
	const local = m[1] ? Number(m[1]) : undefined;
	const port = Number(m[3]);
	if (!validPort(port) || (local !== undefined && !validPort(local))) { return undefined; }
	return { local, host: m[2] || 'localhost', port };
}

function connects(port, host) {
	return new Promise(resolve => {
		const s = net.connect({ port, host });
		const done = v => { s.destroy(); resolve(v); };
		s.setTimeout(500, () => done(false));
		s.once('connect', () => done(true));
		s.once('error', () => done(false));
	});
}

function binds(port) {
	return new Promise(resolve => {
		const s = net.createServer();
		s.once('error', () => resolve(false));
		s.listen({ port, host: '127.0.0.1' }, () => s.close(() => resolve(true)));
	});
}

/**
 * Can `port` be used here? Binding 127.0.0.1 is not enough: it succeeds next to a server on ::1
 * (Vite's default) or *, and the browser's "localhost" could then reach that one instead.
 */
async function isFree(port) {
	const [v4, v6] = await Promise.all([connects(port, '127.0.0.1'), connects(port, '::1')]);
	return !v4 && !v6 && binds(port);
}

/** `want` if it is free, else the next free port. Ports below 1024 need root here: start at +8000. */
async function freePort(want) {
	for (let p = want < 1024 ? want + 8000 : want, i = 0; i < 50 && p < 65536; i++, p++) {
		if (await isFree(p)) { return p; }
	}
	throw new Error(`No free local port near ${want}.`);
}

/** Remote script listing listening TCP sockets (Linux ss, else netstat). */
const LISTEN_SCRIPT = '{ ss -ltn 2>/dev/null || netstat -an -p tcp 2>/dev/null || netstat -ltn 2>/dev/null; } || true';

/** Listening ports, ascending, from `ss -ltn` or `netstat` output (Linux and BSD/macOS). */
function parsePorts(text) {
	const ports = new Set();
	for (const line of String(text).split('\n')) {
		if (!/\bLISTEN\b/.test(line)) { continue; }
		// The local address is the first column that ends in :port (ss, Linux) or .port (BSD).
		const col = line.trim().split(/\s+/).find(c => /[:.]\d+$/.test(c) && /[:*]|\.\d+\.|localhost/.test(c));
		const n = col && Number(/(\d+)$/.exec(col)[1]);
		if (n && validPort(n)) { ports.add(n); }
	}
	return [...ports].sort((a, b) => a - b);
}

class Tunnel {
	/** @param {{authority: string, host: string, port: number, local: number}} spec */
	constructor(spec, onChange) {
		Object.assign(this, spec);
		this.state = 'stopped'; // stopped | starting | running
		this.error = '';
		this.onChange = onChange || (() => { });
	}
	get spec() { return `127.0.0.1:${this.local}:${this.host}:${this.port}`; }
	get url() { return `http://localhost:${this.local}`; }
	get target() { return this.host === 'localhost' ? `${this.authority}:${this.port}` : `${this.host}:${this.port} via ${this.authority}`; }

	_set(state, error) { this.state = state; this.error = error || ''; this.onChange(this); }

	/** Resolves when the port is forwarded. The host must be reachable without a prompt. */
	start(opts) {
		if (this.state !== 'stopped') { return Promise.resolve(); }
		this._set('starting');
		this.opts = opts;
		// The remote command lives as long as our end of its stdin: if the editor dies, so does ssh.
		const args = ['-o', 'ExitOnForwardFailure=yes', '-L', this.spec, ...ssh.sshArgs(opts, this.authority, false), `echo ${READY}; exec cat >/dev/null`];
		return new Promise((resolve, reject) => {
			const child = this.child = cp.spawn(opts.sshPath || 'ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
			let out = ''; let err = ''; let ended = false;
			const timer = setTimeout(() => { err = 'timed out'; child.kill(); }, ((opts.connectTimeout || 15) + 10) * 1000);
			const end = msg => {
				if (ended) { return; }
				ended = true;
				clearTimeout(timer);
				if (this.child !== child) { reject(new Error('stopped')); return; } // stop() was called
				this.child = undefined;
				const text = (err.trim().split('\n').pop() || msg).trim();
				this._cancel().then(() => { this._set('stopped', text); reject(new Error(text)); });
			};
			child.stdin.on('error', () => { /* the exit handler reports it */ });
			child.stderr.on('data', d => { err = (err + d).slice(-4000); });
			child.stdout.on('data', d => {
				if (this.state !== 'starting' || this.child !== child) { return; }
				out += d;
				if (out.includes(READY)) { clearTimeout(timer); err = ''; this._set('running'); resolve(); }
			});
			child.on('error', e => end(`Cannot run ssh: ${e.message}`));
			child.on('exit', () => end('connection closed'));
		});
	}

	/** The ControlMaster keeps a forward after its client exits, so it must be cancelled there. */
	_cancel() {
		return new Promise(resolve => {
			cp.execFile(this.opts.sshPath || 'ssh', ['-O', 'cancel', '-L', this.spec, ...ssh.sshArgs(this.opts, this.authority, false)], { timeout: 5000 }, () => resolve());
		});
	}

	async stop() {
		const child = this.child;
		if (!child) { return; }
		this.child = undefined;
		child.kill();
		await this._cancel();
		this._set('stopped');
	}
}

module.exports = { Tunnel, parseTarget, isFree, freePort, parsePorts, LISTEN_SCRIPT };
