// Usage: node test/fs.test.js <authority> [--readonly]   (extraArgs via RSM_EXTRA, space-separated)
const Module = require('module'); const mock = require('./mock-vscode');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const ext = require('../extension'); const ssh = require('../ssh');
const A = process.argv[2]; const RO = process.argv.includes('--readonly');
if (process.env.RSM_EXTRA) mock.__config.extraArgs = process.env.RSM_EXTRA.split(' ');
const fsp = ext._test.init(); const U = p => mock.Uri.from({ scheme: 'sshfs', authority: A, path: p });
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const time = async (label, f) => { const t = Date.now(); const r = await f(); console.log(`  ${label}: ${Date.now() - t} ms`); return r; };
const code = async p => { try { await p; return 'ok'; } catch (e) { return e.code || e.message; } };
(async () => {
  const home = await time('connect', () => ext._test.conns.connect(A));
  await time('channel warm-up', () => fsp.stat(U(home)));
  fsp.clearCache();
  const list = await time('readDirectory (cold)', () => fsp.readDirectory(U(home)));
  await time(`stat all ${list.length} children (prefilled)`, () => Promise.all(list.map(([n]) => fsp.stat(U(home + '/' + n)))));
  await time('readDirectory (cached)', () => fsp.readDirectory(U(home)));
  fsp.clearCache();
  await time('10 concurrent identical stats (deduped)', () => Promise.all(Array.from({ length: 10 }, () => fsp.stat(U(home)))));
  fsp.clearCache();
  await time(`stat ${list.length} children uncached, parallel over channels`, () => Promise.all(list.map(([n]) => fsp.stat(U(home + '/' + n)))));
  // prefilled stat must equal a fresh stat (else editors report false save conflicts)
  const plain = list.filter(([, t]) => t === 1 || t === 2).slice(0, 5);
  await fsp.readDirectory(U(home)); const pre = plain.map(([n]) => fsp.statCache.get(U(home + '/' + n).toString()).v);
  fsp.clearCache(); const fresh = await Promise.all(plain.map(([n]) => fsp.stat(U(home + '/' + n))));
  ok(JSON.stringify(pre) === JSON.stringify(fresh), 'prefilled stat == fresh stat');
  if (RO) { console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0); }

  const d = home + '/rsm-test'; await code(fsp.delete(U(d), { recursive: true }));
  await fsp.createDirectory(U(d)); ok((await fsp.readDirectory(U(home))).some(([n]) => n === 'rsm-test'), 'new dir visible in cached parent listing');
  ok((await fsp.readDirectory(U(d))).length === 0, 'empty dir');
  await fsp.writeFile(U(d + '/a.txt'), Buffer.from('v1'), { create: true, overwrite: false });
  ok((await fsp.readDirectory(U(d))).some(([n]) => n === 'a.txt'), 'listing refreshed after write');
  const s1 = await fsp.stat(U(d + '/a.txt')); ok(s1.size === 2, 'stat after create size=2');
  await fsp.writeFile(U(d + '/a.txt'), Buffer.from('version2'), { create: false, overwrite: true });
  ok((await fsp.stat(U(d + '/a.txt'))).size === 8, 'stat refreshed after overwrite (no stale cache)');
  ok(Buffer.from(await fsp.readFile(U(d + '/a.txt'))).toString() === 'version2', 'read back');
  ok(await code(fsp.writeFile(U(d + '/a.txt'), Buffer.from('x'), { create: true, overwrite: false })) === 'FileExists', 'no-overwrite -> FileExists');
  await fsp.rename(U(d + '/a.txt'), U(d + '/b.txt'), { overwrite: false });
  ok(await code(fsp.stat(U(d + '/a.txt'))) === 'FileNotFound', 'old name gone after rename');
  ok((await fsp.readDirectory(U(d))).map(([n]) => n).join() === 'b.txt', 'listing after rename');
  const big = require('crypto').randomBytes(5 * 1024 * 1024);
  await time('write 5MB (dedicated ssh)', () => fsp.writeFile(U(d + '/big.bin'), big, { create: true, overwrite: true }));
  const back = await time('read 5MB (channel)', () => fsp.readFile(U(d + '/big.bin')));
  ok(Buffer.compare(Buffer.from(back), big) === 0, '5MB roundtrip');
  const mid = require('crypto').randomBytes(100 * 1024);
  await fsp.writeFile(U(d + '/mid.bin'), mid, { create: true, overwrite: true });
  ok(Buffer.compare(Buffer.from(await fsp.readFile(U(d + '/mid.bin'))), mid) === 0, '100KB roundtrip via channel');
  await fsp.copy(U(d), U(d + '-copy'), { overwrite: false }); ok((await fsp.readDirectory(U(d + '-copy'))).length === 3, 'copy dir');
  await fsp.delete(U(d + '-copy'), { recursive: true });
  await fsp.delete(U(d), { recursive: true });
  ok(await code(fsp.stat(U(d + '/b.txt'))) === 'FileNotFound', 'children invalidated after recursive delete');
  ok(!(await fsp.readDirectory(U(home))).some(([n]) => n.startsWith('rsm-test')), 'parent listing after delete');
  // channel dies mid-session -> transparent recovery
  for (const c of ext._test.conns.channels.get(A) || []) c.proc.kill();
  fsp.clearCache(); ok((await code(fsp.readDirectory(U(home)))) === 'ok', 'recovers after shell channels are killed');
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); process.exit(1); });
