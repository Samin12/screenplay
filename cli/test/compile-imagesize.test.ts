// Image sizes read from the file itself: the same answer as ffprobe, or none, and then ffprobe is asked.
// Every picture in fixtures/images is 50x30. The one with a thumbnail has a whole 16x8 JPEG in its EXIF.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { probeMediaSize } from '../compile.ts';
import { imageSize } from '../imagesize.ts';
import { FIXTURES } from './fixtures/load.ts';

const dir = path.join(FIXTURES, 'images');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'screenplay-imagesize-'));
after(() => fs.rmSync(tmp, { recursive: true }));

const pic = (name: string) => fs.readFileSync(path.join(dir, name));
const put = (name: string, data: Buffer) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, data);
  return file;
};
const jpg = pic('baseline.jpg');
const png = pic('shot.png');
const thumb = pic('exif-thumbnail.jpg');
const small = thumb.subarray(thumb.indexOf('ffd8', 2, 'hex')); // from the 16x8 picture on

const known = {
  ...Object.fromEntries(['baseline.jpg', 'progressive.jpg', 'cmyk.jpg', 'exif-turned.jpg', 'exif-thumbnail.jpg', 'shot.png'].map((n) => [n, path.join(dir, n)])),
  'a JPEG named .png': put('photo.png', jpg),
  'a PNG named .jpg': put('photo.jpg', png),
  'a smaller picture behind the first': put('two.jpg', Buffer.concat([jpg, small])),
};

const wide = Buffer.from(png);
wide.writeUInt32BE(16001, 16);
const left = {
  ...Object.fromEntries(['arithmetic.jpg', 'shot.webp', 'shot.gif'].map((n) => [n, path.join(dir, n)])),
  'cut off before the size': put('head.jpg', jpg.subarray(0, 100)),
  'cut off in the picture': put('half.jpg', jpg.subarray(0, jpg.length - 40)),
  'a cut-off PNG': put('half.png', png.subarray(0, png.length >> 1)),
  'padding before a marker': put('padding.jpg', Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xff]), jpg.subarray(2)])),
  'bytes after the end': put('tail.jpg', Buffer.concat([jpg, Buffer.alloc(8)])),
  'very wide': put('wide.png', wide),
  'a name with %': put('a%d.png', png), // ffprobe would read a0.png when there is one
  'not a picture': put('page.png', Buffer.from('<!doctype html>')),
  empty: put('empty.png', Buffer.alloc(0)),
  missing: path.join(tmp, 'missing.png'),
};

for (const [name, file] of Object.entries(known)) test(`size from the file: ${name}`, () => assert.deepEqual(imageSize(file), [50, 30]));
for (const [name, file] of Object.entries(left)) test(`size left to ffprobe: ${name}`, () => assert.equal(imageSize(file), undefined));

test('a picture cut off at any byte is left to ffprobe', () => {
  for (const name of ['exif-thumbnail.jpg', 'shot.png']) {
    const whole = pic(name);
    for (let n = 0; n < whole.length; n++) assert.equal(imageSize(put(`cut${path.extname(name)}`, whole.subarray(0, n))), undefined, `${name} cut at ${n}`);
  }
});

test('ffprobe says the same for all of them', { skip: spawnSync('ffprobe', ['-version']).error ? 'no ffprobe' : false }, () => {
  for (const [name, file] of Object.entries({ ...known, ...left })) {
    const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { encoding: 'utf8' });
    const m = /^(\d+)x(\d+)/.exec(r.stdout);
    assert.deepEqual(probeMediaSize(file), m && [Number(m[1]), Number(m[2])], name);
  }
});
