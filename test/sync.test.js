// Usage: node test/sync.test.js <host>   (creates and removes /tmp/rsm-sync-test-<pid> on the host)
const ssh = require('../ssh'); const sync = require('../sync'); const fs = require('fs'); const path = require('path'); const os = require('os');
const A = process.argv[2]; const R = '/tmp/rsm-sync-test-' + process.pid;
const o = { syncRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-sync-')) };
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const conns = (a, s) => ssh.run({}, a, s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(f, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (await f()) return true; } catch {} await sleep(300); } return false; }
const main = `rsm-${sync.folderHash(A, R)}`;
(async () => {
  await conns(A, `mkdir -p ${R}/src ${R}/.git ${R}/fe/node_modules/.pnpm/real ${R}/fe/node_modules/pkg ${R}/api/.venv/lib && cd ${R} && printf 'hi\\n' > src/a.ts && printf 'gitdata' > .git/HEAD && printf 'export const x: number;' > fe/node_modules/.pnpm/real/index.d.ts && ln -s ../.pnpm/real fe/node_modules/pkg/link && printf 'linux' > api/.venv/lib/x.so`);
  try {
    let t = Date.now();
    const lp = await sync.ensure(o, conns, A, R);
    console.log(`  ensure + first sync: ${Date.now() - t} ms -> ${lp}`);
    ok(fs.readFileSync(path.join(lp, 'src/a.ts'), 'utf8') === 'hi\n', 'pulled remote file');
    ok(!fs.existsSync(path.join(lp, '.git')), '.git not copied');
    ok(!fs.existsSync(path.join(lp, 'fe/node_modules')) && !fs.existsSync(path.join(lp, 'api/.venv')), 'host node_modules / .venv not copied (default)');
    let ss = await sync.sessions(o, A, R);
    ok(ss.length === 1 && ss[0].alphaConnected && ss[0].betaConnected && ss[0].labels['rustium-cfg'] === sync.configTag(o), 'one session, connected, tagged: ' + ss.map(s => s.mode + '/' + s.status).join(', '));
    // a local install stays local
    fs.mkdirSync(path.join(lp, 'fe/node_modules/local-only'), { recursive: true });
    fs.writeFileSync(path.join(lp, 'fe/node_modules/local-only/index.js'), 'mac');
    fs.mkdirSync(path.join(lp, 'api/.venv/bin'), { recursive: true }); fs.writeFileSync(path.join(lp, 'api/.venv/bin/python'), 'mac');
    fs.writeFileSync(path.join(lp, 'src/a.ts'), 'edited locally\n');
    t = Date.now(); await sync.flush(o, A, R, main);
    ok((await conns(A, `cat ${R}/src/a.ts`)).toString() === 'edited locally\n', `local edit reached host (flush ${Date.now() - t} ms)`);
    ok((await conns(A, `ls -A ${R}/fe/node_modules; ls -A ${R}/api/.venv`)).toString().split('\n').filter(Boolean).sort().join(',') === '.pnpm,lib,pkg', 'local node_modules / .venv never reach the host, host ones untouched');
    await conns(A, `printf 'from host\\n' > ${R}/src/b.ts`);
    t = Date.now(); ok(await until(() => fs.existsSync(path.join(lp, 'src/b.ts'))), `host file appeared locally (${Date.now() - t} ms)`);
    ok(fs.readFileSync(path.join(lp, 'fe/node_modules/local-only/index.js'), 'utf8') === 'mac', 'local install kept');

    // changing the ignore list recreates the main session without losing files
    const o2 = { ...o, syncIgnore: ['generated'] };
    await sync.ensure(o2, conns, A, R);
    ss = await sync.sessions(o2, A, R);
    ok(ss.length === 1 && ss[0].labels['rustium-cfg'] === sync.configTag(o2) && sync.configTag(o2) !== sync.configTag(o), 'ignore change -> session recreated with new tag');
    ok(fs.readFileSync(path.join(lp, 'src/a.ts'), 'utf8') === 'edited locally\n' && (await conns(A, `cat ${R}/src/b.ts`)).toString() === 'from host\n', 'files intact after recreate');
    await sync.ensure(o2, conns, A, R); ok((await sync.sessions(o2, A, R)).length === 1, 'ensure is idempotent');

    // opt-in: replicate host node_modules
    const o3 = { ...o2, syncNodeModules: true };
    fs.rmSync(path.join(lp, 'fe/node_modules'), { recursive: true, force: true });
    await sync.ensure(o3, conns, A, R);
    ok(await until(() => fs.existsSync(path.join(lp, 'fe/node_modules/pkg/link/index.d.ts'))), 'syncNodeModules=true: node_modules replicated (relative symlink ok)');
    await sync.ensure(o2, conns, A, R);
    ok((await sync.sessions(o2, A, R)).length === 1, 'syncNodeModules back off: replica session ended');
  } catch (e) { ok(false, 'error: ' + e.message); }
  finally {
    await sync.terminate(o, A, R).catch(() => {});
    ok((await sync.sessions(o, A, R)).length === 0, 'terminated');
    await conns(A, `rm -rf ${R}`).catch(() => {}); fs.rmSync(o.syncRoot, { recursive: true, force: true });
  }
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
