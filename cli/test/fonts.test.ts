import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { stubFonts } from '../replicas.ts';

const SRC = new URL('../../src/', import.meta.url);

test('fonts: read from the files in the repo, and ready only once every one of them is in', async () => {
  // The bundler turns a font import into an address; under plain Node its file URL stands in.
  registerHooks({ load: (url, context, next) => (url.endsWith('.woff2') ? { format: 'module', source: `export default ${JSON.stringify(url)}`, shortCircuit: true } : next(url, context)) });
  const asked: string[] = [];
  const inPage: string[] = [];
  let arrive = () => {};
  const late = new Promise<void>((r) => (arrive = r));
  Object.assign(globalThis, {
    document: { fonts: { add: (f: { name: string }) => inPage.push(f.name) } },
    FontFace: class {
      name: string;
      constructor(family: string, _data: ArrayBuffer, d: { weight: string }) {
        this.name = `${family} ${d.weight}`;
      }
      load = async () => this;
    },
    fetch: async (url: string) => {
      asked.push(url);
      await late;
      return new Response(fs.readFileSync(new URL(url)));
    },
  });
  const { fontsReady } = await import('../../src/theme/fonts.ts');
  let ready = false;
  fontsReady.then(() => (ready = true));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ready, false);
  arrive();
  await fontsReady;
  assert.equal(inPage.length, 19);
  assert.deepEqual(asked.map((u) => u.replace(SRC.href, '')).sort(), ['Inter', 'JetBrainsMono', 'Newsreader', 'OpenSans', 'Outfit'].map((n) => `theme/fonts/${n}-latin.woff2`));
});

test('fonts: a replica that uses them is still listed without a browser', async () => {
  const esbuild = createRequire(createRequire(import.meta.url).resolve('@remotion/bundler'))('esbuild') as typeof import('esbuild');
  const { outputFiles } = await esbuild.build({ entryPoints: [fileURLToPath(new URL('theme/fonts.ts', SRC))], bundle: true, write: false, format: 'esm', loader: { '.woff2': 'empty' }, plugins: [stubFonts], logLevel: 'silent' });
  const { fontsReady } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`);
  assert.equal((await fontsReady).length, 5);
});

test('fonts: nothing waits on document.fonts.ready, which can come before the fonts do', () => {
  const files = fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && f !== 'theme/fonts.ts');
  assert.deepEqual(files.filter((f) => /document\.fonts\.ready/.test(fs.readFileSync(new URL(f, SRC), 'utf8'))), []);
});
