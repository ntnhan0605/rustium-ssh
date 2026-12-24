// Usage: node test/tunnel.test.js [host...]   (offline checks; with hosts, also real tunnels to a
// throwaway HTTP server started there with python3. Extra ssh arguments via RSM_EXTRA, space-separated)
const Module = require('module');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const http = require('http'); const net = require('net');
const ssh = require('../ssh'); const T = require('../tunnel'); const { render, parseInfo, StatusPanel } = require('../status');
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const get = port => new Promise(res => { http.get({ port, host: '127.0.0.1', timeout: 3000, agent: false }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(b)); }).on('error', () => res(undefined)); });
const listen = (port, host) => new Promise(res => { const s = net.createServer().listen({ port, host }, () => res(s)); });

ok(eq(T.parseTarget('3000'), { host: 'localhost', port: 3000 }), 'port');
ok(eq(T.parseTarget('8080:3000'), { local: 8080, host: 'localhost', port: 3000 }), 'local:remote');
ok(eq(T.parseTarget('db:5432'), { host: 'db', port: 5432 }) && eq(T.parseTarget('8080:10.0.0.7:80'), { local: 8080, host: '10.0.0.7', port: 80 }), 'another machine behind the host');
ok(['', 'abc', '0', '70000', '99999:80', '-oProxyCommand=x:80', 'a b:80', '1:2:3:4'].every(s => T.parseTarget(s) === undefined), 'bad input rejected');
ok(eq(T.parsePorts('State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 4096 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 128 [::]:22 [::]:*\nLISTEN 0 511 *:8080 *:*\n'), [22, 3000, 8080]), 'ss output');
ok(eq(T.parsePorts('tcp4  0  0  127.0.0.1.3000  *.*  LISTEN\ntcp46 0 0 *.8080 *.* LISTEN\ntcp6 0 0 ::1.5173 *.* LISTEN\ntcp4 0 0 10.0.0.2.50000 1.1.1.1.443 ESTABLISHED\n'), [3000, 5173, 8080]), 'BSD netstat output');
ok(eq(T.parsePorts('tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN\ntcp6 0 0 :::80 :::* LISTEN\n'), [22, 80]), 'Linux netstat output');
const i = parseInfo('Linux 6.8\n--RSM--\n 10:00 up 3 days, load average: 0.52, 0.40, 0.30\n--RSM--\n/dev/sda1 52428800 20971520 29360128 42% /home\n--RSM--\nLISTEN 0 1 *:3000 *:*');
ok(eq(i, { system: 'Linux 6.8', load: '0.52', disk: '28 GB free (42% used)', ports: [3000] }), 'host info');
const evil = '<img src=x onerror=1>"';
const html = render({ time: 'now', hosts: [{ name: evil, target: evil, connected: true, error: evil }], folders: [{ name: evil, remote: evil, local: evil, state: evil, kind: 'ok' }], tunnels: [{ id: 0, state: 'stopped', error: evil, local: 1, target: evil }], local: { name: evil, mode: 'auto' } });
ok(!html.includes('<img') && !html.includes('onerror=1>"'), 'status page escapes names, paths and errors');

(async () => {
  const mo = { mountRoot: '/m', mutagenPath: '/nonexistent/m' }; const e = { authority: 'box', folder: { name: 'prod', path: '/srv/app' } };
  const mp = require('../mount').mountPoint(mo, 'box', '/srv/app'); const panel = new StatusPanel({});
  ok((await panel.folder(mo, new Set([mp]), e)).state === 'Mounted' && (await panel.folder(mo, new Set(), e)).state === 'Not open', 'folder state follows the mount table');
  for (const h of ['127.0.0.1', '::1']) {
    const s = await listen(0, h); const p = s.address().port;
    ok(!(await T.isFree(p)) && (await T.freePort(p)) > p, `port used on ${h} is skipped`);
    s.close();
  }
  ok((await T.freePort(80)) >= 8080, 'privileged ports move up');

  const o = { sshPath: 'ssh', controlPersist: '1m', connectTimeout: 10, extraArgs: (process.env.RSM_EXTRA || '').split(' ').filter(Boolean) };
  for (const host of process.argv.slice(2)) {
    const server = 'import http.server as h,sys\nclass H(h.BaseHTTPRequestHandler):\n def do_GET(s):\n  s.send_response(200);s.end_headers();s.wfile.write(b"remote-app")\n def log_message(s,*a):pass\nv=h.HTTPServer(("127.0.0.1",0),H);print(v.server_port,flush=True)\nimport threading;threading.Thread(target=v.serve_forever,daemon=True).start();sys.stdin.read()';
    await ssh.run(o, host, ':');
    const app = require('child_process').spawn('ssh', [...ssh.sshArgs(o, host, false), `python3 -c ${ssh.q(server)}`]);
    const port = Number(await new Promise(r => app.stdout.once('data', r)));
    ok(T.parsePorts((await ssh.run(o, host, T.LISTEN_SCRIPT)).toString()).includes(port), `${host}: the app's port is detected`);
    const states = []; const t = new T.Tunnel({ authority: host, host: 'localhost', port, local: await T.freePort(39000) }, x => states.push(x.state));
    await t.start(o); ok(await get(t.local) === 'remote-app', `${host}: app on the host answers on localhost:${t.local}`);
    await t.stop(); ok(await get(t.local) === undefined && eq(states, ['starting', 'running', 'stopped']), `${host}: stop closes the port`);
    await t.start(o); ok(await get(t.local) === 'remote-app', `${host}: restarts on the same port`);
    const taken = new T.Tunnel({ authority: host, host: 'localhost', port: port + 1, local: t.local });
    ok(await taken.start(o).then(() => false, e => !!e.message) && taken.state === 'stopped' && await get(t.local) === 'remote-app', `${host}: a taken local port fails and leaves the first tunnel alone (${taken.error})`);
    await ssh.control(o, host, 'exit'); await new Promise(r => setTimeout(r, 1500));
    ok(t.state === 'stopped' && t.error && await get(t.local) === undefined, `${host}: lost connection is reported (${t.error})`);
    app.kill();
  }
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
