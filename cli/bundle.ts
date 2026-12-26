// Remotion bundle cache + browser session shared by still / sheet / targets / render / replicas.
//
// One Chrome serves every checkout and work dir on this Mac, and one webpack bundle every work dir of a checkout.
// They live in ~/Library/Caches/screenplay (SCREENPLAY_CACHE moves it):
//   bundles/<key>     keyed on the checkout and the contents of what the bundle is built from; the ten used last stay
//   chrome-<version>  Remotion's headless Chrome, 590 MB. Left alone, Remotion keeps one per folder it is run from.
// Each work dir has its own clone of the bundle in <work>/.screenplay/bundle, so repeated stills skip
// bundling entirely and no work dir can change another one's copy. The shared folder only saves work: when it
// can't be used, a work dir builds its own bundle and Remotion looks for a Chrome in the current folder.
//
// Public dir: the bundle is built WITHOUT a public dir (copying a work dir with a multi-GB aroll.mp4
// into every bundle would be slow, and <work>/.screenplay lives inside it). Instead
// <bundle>/public is synced on every run with links to the work dir's top-level entries:
// directories as symlinks, files as hard links (Remotion's file server refuses to serve a path
// whose final component is a symlink, but follows symlinked directories). `.screenplay` itself is
// never linked, so there is no symlink loop; `_sheet` points at .screenplay/sheet for contact sheets.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CACHE_DIR, CliError, REPO, c, sha1, treeHash } from './util.ts';

export const SRC = path.join(REPO, 'src');
export const ENTRY = path.join(SRC, 'index.ts');
export const CHROMIUM = { gl: 'angle' as const };

const SHARED = path.resolve(process.env.SCREENPLAY_CACHE || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'screenplay'));

// Everything the bundle is made from: the sources, the packages as npm lists them, the settings the bundler reads,
// and this file, which decides how it is built.
const INPUTS = [SRC, ...['package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'tsconfig.json', 'cli/bundle.ts'].map((f) => path.join(REPO, f))];

// With the checkout's own path in it: a package changed by hand is in no list, and must not reach another checkout.
export const srcHash = () => sha1(`${REPO}\n${treeHash(INPUTS)}`).slice(0, 16);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const O_EXLOCK = 0x20; // <sys/fcntl.h>: open the file and lock it in one step. Node has no name for it.

// Locks `file`, which says who holds it, and returns the way to unlock it. macOS lets go of the lock when its process
// ends, even by kill -9, so a dead run never holds anyone up. (Linux ignores the flag: there, two first runs at once
// do the same work twice.)
async function lock(file: string, doing: string): Promise<() => void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NONBLOCK | O_EXLOCK;
  for (let tries = 1; ; tries++) {
    try {
      const fd = fs.openSync(file, flags);
      try {
        fs.ftruncateSync(fd);
        fs.writeSync(fd, `process ${process.pid} (${doing})`);
      } catch {
        /* the disk is full: the lock holds without the note */
      }
      return () => fs.closeSync(fd);
    } catch (e) {
      const { code, errno } = e as NodeJS.ErrnoException;
      if (code === 'ENOTSUP' || errno === -os.constants.errno.EOPNOTSUPP) flags &= ~O_EXLOCK; // a network disk without locks
      else if (code !== 'EAGAIN') throw e;
      else {
        const owner = fs.readFileSync(file, 'utf8');
        if (tries === 2) process.stderr.write(c.dim(`waiting for ${owner}\n`));
        if (tries > 6000) throw new CliError(`gave up after 10 minutes of waiting for ${owner}`);
        await sleep(100);
      }
    }
  }
}

const cantShare = (what: string, e: unknown) => process.stderr.write(c.yellow(`can't share ${what} in ${SHARED}: ${(e as Error).message}\n`));

export type BundleInfo = { serveUrl: string; key: string };

// Every bundle has a key file: its key, and each file with its size. It goes first when a bundle is replaced and comes
// back last, so one that was cut short, or has lost a file since, never passes for a whole one.
const keyFile = (dir: string) => path.join(dir, '.screenplay-key');
const contents = (dir: string) => JSON.parse(fs.readFileSync(keyFile(dir), 'utf8')) as { key: string; files: Record<string, number> };

function isWhole(dir: string, key: string): boolean {
  try {
    const made = contents(dir);
    return made.key === key && Object.entries(made.files).every(([f, size]) => fs.statSync(path.join(dir, f)).size === size);
  } catch {
    return false;
  }
}

// Puts a clone of one bundle in another folder. `cp -c` clones on APFS: instant, and no disk space until one side
// changes. (Node can only copy on macOS.)
function cloneBundle(from: string, to: string) {
  const files = Object.keys(contents(from).files).map((f) => path.join(from, f));
  fs.mkdirSync(to, { recursive: true });
  fs.rmSync(keyFile(to), { force: true });
  if (spawnSync('/bin/cp', ['-c', ...files, to]).status !== 0) for (const f of files) fs.copyFileSync(f, path.join(to, path.basename(f)));
  fs.copyFileSync(keyFile(from), keyFile(to));
}

// Runs webpack and returns the key of what it built. If a source is edited meanwhile, nobody knows which version went
// in: the bundle then gets a key that no other run will ever ask for, and serves this run only.
async function build(outDir: string, opts: { quiet?: boolean }): Promise<string> {
  const { bundle } = await import('@remotion/bundler');
  const t0 = Date.now();
  const before = treeHash(INPUTS, 'stat');
  let key = srcHash();
  if (!opts.quiet) process.stderr.write(c.dim('bundling src/... '));
  let last = -1;
  await bundle({
    entryPoint: ENTRY,
    outDir,
    publicDir: path.join(path.dirname(outDir), '.no-public-dir'),
    // webpack's own cache goes by file dates and knows nothing of tsconfig.json; this result is kept by contents
    webpackOverride: (conf) => ({ ...conf, name: treeHash([path.join(REPO, 'tsconfig.json')]), snapshot: { module: { hash: true }, resolve: { hash: true } } }),
    onProgress: (p: number) => {
      if (opts.quiet || !process.stderr.isTTY) return;
      const q = Math.floor(p / 10);
      if (q !== last) {
        last = q;
        process.stderr.write(c.dim(`${p}% `));
      }
    },
  });
  if (treeHash(INPUTS, 'stat') !== before) key += `-${t0}`;
  const files = fs.readdirSync(outDir).map((f) => [f, fs.statSync(path.join(outDir, f)).size]);
  fs.writeFileSync(keyFile(outDir), JSON.stringify({ key, files: Object.fromEntries(files) }));
  if (!opts.quiet) process.stderr.write(c.dim(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`));
  return key;
}

// Fills outDir with the bundle for `key`: a clone of the shared one, or else a new one, which is then shared.
async function fill(outDir: string, key: string, opts: { quiet?: boolean }): Promise<string> {
  const shared = path.join(SHARED, 'bundles', key);
  const made = `${outDir}.new`;
  let unlock: (() => void) | undefined;
  try {
    try {
      // one run builds, the others from this checkout wait
      if (!isWhole(shared, key)) unlock = await lock(path.join(SHARED, 'locks', sha1(REPO).slice(0, 16)), 'bundling src/');
      if (isWhole(shared, key)) {
        fs.utimes(shared, new Date(), new Date(), () => {}); // used just now; a read-only folder doesn't mind
        cloneBundle(shared, outDir);
        return key;
      }
    } catch (e) {
      cantShare('the bundle', e);
    }
    fs.rmSync(made, { recursive: true, force: true }); // what a killed run left
    key = await build(made, opts);
    if (unlock && key === srcHash()) share(made, key);
    cloneBundle(made, outDir);
    return key;
  } finally {
    fs.rmSync(made, { recursive: true, force: true });
    unlock?.();
  }
}

// Every edit to src/ makes another 40 MB, so only the ten used last stay. Work dirs have their own clones.
function share(made: string, key: string) {
  const bundles = path.join(SHARED, 'bundles');
  const tmp = path.join(bundles, `${key}.${process.pid}`);
  try {
    cloneBundle(made, tmp);
    fs.rmSync(path.join(bundles, key), { recursive: true, force: true }); // there may be a damaged one
    fs.renameSync(tmp, path.join(bundles, key));
    const used = (d: string) => fs.statSync(d).mtimeMs;
    const ours = fs.readdirSync(bundles).filter((d) => /^[0-9a-f]{16}(\.|$)/.test(d)).map((d) => path.join(bundles, d));
    for (const d of ours.sort((a, b) => used(b) - used(a)).slice(10)) fs.rmSync(d, { recursive: true, force: true });
  } catch (e) {
    cantShare('the bundle', e);
  }
}

// Returns the bundle directory (usable as serveUrl). `work` null -> a shared bundle without media.
export async function ensureBundle(work: string | null, opts: { quiet?: boolean } = {}): Promise<BundleInfo> {
  const outDir = work ? path.join(work, '.screenplay', 'bundle') : path.join(CACHE_DIR, 'bundle');
  let key = srcHash();
  if (!isWhole(outDir, key)) {
    const unlock = await lock(path.join(outDir, '.lock'), `preparing ${outDir}`);
    try {
      if (!isWhole(outDir, key)) key = await fill(outDir, key, opts);
    } finally {
      unlock();
    }
  }
  syncPublic(outDir, work);
  return { serveUrl: outDir, key };
}

function linkInfo(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

export function syncPublic(outDir: string, work: string | null) {
  const pub = path.join(outDir, 'public');
  fs.mkdirSync(pub, { recursive: true });
  const want = new Map<string, { dir: boolean; src: string }>();
  if (work) {
    for (const e of fs.readdirSync(work)) {
      if (e === '.screenplay' || e === '.DS_Store') continue;
      const src = path.join(work, e);
      let st: fs.Stats;
      try {
        st = fs.statSync(src);
      } catch {
        continue; // dangling symlink
      }
      want.set(e, { dir: st.isDirectory(), src: st.isDirectory() ? src : fs.realpathSync(src) });
    }
    const sheet = path.join(work, '.screenplay', 'sheet');
    fs.mkdirSync(sheet, { recursive: true });
    want.set('_sheet', { dir: true, src: sheet });
    // Room tone for chapter breathers (cli/breather.ts), only when the edit made one.
    const breather = path.join(work, '.screenplay', 'breather');
    if (fs.existsSync(breather)) want.set('_breather', { dir: true, src: breather });
  }
  for (const e of fs.readdirSync(pub)) {
    const dest = path.join(pub, e);
    const l = linkInfo(dest)!;
    const w = want.get(e);
    let good = false;
    if (w && w.dir) good = l.isSymbolicLink() && fs.readlinkSync(dest) === w.src;
    else if (w && !w.dir) {
      const s = linkInfo(w.src);
      good = !l.isSymbolicLink() && l.isFile() && !!s && s.ino === l.ino && s.dev === l.dev;
    }
    if (good) {
      want.delete(e);
      continue;
    }
    // Only ever remove our own links (or single files we copied); never recurse into a directory.
    if (l.isSymbolicLink() || l.isFile()) fs.unlinkSync(dest);
  }
  for (const [e, w] of want) {
    const dest = path.join(pub, e);
    if (linkInfo(dest)) continue;
    if (w.dir) fs.symlinkSync(w.src, dest);
    else {
      try {
        fs.linkSync(w.src, dest);
      } catch {
        const size = fs.statSync(w.src).size;
        if (size > 50e6) process.stderr.write(c.yellow(`copying ${e} (${(size / 1e6).toFixed(0)} MB) into the bundle: hard link failed (different volume?)\n`));
        fs.copyFileSync(w.src, dest);
      }
    }
  }
}

// ---------- browser session ----------

// The shared Chrome, installed first if this Mac doesn't have it. Null when that can't be done: Remotion then looks in
// the current folder. Whoever lets Remotion open a browser of its own has to pass this on.
let chrome: Promise<string | null> | undefined;
export const chromePath = () => (chrome ??= sharedChrome());

async function sharedChrome(): Promise<string | null> {
  const { VERSION } = await import('remotion/version');
  const home = path.join(SHARED, `chrome-${VERSION}`);
  const link = path.join(home, 'chrome'); // made last, so it never leads to half a Chrome
  let unlock: (() => void) | undefined;
  try {
    if (!fs.existsSync(link)) {
      unlock = await lock(path.join(SHARED, 'lock'), 'installing Chrome');
      if (!fs.existsSync(link)) await installChrome(home, link);
    }
    return fs.realpathSync(link);
  } catch (e) {
    cantShare('Chrome', e);
    return null;
  } finally {
    unlock?.();
  }
}

async function installChrome(home: string, link: string) {
  const t0 = Date.now();
  process.stderr.write(c.dim(`installing Chrome in ${home}, once per Mac... `));
  const to = path.join(home, 'node_modules', '.remotion');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); // what a killed run left; its `cp` may still be going
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(home, 'package.json'), '{}\n'); // Remotion installs beside the nearest package.json
  // One that Remotion already put in this checkout or folder saves the download. ensureBrowser checks its version.
  const near = [REPO, process.cwd()].flatMap((d) => [path.join(d, 'node_modules', '.remotion'), path.join(d, '.remotion')]).find((d) => fs.existsSync(path.join(d, 'chrome-headless-shell', 'VERSION')));
  if (near && spawnSync('/bin/cp', ['-cR', `${near}/.`, to]).status !== 0) fs.rmSync(to, { recursive: true, force: true });
  const { ensureBrowser } = await import('@remotion/renderer');
  const cwd = process.cwd();
  process.chdir(home); // the only way to tell Remotion where to install
  try {
    const s = await ensureBrowser({ logLevel: 'error' });
    if (!('path' in s)) throw new Error('Remotion did not install it');
    fs.symlinkSync(s.path, link);
  } finally {
    process.chdir(cwd);
  }
  process.stderr.write(c.dim(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`));
}

type Browser = Awaited<ReturnType<typeof import('@remotion/renderer').openBrowser>>;
let browser: Browser | null = null;

export async function getBrowser(): Promise<Browser> {
  if (browser) return browser;
  const { openBrowser } = await import('@remotion/renderer');
  browser = await openBrowser('chrome', { browserExecutable: await chromePath(), chromiumOptions: CHROMIUM, logLevel: 'error' });
  return browser;
}

export async function closeBrowser() {
  if (browser) {
    const b = browser;
    browser = null;
    await b.close({ silent: true }).catch(() => {});
  }
}

export const defaultConcurrency = () => Math.max(1, Math.min(6, Math.floor(os.cpus().length / 2)));

// Collect browser console errors so a broken replica/element explains itself.
export const browserLogs: string[] = [];
export const onBrowserLog = (log: { type: string; text: string }) => {
  if (log.type === 'error' && browserLogs.length < 50) browserLogs.push(log.text);
};
