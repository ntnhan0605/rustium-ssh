// Usage: node test/mount.test.js   (no SSH or sshfs needed)
const Module = require('module'); const mock = require('./mock-vscode');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const os = require('os'); const path = require('path'); const fs = require('fs');
const ssh = require('../ssh'); const mnt = require('../mount');
const t = require('../extension')._test;
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- Add New SSH Host parsing
let r = ssh.parseSshCommand('ssh hello@example.com -A');
ok(r.host === 'example.com' && eq(r.options, [['HostName', 'example.com'], ['User', 'hello'], ['ForwardAgent', 'yes']]), 'ssh user@host -A');
r = ssh.parseSshCommand('ssh -p 2222 -i "~/.ssh/my key" -J bastion root@10.0.0.5');
ok(eq(r.options, [['HostName', '10.0.0.5'], ['User', 'root'], ['Port', '2222'], ['IdentityFile', '~/.ssh/my key'], ['ProxyJump', 'bastion']]), 'port, quoted identity, jump');
r = ssh.parseSshCommand('deploy@box:2200');
ok(eq(r.options, [['HostName', 'box'], ['User', 'deploy'], ['Port', '2200']]), 'user@host:port without "ssh"');
r = ssh.parseSshCommand('ssh -o StrictHostKeyChecking=no -p2201 ssh://u@h.io');
ok(eq(r.options, [['HostName', 'h.io'], ['User', 'u'], ['StrictHostKeyChecking', 'no'], ['Port', '2201']]), '-o, -pNNNN, ssh:// url');
let threw = false; try { ssh.parseSshCommand('ssh host ls -la'); } catch { threw = true; }
ok(threw, 'remote command rejected');
ok(ssh.hostBlock('web', [['HostName', 'h'], ['IdentityFile', '~/a b']]) === 'Host web\n  HostName h\n  IdentityFile "~/a b"\n', 'host block');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-'));
const cfg = path.join(tmp, 'config');
fs.writeFileSync(cfg, 'Host a\n  HostName a.io');
ssh.appendHost(cfg, 'b', [['HostName', 'b.io']]);
ok(fs.readFileSync(cfg, 'utf8') === 'Host a\n  HostName a.io\n\nHost b\n  HostName b.io\n', 'append keeps a blank line between hosts');
ok(ssh.listHosts(cfg).map(h => h.name).join() === 'a,b', 'appended host is listed');

// --- mount points
const o = {};
const mp = mnt.mountPoint(o, 'user@box:22', '/srv/my app');
ok(mp.startsWith(path.join(os.homedir(), '.rustium-ssh', 'mnt', 'user@box_22') + path.sep) && path.basename(mp) === 'my_app', 'mount point: ' + mp);
ok(mnt.mountPoint(o, 'box', '/srv/app') !== mnt.mountPoint(o, 'box', '/opt/app'), 'same basename, different mount points');
ok(path.basename(mnt.mountPoint(o, 'box', '/')) === 'root', 'root folder');
ok(mnt.isInside('/m/a/b', '/m/a') && mnt.isInside('/m/a', '/m/a') && !mnt.isInside('/m/ab', '/m/a'), 'isInside');
const args = mnt.sshfsArgs({ connectTimeout: 9, sshfsOptions: ['cache=yes'] }, 'u@h:2222', '/srv', '/mnt/x', 'prod');
ok(args[0] === 'u@h:/srv' && args[1] === '/mnt/x' && args.includes('-p') && args.at(-1) === '2222', 'sshfs dest + port');
ok(/BatchMode=yes/.test(args[3]) && /ControlPath=.*rsm-%C/.test(args[3]) && /ConnectTimeout=9/.test(args[3]) && args.includes('cache=yes'), 'sshfs reuses ControlMaster + extra options');
ok(/cache_dir_timeout=60/.test(args[3]) && /cache_stat_timeout=30/.test(args[3]) && /Compression=yes/.test(args[3]), 'sshfs cache + compression defaults');
ok(args.indexOf('cache=yes') > 3, 'user sshfsOptions come after the defaults (so they override)');
const argsOn = platform => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  try { return mnt.sshfsArgs({}, 'h', '/srv', '/mnt/x', 'prod')[3].split(','); } finally { Object.defineProperty(process, 'platform', real); }
};
ok(argsOn('darwin').includes('noappledouble'), 'macOS: noappledouble passed to sshfs');
ok(!argsOn('linux').includes('noappledouble'), 'Linux: noappledouble (unknown to its FUSE) is not passed');
const table = 'map auto_home on /System/Volumes/Data/home (autofs, automounted)\nfuse-t:/box on /Users/x/.rustium-ssh/mnt/box/ab12/my app (nfs, nodev, nosuid, mounted by x)\n/dev/sda1 on /data type ext4 (rw)\n';
const set = mnt.parseMountTable(table);
ok(set.has('/Users/x/.rustium-ssh/mnt/box/ab12/my app') && set.has('/data'), 'mount table (macOS + Linux, spaces in path)');

// --- mounted path -> remote environment
const state = { d: {}, get(k, def) { return this.d[k] ?? def; }, async update(k, v) { this.d[k] = JSON.parse(JSON.stringify(v)); } };
(async () => {
  if (process.platform === 'darwin') {
    // Fake NFS servers: one that knows --noappledouble, one that does not.
    const saved = process.env.FUSE_NFSSRV_PATH; delete process.env.FUSE_NFSSRV_PATH;
    const fake = (name, help) => { const p = path.join(tmp, name); fs.writeFileSync(p, `#!/bin/sh\n[ "$1" = --help ] && { echo "${help}" >&2; exit 2; }\nprintf '%s|' "$@"\n`, { mode: 0o755 }); return p; };
    const bin = path.join(tmp, 'bin');
    const env = await mnt.nfsServerEnv(fake("new it's", '--noappledouble  prevent'), bin);
    const out = env && require('child_process').execFileSync(env.FUSE_NFSSRV_PATH, ['--volname', 'my app', '/mnt/x'], { encoding: 'utf8' });
    ok(out === '--noappledouble|--volname|my app|/mnt/x|', 'FUSE-T server wrapper adds --noappledouble and keeps the arguments');
    ok(await mnt.nfsServerEnv(fake('old', '--volname'), bin) === undefined, 'FUSE-T server without the flag: no wrapper');
    ok(await mnt.nfsServerEnv(path.join(tmp, 'missing'), bin) === undefined, 'no FUSE-T server: no wrapper');
    process.env.FUSE_NFSSRV_PATH = '/custom';
    ok(await mnt.nfsServerEnv(fake('new', '--noappledouble'), bin) === undefined, 'own FUSE_NFSSRV_PATH is respected');
    if (saved === undefined) { delete process.env.FUSE_NFSSRV_PATH; } else { process.env.FUSE_NFSSRV_PATH = saved; }
  }
  const f = new t.Folders(state); t.setFolders(f);
  await f.remember('box', '/srv/app', 'prod');
  await f.remember('box', '/srv/app/sub', 'sub');
  const root = mnt.mountPoint({}, 'box', '/srv/app');
  ok(eq(t.toRemote(mock.Uri.file(path.join(root, 'src', 'x.js'))), { authority: 'box', path: '/srv/app/src/x.js' }), 'local file -> remote path');
  const sroot = require('../sync').syncPoint({}, 'box', '/srv/app');
  ok(sroot !== root && sroot.includes(path.join('.rustium-ssh', 'sync')), 'sync copy lives apart from the mount: ' + sroot);
  ok(eq(t.toRemote(mock.Uri.file(path.join(sroot, 'src', 'x.js'))), { authority: 'box', path: '/srv/app/src/x.js' }), 'synced local file -> remote path');
  ok(f.byLocalPath(path.join(sroot, 'a')).kind === 'sync' && f.byLocalPath(path.join(root, 'a')).kind === 'mount', 'byLocalPath tells sync from mount');
  mock.__config.mountMode = 'mount'; ok(t.folderMode() === 'mount', 'mountMode=mount');
  mock.__config.mountMode = 'auto'; ok(t.folderMode() === (require('../sync').findMutagen({}) ? 'sync' : require('../mount').findSshfs({}) ? 'mount' : 'virtual'), 'auto prefers mutagen > sshfs > virtual');
  delete mock.__config.mountMode;
  ok(t.envFor(mock.Uri.file(path.join(root, 'src'))).label === 'prod', 'local file -> environment');
  ok(t.envFor(mock.Uri.file(mnt.mountPoint({}, 'box', '/srv/app/sub'))).label === 'sub', 'nested saved folder mounted on its own');
  ok(t.toRemote(mock.Uri.file('/Users/x/project/a.js')) === undefined, 'local project stays local');
  ok(t.toRemote(mock.Uri.from({ scheme: 'sshfs', authority: 'box', path: '/srv' })).path === '/srv', 'sshfs uri still works');
  fs.rmSync(tmp, { recursive: true });
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
