'use strict';
// Tunnels view and commands: forward a port of an SSH host to this machine.

const vscode = require('vscode');
const { Tunnel, parseTarget, isFree, freePort, parsePorts, LISTEN_SCRIPT } = require('./tunnel');

const KEY = 'rustiumSsh.tunnels';

class Tunnels {
	/** @param {vscode.Memento} state workspaceState: each window keeps its own list */
	constructor(state, deps) {
		this.state = state;
		this.deps = deps;
		this._emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this._emitter.event;
		this.list = (state.get(KEY) || []).map(s => this._make(s));
	}

	_make(spec) {
		let was = 'stopped';
		return new Tunnel(spec, t => {
			this.deps.log(`[${t.authority}] tunnel ${t.spec}: ${t.state}${t.error ? ` (${t.error})` : ''}`);
			this._emitter.fire();
			if (was === 'running' && t.error) { this._dropped(t); }
			was = t.state;
		});
	}

	async _save() {
		await this.state.update(KEY, this.list.map(({ authority, host, port, local }) => ({ authority, host, port, local })));
		this._emitter.fire();
	}

	getChildren(el) { return el ? [] : this.list; }

	getTreeItem(t) {
		const on = t.state === 'running';
		const item = new vscode.TreeItem(`localhost:${t.local}`, vscode.TreeItemCollapsibleState.None);
		item.description = `→ ${t.target}${t.state === 'starting' ? ' (starting)' : on ? '' : t.error ? ' (failed)' : ' (stopped)'}`;
		item.tooltip = `${t.url}\n→ ${t.target}\n${t.error || t.state}`;
		item.contextValue = on ? 'tunnel running' : t.state === 'starting' ? 'tunnel starting' : 'tunnel stopped';
		item.iconPath = new vscode.ThemeIcon(on ? 'radio-tower' : t.error ? 'warning' : 'circle-slash', on ? new vscode.ThemeColor('charts.green') : undefined);
		return item;
	}

	async start(t) {
		if ((await this.deps.ensureConnected(t.authority)) === undefined) { return false; }
		if (!(await isFree(t.local))) {
			const local = await freePort(t.local);
			vscode.window.showInformationMessage(`SSH: local port ${t.local} is in use, using ${local} instead.`);
			t.local = local;
			await this._save();
		}
		try {
			await t.start(this.deps.opts());
		} catch (e) {
			if (e.message !== 'stopped') { vscode.window.showErrorMessage(`SSH: cannot forward ${t.target}: ${e.message}`); }
			return false;
		}
		return true;
	}

	/** Tells the user when a running tunnel closed by itself. */
	async _dropped(t) {
		const c = await vscode.window.showWarningMessage(`SSH: the tunnel localhost:${t.local} → ${t.target} closed (${t.error}).`, 'Restart');
		if (c && this.list.includes(t)) { this.start(t); }
	}

	async add(arg) {
		const authority = this.deps.hostFromArg(arg) || await this.deps.pickHost('Forward a port from which host?');
		if (!authority) { return; }
		if ((await this.deps.ensureConnected(authority)) === undefined) { return; }
		let ports = [];
		try { ports = parsePorts(await this.deps.run(authority, LISTEN_SCRIPT)); } catch { /* the port can still be typed */ }
		const target = await this._pickTarget(authority, ports);
		if (!target) { return; }
		const same = this.list.find(t => t.authority === authority && t.host === target.host && t.port === target.port && (!target.local || t.local === target.local));
		const t = same || this._make({ authority, host: target.host, port: target.port, local: target.local || await freePort(target.port) });
		if (!same) { this.list.push(t); await this._save(); }
		if (t.state !== 'running' && !(await this.start(t))) { return; }
		const c = await vscode.window.showInformationMessage(`SSH: ${t.target} is available at ${t.url}`, 'Open in Browser', 'Copy Address');
		if (c === 'Open in Browser') { this.open(t); }
		if (c === 'Copy Address') { this.copy(t); }
	}

	/** Quick pick of the host's listening ports that also accepts a typed port. */
	_pickTarget(authority, ports) {
		return new Promise(resolve => {
			const qp = vscode.window.createQuickPick();
			const base = ports.map(p => ({ label: String(p), description: `listening on ${authority}`, target: { host: 'localhost', port: p } }));
			qp.title = `Forward a Port from ${authority}`;
			qp.placeholder = 'Port on the host: 3000, 8080:3000 (local:remote) or db:5432';
			qp.ignoreFocusOut = true; // looking the port up in another window must not close it
			qp.items = base;
			qp.onDidChangeValue(v => {
				const target = parseTarget(v);
				const known = target && !target.local && target.host === 'localhost' && ports.includes(target.port);
				qp.items = target && !known ? [{ label: v.trim(), description: `forward ${target.host}:${target.port}`, target, alwaysShow: true }, ...base] : base;
			});
			qp.onDidAccept(() => { const i = qp.selectedItems[0]; if (i) { resolve(i.target); qp.hide(); } });
			qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
			qp.show();
		});
	}

	open(t) { return vscode.env.openExternal(vscode.Uri.parse(t.url)); }
	copy(t) { return vscode.env.clipboard.writeText(t.url); }
	async remove(t) { await t.stop(); this.list = this.list.filter(x => x !== t); await this._save(); }
	/** Closes the tunnels of a host (all hosts if omitted); they stay listed. */
	stopAll(authority) { return Promise.all(this.list.filter(t => !authority || t.authority === authority).map(t => t.stop())); }

	async pick(arg, state) {
		if (arg instanceof Tunnel) { return arg; }
		const c = this.list.filter(t => !state || t.state === state);
		if (!c.length) { vscode.window.showInformationMessage('SSH: no such tunnel.'); return undefined; }
		const p = await vscode.window.showQuickPick(c.map(t => ({ label: `localhost:${t.local}`, description: `→ ${t.target}`, t })));
		return p && p.t;
	}

	register(context) {
		const reg = (id, state, fn) => vscode.commands.registerCommand(`rustiumSsh.tunnel.${id}`, async arg => { const t = await this.pick(arg, state); if (t) { return fn(t); } });
		context.subscriptions.push(
			vscode.window.registerTreeDataProvider('rustiumSsh.tunnels', this),
			vscode.commands.registerCommand('rustiumSsh.tunnel.add', arg => this.add(arg)),
			reg('start', 'stopped', t => this.start(t)),
			reg('stop', 'running', t => t.stop()),
			reg('open', 'running', t => this.open(t)),
			reg('copy', undefined, t => this.copy(t)),
			reg('remove', undefined, t => this.remove(t)),
		);
	}
}

module.exports = { Tunnels };
