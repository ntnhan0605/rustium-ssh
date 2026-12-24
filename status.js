'use strict';
// "SSH: Show Status": one page with this machine (tools, mounts, sync), every host and the tunnels.

const cp = require('child_process');
const os = require('os');
const vscode = require('vscode');
const mnt = require('./mount');
const syncer = require('./sync');
const { parsePorts, LISTEN_SCRIPT } = require('./tunnel');

const REFRESH_MS = 5000;
const REPLY_MS = 8000;
const SEP = '--RSM--';
const INFO_SCRIPT = `uname -sr; echo ${SEP}; uptime; echo ${SEP}; df -Pk "$HOME" | tail -1; echo ${SEP}; ${LISTEN_SCRIPT}`;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** KiB from `df -Pk` as a short size (-h is ignored next to -P on macOS). */
function size(kib) {
	const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
	let n = Number(kib) || 0; let i = 0;
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
	return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

function parseInfo(text) {
	const [system, uptime, df, listen] = String(text).split(SEP).map(s => s.trim());
	const d = (df || '').split(/\s+/);
	const load = /load averages?:\s*([\d.,]+)/.exec(uptime || '');
	return {
		system: system || '',
		load: load ? load[1].replace(/,$/, '') : '',
		disk: d.length >= 5 ? `${size(d[3])} free (${d[4]} used)` : '',
		ports: parsePorts(listen || ''),
	};
}

const dot = kind => `<span class="dot ${kind}"></span>`;
const btn = (cmd, label, data = {}) => `<button data-cmd="${cmd}" ${Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${esc(label)}</button>`;
const row = (...cells) => `<tr>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
const table = (head, rows, empty) => rows.length
	? `<table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`
	: `<p class="muted">${empty}</p>`;

/** The page body for a snapshot from StatusPanel.collect(). */
function render(s) {
	const tool = (name, p, need) => row(p ? dot('ok') + 'Installed' : dot('off') + 'Not installed', esc(name), p ? `<code>${esc(p)}</code>` : esc(need));
	const hosts = s.hosts.map(h => {
		const state = !h.connected ? dot('off') + 'Not connected'
			: h.error ? dot('bad') + 'Not responding'
				: h.latency === undefined ? dot('warn') + 'Checking' : dot('ok') + 'Connected';
		const info = h.error ? esc(h.error) : h.info ? [h.info.system, h.info.load && `load ${h.info.load}`, h.info.disk].filter(Boolean).map(esc).join('<br>') : '';
		const acts = h.connected
			? btn('forward', 'Forward Port', { host: h.name }) + btn('terminal', 'Terminal', { host: h.name }) + btn('disconnect', 'Disconnect', { host: h.name })
			: btn('connect', 'Connect', { host: h.name });
		return row(state, `<strong>${esc(h.name)}</strong><br><span class="muted">${esc(h.target)}</span>`, h.latency === undefined ? '' : `${h.latency} ms`, info, acts);
	});
	const folders = s.folders.map(f => row(dot(f.kind) + esc(f.state), `<strong>${esc(f.name)}</strong><br><span class="muted">${esc(f.remote)}</span>`, `<code>${esc(f.local)}</code>`));
	const tunnels = s.tunnels.map(t => {
		const state = t.state === 'running' ? (t.listening === false ? dot('warn') + 'Open, but nothing listens on the host port' : dot('ok') + 'Open')
			: t.state === 'starting' ? dot('warn') + 'Starting' : dot(t.error ? 'bad' : 'off') + (t.error ? `Failed: ${esc(t.error)}` : 'Stopped');
		const acts = t.state === 'running' ? btn('open', 'Open in Browser', { id: t.id }) + btn('stop', 'Stop', { id: t.id }) : t.state === 'stopped' ? btn('start', 'Start', { id: t.id }) : '';
		return row(state, `<code>localhost:${t.local}</code>`, esc(t.target), acts);
	});
	return `<header><h1>SSH Status</h1><span class="muted">Updated ${esc(s.time)}</span>${btn('refresh', 'Refresh')}${btn('log', 'Show Log')}</header>
<h2>Remote hosts</h2>${table(['Status', 'Host', 'Latency', 'System', ''], hosts, 'No hosts yet. Add one from the SSH view.')}
<h2>Tunnels</h2>${table(['Status', 'Local', 'Remote', ''], tunnels, 'No tunnels. Connect to a host, then choose Forward Port.')}
<h2>Local folders</h2>${table(['Status', 'Folder', 'Local path'], folders, 'No saved folders.')}
<h2>This machine</h2>${table(['Status', 'Tool', 'Path'], [
		row(s.local.ssh ? dot('ok') + 'Installed' : dot('bad') + 'Not found', 'OpenSSH', esc(s.local.ssh)),
		tool('Mutagen', s.local.mutagen, 'needed for sync mode'),
		tool('sshfs', s.local.sshfs, 'needed for mount mode')], '')}
<p class="muted">${esc(s.local.name)}, folders open as <strong>${esc(s.local.mode)}</strong> ${btn('mode', 'Change')}</p>`;
}

const page = nonce => `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>SSH Status</title>
<style nonce="${nonce}">
body { padding: 8px 24px 32px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
#root { max-width: 1100px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
h1 { font-size: 1.6em; font-weight: 600; margin: 12px 0; } h2 { font-size: 1.15em; font-weight: 600; margin: 28px 0 8px; }
table { width: 100%; border-collapse: collapse; }
th { text-align: left; font-weight: 600; color: var(--vscode-descriptionForeground); }
th, td { padding: 8px 12px 8px 0; vertical-align: top; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); overflow-wrap: anywhere; }
td:first-child { min-width: 120px; } td:last-child { text-align: left; }
code { font-family: var(--vscode-editor-font-family); } .muted { color: var(--vscode-descriptionForeground); }
button { margin: 0 6px 4px 0; padding: 3px 10px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; cursor: pointer; font: inherit; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button:hover { background: var(--vscode-button-secondaryHoverBackground); } button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
.dot { display: inline-block; width: 8px; height: 8px; margin-right: 8px; border-radius: 50%; }
.ok { background: var(--vscode-charts-green); } .warn { background: var(--vscode-charts-yellow); } .bad { background: var(--vscode-charts-red); } .off { background: transparent; box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); }
</style></head><body><div id="root"><p class="muted">Checking connections...</p></div>
<script nonce="${nonce}">
const api = acquireVsCodeApi(), root = document.getElementById('root');
const key = b => [b.dataset.cmd, b.dataset.host, b.dataset.id].join('|');
root.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { api.postMessage({ ...b.dataset }); } });
window.addEventListener('message', e => {
	const a = document.activeElement, k = document.hasFocus() && a && a.tagName === 'BUTTON' ? key(a) : undefined;
	root.innerHTML = e.data.html;
	if (k) { const b = [...root.querySelectorAll('button')].find(x => key(x) === k); if (b) { b.focus(); } }
});
api.postMessage({ cmd: 'refresh' });
</script></body></html>`;

function exec(file, args, timeout) {
	return new Promise(resolve => cp.execFile(file, args, { timeout }, (err, out, stderr) => resolve({ ok: !err, text: String(out || '') + String(stderr || '') })));
}

class StatusPanel {
	/** @param deps {opts, folderMode, hosts, isAlive, run, folders, tunnels, ensureConnected} */
	constructor(deps) { this.deps = deps; this.probes = new Map(); }

	show() {
		if (this.panel) { this.panel.reveal(); return; }
		const panel = this.panel = vscode.window.createWebviewPanel('rustiumSsh.status', 'SSH Status', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
		panel.iconPath = new vscode.ThemeIcon('pulse');
		panel.webview.onDidReceiveMessage(m => this.onMessage(m));
		panel.onDidChangeViewState(() => { if (panel.visible) { this.refresh(); } });
		panel.onDidDispose(() => { clearTimeout(this.timer); this.panel = undefined; });
		panel.webview.html = page(require('crypto').randomBytes(16).toString('hex'));
	}

	async onMessage(m) {
		const run = (id, arg) => vscode.commands.executeCommand(id, arg);
		const tunnel = this.deps.tunnels.list[Number(m.id)];
		switch (m.cmd) {
			case 'refresh': break;
			case 'log': return run('rustiumSsh.showLog');
			case 'mode': await run('rustiumSsh.chooseMode'); break;
			case 'connect': await this.deps.ensureConnected(m.host); break;
			case 'terminal': return run('rustiumSsh.openTerminal', m.host);
			case 'disconnect': await run('rustiumSsh.disconnect', m.host); break;
			case 'forward': run('rustiumSsh.tunnel.add', m.host); return;
			case 'open': case 'stop': case 'start':
				if (tunnel) { await run(`rustiumSsh.tunnel.${m.cmd}`, tunnel); }
				break;
			default: return;
		}
		return this.refresh();
	}

	/** Redraws now, then every few seconds while the page is visible. One refresh at a time. */
	async refresh() {
		clearTimeout(this.timer);
		if (this.busy) { this.again = true; return; }
		this.busy = true;
		try {
			do {
				this.again = false;
				const html = render(await this.collect());
				if (this.panel) { this.panel.webview.postMessage({ html }); }
			} while (this.again && this.panel);
		} catch (e) {
			this.deps.log(`status: ${e.message}`);
		} finally { this.busy = false; }
		clearTimeout(this.timer);
		if (this.panel && this.panel.visible) { this.timer = setTimeout(() => this.refresh(), REFRESH_MS); }
	}

	async host(h) {
		const r = { name: h.name, target: (h.user ? h.user + '@' : '') + (h.hostName || ''), connected: await this.deps.isAlive(h.name) };
		if (!r.connected) { return r; }
		const probe = async () => {
			await this.deps.run(h.name, ':'); // warms the shell up, so that latency is one round trip
			const t = Date.now();
			await this.deps.run(h.name, ':');
			const latency = Date.now() - t;
			return { latency, info: parseInfo(await this.deps.run(h.name, INFO_SCRIPT)) };
		};
		// Never pile up requests on a host that hangs: wait for the previous probe instead.
		let p = this.probes.get(h.name);
		if (!p) {
			p = probe().finally(() => this.probes.delete(h.name));
			p.catch(() => undefined);
			this.probes.set(h.name, p);
		}
		try {
			const v = await mnt.withTimeout(p, REPLY_MS, undefined);
			return v ? { ...r, ...v } : { ...r, error: `no reply in ${REPLY_MS / 1000} s` };
		} catch (e) { return { ...r, error: String(e.message).split('\n').pop() }; }
	}

	async folder(o, mounted, { authority, folder }) {
		const base = { name: folder.name, remote: `${authority}:${folder.path}` };
		const mp = mnt.mountPoint(o, authority, folder.path);
		if (mounted.has(mp)) { return { ...base, local: mp, kind: 'ok', state: 'Mounted' }; }
		if (syncer.findMutagen(o)) {
			const list = await syncer.sessions(o, authority, folder.path).catch(() => []);
			if (list.length) {
				const local = syncer.syncPoint(o, authority, folder.path);
				const conflicts = list.reduce((n, s) => n + s.conflicts, 0);
				if (conflicts) { return { ...base, local, kind: 'warn', state: `${conflicts} sync conflict(s)` }; }
				if (list.some(s => s.paused)) { return { ...base, local, kind: 'off', state: 'Sync paused' }; }
				if (list.some(s => s.lastError || !s.alphaConnected || !s.betaConnected)) { return { ...base, local, kind: 'bad', state: 'Sync problem' }; }
				return { ...base, local, kind: 'ok', state: list.every(s => /^watching|^waiting/i.test(s.status || '')) ? 'Synced' : 'Syncing' };
			}
		}
		return { ...base, local: '', kind: 'off', state: 'Not open' };
	}

	async collect() {
		const o = this.deps.opts();
		const [ver, mounted, hosts] = await Promise.all([exec(o.sshPath, ['-V'], 5000), mnt.mountedSet(), Promise.all(this.deps.hosts().map(h => this.host(h)))]);
		const folders = await Promise.all(this.deps.folders().map(e => this.folder(o, mounted, e)));
		const ports = new Map(hosts.filter(h => h.info).map(h => [h.name, h.info.ports]));
		return {
			time: new Date().toLocaleTimeString(), hosts, folders,
			tunnels: this.deps.tunnels.list.map((t, id) => {
				const p = t.host === 'localhost' ? ports.get(t.authority) : undefined;
				return { id, state: t.state, error: t.error, local: t.local, target: t.target, listening: p && p.length ? p.includes(t.port) : undefined };
			}),
			local: { name: os.hostname(), ssh: ver.ok ? ver.text.trim() : '', mutagen: syncer.findMutagen(o), sshfs: mnt.findSshfs(o), mode: this.deps.folderMode(o) },
		};
	}

	dispose() { clearTimeout(this.timer); if (this.panel) { this.panel.dispose(); } }
}

module.exports = { StatusPanel, render, parseInfo, esc };
