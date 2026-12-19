// Usage: node test/git.test.js [host]   (offline parser tests; with a host, also real git in a temp repo there)
const Module = require('module');
const orig = Module._resolveFilename; Module._resolveFilename = function (r, ...a) { return r === 'vscode' ? require.resolve('./mock-vscode') : orig.call(this, r, ...a); };
const ssh = require('../ssh');
const { parseStatus, groupEntries } = require('../git')._test;
let fail = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const raw = [
  '# branch.oid abc123', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1',
  '1 .M N... 100644 100644 100644 h1 h2 src/a file.js',
  '1 M. N... 100644 100644 100644 h1 h2 b.js',
  '1 MM N... 100644 100644 100644 h1 h2 c.js',
  '1 A. N... 000000 100644 100644 h1 h2 new.js',
  '1 .D N... 100644 100644 000000 h1 h2 gone.js',
  '2 R. N... 100644 100644 100644 h1 h2 R100 renamed.js', 'old.js',
  'u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.js',
  '? untracked dir/x.txt', '',
].join('\0');
const st = parseStatus(Buffer.from(raw));
ok(eq(st.branch, { oid: 'abc123', head: 'main', upstream: 'origin/main', ahead: 2, behind: 1 }), 'branch header');
ok(st.entries.length === 8, 'entries: ' + st.entries.length);
ok(st.entries[0].path === 'src/a file.js', 'path with space');
ok(st.entries[5].path === 'renamed.js' && st.entries[5].orig === 'old.js', 'rename keeps original path');
const g = groupEntries(st.entries);
ok(eq(g.index.map(e => e.path + ':' + e.status), ['b.js:M', 'c.js:M', 'new.js:A', 'renamed.js:R']), 'staged group');
ok(eq(g.workingTree.map(e => e.path + ':' + e.status), ['src/a file.js:M', 'c.js:M', 'gone.js:D', 'untracked dir/x.txt:U']), 'changes group');
ok(eq(g.merge.map(e => e.path), ['conflict.js']), 'merge group');
ok(eq(parseStatus('# branch.oid (initial)\0# branch.head main\0').branch.head, 'main'), 'empty repo');

const host = process.argv[2];
if (!host) { console.log(fail ? 'FAILED' : 'ALL OK (offline only)'); process.exit(fail ? 1 : 0); }

// Real git on the host, same command lines as git.js, in a throwaway repo.
const o = { connectTimeout: 15 };
const R = '/tmp/rsm-git-test-' + process.pid;
const git = (args, input) => ssh.run(o, host, `cd ${ssh.q(R)} && GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C git ${args.map(ssh.q).join(' ')}`, input);
const status = async () => parseStatus(await git(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']));
(async () => {
  try {
    await ssh.run(o, host, `mkdir -p ${R} && cd ${R} && git init -q -b main 2>/dev/null || git init -q && git config user.email t@t && git config user.name t && printf 'one\\n' > a.txt && printf 'x\\n' > 'sp ace.txt' && git add -A && git commit -qm init`);
    let t = Date.now(); let s = await status();
    ok(s.entries.length === 0 && s.branch.oid.length === 40, `clean repo status (${Date.now() - t} ms)`);
    await ssh.run(o, host, `cd ${R} && printf 'two\\n' >> a.txt && rm 'sp ace.txt' && printf 'n\\n' > new.txt`);
    s = await status(); let gg = groupEntries(s.entries);
    ok(eq(gg.workingTree.map(e => e.path + ':' + e.status).sort(), ['a.txt:M', 'new.txt:U', 'sp ace.txt:D']), 'modified / deleted / untracked');
    ok((await ssh.run(o, host, `cd ${R} && git show ':a.txt'`)).toString() === 'one\n', 'index content for diff (git show :path)');
    await git(['add', '-A', '--', 'a.txt', 'new.txt']);
    gg = groupEntries((await status()).entries);
    ok(eq(gg.index.map(e => e.path + ':' + e.status).sort(), ['a.txt:M', 'new.txt:A']), 'stage');
    await git(['reset', '-q', 'HEAD', '--', 'new.txt']);
    gg = groupEntries((await status()).entries);
    ok(gg.workingTree.some(e => e.path === 'new.txt' && e.status === 'U'), 'unstage');
    await git(['commit', '--quiet', '-F', '-'], Buffer.from('msg with "quotes" & ünïcode\n'));
    ok((await git(['log', '-1', '--format=%s'])).toString().trim() === 'msg with "quotes" & ünïcode', 'commit message via stdin');
    await git(['checkout', '-q', '--', 'sp ace.txt']); await git(['clean', '-f', '-q', '--', 'new.txt']);
    ok((await status()).entries.length === 0, 'discard tracked + delete untracked');
    await git(['checkout', '-q', '-b', 'feature']);
    ok((await status()).branch.head === 'feature', 'create branch');
    const refs = (await git(['for-each-ref', '--format=%(refname)%00%(refname:short)', 'refs/heads'])).toString();
    ok(/refs\/heads\/feature\0feature/.test(refs), 'list branches');
  } catch (e) { ok(false, 'remote: ' + (e.stderr || e.message)); }
  finally { await ssh.run(o, host, `rm -rf ${R}`).catch(() => {}); }
  console.log(fail ? 'FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})();
