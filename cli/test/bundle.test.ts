// The shared bundle and Chrome (cli/bundle.ts), tried in a pretend checkout: the real bundle.ts and util.ts, one source
// file, and stand-ins for the Remotion packages. Every run is a process of its own, so the locks and kill -9 are real. A run
// that takes a minute is stopped and fails its test: nothing here may ever wait for a dead process.
import { after, test as anywhere } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const test = process.platform === 'darwin' ? anywhere : anywhere.skip; // the locks are macOS's
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'screenplay-bundle-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');

// Both stand-ins write down that they ran, and stop halfway until the file in $GO is there.
const HALFWAY = `
import fs from 'node:fs';
import path from 'node:path';
const ran = (what) => fs.appendFileSync(process.env.LOG, what + ' ');
const halfway = async () => { while (process.env.GO && !fs.existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 10)); };
`;
const BUNDLER = `${HALFWAY}
export async function bundle({ entryPoint, outDir }) {
  ran('bundle');
  fs.mkdirSync(outDir, { recursive: true });
  const src = fs.readFileSync(entryPoint, 'utf8');
  if (src === 'broken') throw new Error('Module build failed');
  if (process.env.FLICKER) fs.writeFileSync(entryPoint, process.env.FLICKER);
  const dep = path.join(path.dirname(entryPoint), '../node_modules/dep.js');
  fs.writeFileSync(path.join(outDir, 'bundle.js'), fs.readFileSync(entryPoint, 'utf8') + (fs.existsSync(dep) ? fs.readFileSync(dep, 'utf8') : ''));
  if (process.env.FLICKER) fs.writeFileSync(entryPoint, src);
  delete process.env.FLICKER;
  await halfway();
  fs.writeFileSync(path.join(outDir, 'index.html'), '');
}`;
// Installs like Remotion does: beside the package.json nearest to the current folder, VERSION last.
const RENDERER = `${HALFWAY}
export async function ensureBrowser() {
  let root = process.cwd();
  while (!fs.existsSync(path.join(root, 'package.json'))) root = path.dirname(root);
  const dir = path.join(root, 'node_modules/.remotion/chrome-headless-shell');
  const exe = path.join(dir, 'mac/chrome');
  if (!fs.existsSync(path.join(dir, 'VERSION')) || fs.readFileSync(path.join(dir, 'VERSION'), 'utf8') !== '157') {
    ran('download');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, 'half');
    await halfway();
    fs.writeFileSync(exe, 'downloaded');
    fs.writeFileSync(path.join(dir, 'VERSION'), '157');
  }
  return { type: 'local-puppeteer-browser', path: exe };
}`;

const RUN = `
import fs from 'node:fs';
import { chromePath, ensureBundle } from './cli/bundle.ts';
const open = fs.openSync;
if (process.env.NO_LOCKS) fs.openSync = (p, flags, mode) => {
  if (Number(flags) & 0x20) throw Object.assign(new Error('no locks on this disk'), { errno: -102 });
  return open(p, flags, mode);
};
if (process.env.DIE_BEFORE_KEY) fs.copyFileSync = () => process.kill(process.pid, 'SIGKILL');
for (const what of process.argv.slice(2)) {
  if (what === 'chrome') console.log((await chromePath()) + '\\n' + process.cwd());
  else await ensureBundle(what);
}
`;

let made = 0;
const fresh = (name: string) => path.join(TMP, `${name}-${++made}`);

function checkout(src = 'one'): string {
  const dir = fresh('checkout');
  for (const f of ['bundle.ts', 'util.ts']) put(path.join(dir, 'cli', f), read(import.meta.dirname, '..', f));
  put(path.join(dir, 'src/index.ts'), src);
  put(path.join(dir, 'package.json'), '{"type":"module"}');
  put(path.join(dir, 'run.ts'), RUN);
  for (const [name, js] of [['@remotion/bundler', BUNDLER], ['@remotion/renderer', RENDERER], ['remotion', "export const VERSION = '1.2.3';"]]) {
    put(path.join(dir, 'node_modules', name, 'index.js'), js);
    put(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ type: 'module', exports: { '.': './index.js', './version': './index.js' } }));
  }
  return dir;
}

// One Mac: a shared folder and a log of the slow work done.
function mac(cache = fresh('cache')) {
  const log = `${fresh('log')}.txt`;
  put(log, '');
  const start = (repo: string, what: string | string[], env: Record<string, string> = {}, cwd = TMP) => {
    const cmd = [process.execPath, path.join(repo, 'run.ts'), ...[what].flat()];
    if (env.READ_ONLY) cmd.unshift('/usr/bin/sandbox-exec', '-p', `(version 1)(allow default)(deny file-write* (subpath "${cache}"))`);
    const child = spawn(cmd[0], cmd.slice(1), { cwd, timeout: 60_000, killSignal: 'SIGKILL', env: { ...process.env, SCREENPLAY_CACHE: cache, LOG: log, ...env } });
    const run = { child, out: '', err: '', done: new Promise<number | null>((r) => child.on('close', r)) };
    child.stdout.on('data', (d) => (run.out += d));
    child.stderr.on('data', (d) => (run.err += d));
    return run;
  };
  const run = async (...a: Parameters<typeof start>) => {
    const r = start(...a);
    assert.equal(await r.done, 0, r.err);
    const [exe, cwd] = r.out.split('\n');
    return { exe, cwd, err: r.err };
  };
  return { cache, start, run, log: () => read(log).trim() };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; !ok(); i++) {
    assert.ok(i < 3000, 'gave up after 30 s');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const js = (work: string) => read(work, '.screenplay/bundle/bundle.js');

test('one build serves every work dir of a checkout, and each work dir has its own copy', async () => {
  const m = mac();
  const [repo, w1, w2, w3] = [checkout(), fresh('w'), fresh('w'), fresh('w')];
  await m.run(repo, w1);
  await m.run(repo, w2);
  await m.run(repo, w1);
  assert.equal(m.log(), 'bundle');
  fs.appendFileSync(path.join(w1, '.screenplay/bundle/bundle.js'), ' scribble');
  await m.run(repo, w3);
  assert.deepEqual([js(w2), js(w3)], ['one', 'one']);
  await m.run(repo, w1); // and the scribble is noticed
  assert.equal(js(w1), 'one');
  assert.equal(m.log(), 'bundle');
});

test('a package changed by hand stays in its own checkout, and checkouts do not wait for each other', async () => {
  const m = mac();
  const [patched, clean, w1, w2, w3, go] = [checkout(), checkout(), fresh('w'), fresh('w'), fresh('w'), fresh('go')];
  put(path.join(patched, 'node_modules/dep.js'), ' patched');
  const first = m.start(patched, w1, { GO: go });
  await until(() => m.log() === 'bundle');
  assert.doesNotMatch((await m.run(clean, w2)).err, /waiting/);
  put(go, '');
  assert.equal(await first.done, 0, first.err);
  await m.run(clean, w3);
  assert.deepEqual([js(w1), js(w2), js(w3)], ['one patched', 'one', 'one']);
  assert.equal(m.log(), 'bundle bundle');
});

test('the key goes by contents: a swap with the same size and date is seen, a touch is not', async () => {
  const m = mac();
  const [repo, w] = [checkout(), fresh('w')];
  const src = path.join(repo, 'src/index.ts');
  await m.run(repo, w);
  const { atime, mtime } = fs.statSync(src);
  fs.writeFileSync(src, 'two');
  fs.utimesSync(src, atime, mtime);
  await m.run(repo, w);
  assert.equal(js(w), 'two');
  fs.utimesSync(src, new Date(), new Date());
  await m.run(repo, w);
  assert.equal(m.log(), 'bundle bundle');
  fs.writeFileSync(src, 'one');
  await m.run(repo, w); // going back finds the first bundle again
  assert.equal(js(w), 'one');
  assert.equal(m.log(), 'bundle bundle');
  for (const f of ['tsconfig.json', 'node_modules/.package-lock.json', 'package-lock.json', 'package.json', 'cli/bundle.ts']) {
    fs.appendFileSync(path.join(repo, f), '\n');
    await m.run(repo, w);
  }
  assert.equal(m.log(), 'bundle '.repeat(7).trim());
});

test('a bundle made while a source was edited is never used again', async () => {
  const m = mac();
  const [repo, w, go] = [checkout(), fresh('w'), fresh('go')];
  const first = m.start(repo, w, { GO: go });
  await until(() => m.log() === 'bundle');
  put(path.join(repo, 'src/index.ts'), 'two');
  put(go, '');
  assert.equal(await first.done, 0, first.err);
  assert.ok(!fs.existsSync(path.join(m.cache, 'bundles')));
  await m.run(repo, w);
  assert.equal(js(w), 'two');
  put(path.join(repo, 'src/index.ts'), 'one');
  await m.run(repo, w);
  assert.equal(js(w), 'one');
  assert.equal(m.log(), 'bundle bundle bundle');
  // edited and put back: the contents are the same before and after, but what went in was 'four!'
  put(path.join(repo, 'src/index.ts'), 'three');
  await m.run(repo, w, { FLICKER: 'four!' });
  await m.run(repo, w);
  assert.equal(js(w), 'three');
});

test('three first runs at once build and download once; the others say who they wait for', async () => {
  const m = mac();
  const [repo, go] = [checkout(), fresh('go')];
  const works = [fresh('w'), fresh('w'), fresh('w')];
  const first = m.start(repo, works[0], { GO: go });
  await until(() => m.log() === 'bundle');
  const rest = works.slice(1).map((w) => m.start(repo, [w, 'chrome']));
  await until(() => rest.every((r) => r.err.includes(`waiting for process ${first.child.pid} (bundling src/)\n`)));
  put(go, '');
  for (const r of [first, ...rest]) assert.equal(await r.done, 0, r.err);
  assert.deepEqual(works.map(js), ['one', 'one', 'one']);
  assert.equal(m.log(), 'bundle download');
});

test('kill -9 halfway, or a lock folder from an older version, holds nobody up', async () => {
  const m = mac();
  const [repo, w] = [checkout(), fresh('w')];
  fs.mkdirSync(path.join(w, '.screenplay/bundle.lock'), { recursive: true });
  const dead = m.start(repo, w, { GO: fresh('never') });
  await until(() => m.log() === 'bundle');
  dead.child.kill('SIGKILL');
  await dead.done;
  const { err } = await m.run(repo, w);
  assert.equal(js(w), 'one');
  assert.doesNotMatch(err, /waiting/);
  // killed when the new bundle.js, just as long as the old one, is in place but its key file is not
  put(path.join(repo, 'src/index.ts'), 'two');
  await m.run(repo, fresh('w'));
  await m.start(repo, w, { DIE_BEFORE_KEY: '1' }).done;
  assert.equal(js(w), 'two');
  put(path.join(repo, 'src/index.ts'), 'one');
  await m.run(repo, w);
  assert.equal(js(w), 'one');
});

test('a bundle that lost a file or was cut short is made again', async () => {
  const m = mac();
  const repo = checkout();
  await m.run(repo, fresh('w'));
  const [key] = fs.readdirSync(path.join(m.cache, 'bundles'));
  fs.writeFileSync(path.join(m.cache, 'bundles', key, 'bundle.js'), 'on');
  const w = fresh('w');
  await m.run(repo, w);
  assert.equal(js(w), 'one');
  fs.rmSync(path.join(w, '.screenplay/bundle/index.html'));
  await m.run(repo, w);
  assert.ok(fs.existsSync(path.join(w, '.screenplay/bundle/index.html')));
  assert.equal(m.log(), 'bundle bundle');
});

test('the ten bundles used last stay, and nothing else in the folder is touched', async () => {
  const m = mac();
  const old = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(15, '0')}a`);
  old.forEach((d, i) => {
    put(path.join(m.cache, 'bundles', d, 'bundle.js'), '');
    fs.utimesSync(path.join(m.cache, 'bundles', d), i + 1, i + 1);
  });
  put(path.join(m.cache, 'bundles/not ours/file'), '');
  const repo = checkout();
  await m.run(repo, fresh('w'));
  const left = fs.readdirSync(path.join(m.cache, 'bundles')).sort();
  assert.equal(left.length, 11);
  assert.deepEqual(old.filter((d) => left.includes(d)), old.slice(3));
  assert.ok(left.includes('not ours'));
  // using a bundle counts, not only building it
  const [one] = left.filter((d) => !old.includes(d) && d !== 'not ours');
  fs.utimesSync(path.join(m.cache, 'bundles', one), 1, 1);
  await m.run(repo, fresh('w'));
  await m.run(checkout('two'), fresh('w'));
  assert.ok(fs.existsSync(path.join(m.cache, 'bundles', one)));
  assert.equal(m.log(), 'bundle bundle');
});

test('no shared folder: the bundle is built in the work dir, with a word about why', async () => {
  put(path.join(TMP, 'a-file'), '');
  const m = mac(path.join(TMP, 'a-file/cache'));
  const [repo, w, go] = [checkout(), fresh('w'), fresh('go')];
  const first = m.start(repo, w, { GO: go });
  await until(() => m.log() === 'bundle');
  const second = m.start(repo, w);
  await until(() => second.err.includes(`waiting for process ${first.child.pid} (preparing ${w}/.screenplay/bundle)\n`));
  put(go, '');
  assert.deepEqual([await first.done, await second.done], [0, 0]);
  assert.match(first.err, /can't share the bundle in .*ENOTDIR/);
  assert.equal(js(w), 'one');
  assert.equal(m.log(), 'bundle');
  const chrome = await m.run(repo, 'chrome');
  assert.equal(chrome.exe, 'null');
  assert.match(chrome.err, /can't share Chrome in .*ENOTDIR/);
});

test('a shared folder that can only be read, as in an agent sandbox, still serves', async () => {
  const m = mac();
  const [repo, w] = [checkout(), fresh('w')];
  const { exe } = await m.run(repo, [fresh('w'), 'chrome']);
  const r = await m.run(repo, [w, 'chrome'], { READ_ONLY: '1' });
  assert.deepEqual([r.err, js(w), r.exe], ['', 'one', exe]);
});

test('a disk without locks still works', async () => {
  const m = mac();
  const [repo, w] = [checkout(), fresh('w')];
  assert.doesNotMatch((await m.run(repo, w, { NO_LOCKS: '1' })).err, /waiting|share/);
  assert.equal(js(w), 'one');
});

test('sources that do not build fail once, with the bundler\'s own words', async () => {
  const m = mac();
  const w = fresh('w');
  const r = m.start(checkout('broken'), w);
  assert.equal(await r.done, 1);
  assert.match(r.err, /Module build failed/);
  assert.doesNotMatch(r.err, /share/);
  assert.equal(m.log(), 'bundle');
  assert.ok(!fs.existsSync(path.join(w, '.screenplay/bundle.new')));
});

test('chrome: one download per Mac, wherever the command is run from', async () => {
  const m = mac();
  const [a, b, here] = [checkout(), checkout(), fresh('folder')];
  fs.mkdirSync(here);
  const first = await m.run(a, 'chrome', {}, here);
  assert.equal(first.cwd, here);
  assert.equal((await m.run(b, 'chrome')).exe, first.exe);
  assert.equal(read(first.exe), 'downloaded');
  assert.equal(m.log(), 'download');
  assert.deepEqual(fs.readdirSync(here), []);
  fs.rmSync(first.exe); // someone cleared it out
  assert.equal(read((await m.run(b, 'chrome')).exe), 'downloaded');
});

test('chrome: a half-unpacked one from a killed run is thrown away', async () => {
  const m = mac();
  const repo = checkout();
  const dead = m.start(repo, 'chrome', { GO: fresh('never') });
  await until(() => m.log() === 'download');
  dead.child.kill('SIGKILL');
  await dead.done;
  assert.equal(read((await m.run(repo, 'chrome')).exe), 'downloaded');
  assert.equal(m.log(), 'download download');
});

test('chrome: one that Remotion already installed here is cloned if it is the right version', async () => {
  for (const [version, chrome, log] of [['157', 'cloned', ''], ['156', 'downloaded', 'download']]) {
    const m = mac();
    const here = fresh('folder');
    put(path.join(here, '.remotion/chrome-headless-shell/mac/chrome'), 'cloned');
    put(path.join(here, '.remotion/chrome-headless-shell/VERSION'), version);
    const { exe } = await m.run(checkout(), 'chrome', {}, here);
    assert.ok(exe.startsWith(m.cache));
    assert.equal(read(exe), chrome);
    assert.equal(m.log(), log);
    assert.equal(read(here, '.remotion/chrome-headless-shell/mac/chrome'), 'cloned');
  }
});
