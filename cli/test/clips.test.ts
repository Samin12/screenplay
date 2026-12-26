import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Clip } from '../../src/lib/clips.ts';

type Sink = NonNullable<Awaited<ConstructorParameters<typeof Clip>[0]>>;

// A video file with frames starting at `times`, read the way mediabunny reads one. Counts what is still open.
const video = (times: number[], clock = 30_000) => {
  const v = { seeks: 0, readers: 0, frames: 0, disposed: false, breakAt: Infinity };
  const samples = async function* (from: number) {
    v.seeks++;
    v.readers++;
    try {
      for (const timestamp of times.slice(Math.max(0, times.filter((t) => t <= from).length - 1))) {
        if (timestamp >= v.breakAt) throw new Error('decoder went away');
        v.frames++;
        const frame = { timestamp, open: true, close: () => (assert.ok(frame.open, 'closed twice'), (frame.open = false), v.frames--) };
        yield frame;
      }
    } finally {
      v.readers--;
    }
  };
  const clip = new Clip(Promise.resolve({ samples, clock } as unknown as Sink), () => (v.disposed = true));
  const at = async (t: number) => {
    let shown = NaN;
    await clip.show(t, (frame) => {
      assert.ok((frame as unknown as { open: boolean }).open, 'drew a frame that was already closed');
      shown = frame.timestamp;
    });
    return shown;
  };
  return Object.assign(v, { clip, at });
};
// When each frame starts, in a file that counts time in steps of 1/clock s.
const every = (fps: number, seconds: number, clock = 30_000) => Array.from({ length: Math.round(fps * seconds) }, (_, i) => Math.round((i / fps) * clock) / clock);

test('clips: one tab going through a video sees the frame Remotion picks at each moment, from one seek', async () => {
  // Remotion's compositor rounds the moment to a step of the file's clock and takes the last frame that has started.
  const files = [[24000 / 1001, 24_000], [25, 12_800], [30000 / 1001, 30_000], [30, 600], [30, 15_360], [60000 / 1001, 60_000], ...[24000 / 1001, 25, 30000 / 1001, 30, 60].map((fps) => [fps, 1000])];
  for (const [fps, clock] of files) {
    for (const step of [1, 8]) {
      const times = every(fps, 20, clock);
      const v = video(times, clock);
      for (let f = 0; f < 570; f += step) {
        const moment = Math.round((f / 30) * clock);
        assert.equal(await v.at(f / 30), times.filter((t) => Math.round(t * clock) <= moment).at(-1), `${fps} fps, clock ${clock}, frame ${f}`);
      }
      assert.equal(v.seeks, 1);
    }
  }
});

test('clips: a 30 fps WebM shows each of its frames once, though it rounds their times to 1 ms', async () => {
  const times = every(30, 10, 1000);
  const v = video(times, 1000);
  for (let f = 0; f < 300; f++) assert.equal(await v.at(f / 30), times[f], `frame ${f}`);
});

test('clips: going back or far ahead seeks, and past its end a video holds its last frame without reading it again', async () => {
  const v = video(every(30, 20));
  assert.deepEqual([await v.at(10), await v.at(12), v.seeks], [10, 12, 1]);
  assert.deepEqual([await v.at(4), v.seeks], [4, 2]);
  assert.deepEqual([await v.at(18), v.seeks], [18, 3]);
  for (let f = 548; f < 1800; f += 8) assert.equal(await v.at(f / 30), Math.min(f, 599) / 30);
  assert.equal(v.seeks, 3);
  assert.deepEqual([await v.at(100), await v.at(101), v.seeks], [599 / 30, 599 / 30, 4]);
});

test('clips: the same file on screen at several times keeps a read position for each, up to three', async () => {
  const two = video(every(30, 60));
  for (let f = 0; f < 300; f += 8) assert.deepEqual(await Promise.all([two.at(f / 30), two.at((f + 45) / 30)]), [f / 30, (f + 45) / 30]);
  assert.equal(two.seeks, 2);
  const four = video(every(30, 60));
  for (let f = 0; f < 150; f += 8) {
    const moments = [0, 300, 600, 900].map((d) => (f + d) / 30);
    assert.deepEqual(await Promise.all(moments.map(four.at)), moments);
  }
  assert.ok(four.readers <= 3);
});

test('clips: after a failed read the next one seeks again, and never shows the frame it stopped at', async () => {
  const v = video(every(30, 20));
  await v.at(1);
  v.breakAt = 1.5;
  await assert.rejects(v.at(2), /decoder went away/);
  v.breakAt = Infinity;
  assert.equal(await v.at(2), 2);
});

test('clips: closing a file frees every frame and reader first', async () => {
  const v = video(every(30, 60));
  await Promise.all([0, 10, 20].map(v.at));
  assert.deepEqual([v.readers, v.frames > 0], [3, true]);
  await v.clip.close();
  assert.deepEqual([v.readers, v.frames, v.disposed], [0, 0, true]);
});

test('clips: a file the page cannot decode is left to Remotion', async () => {
  assert.equal(await new Clip(Promise.resolve(null), () => {}).show(1, () => assert.fail('nothing to draw')), false);
});

test('clips: every video in the engine is a <Vid>, so none goes back to a picture per frame', () => {
  const src = new URL('../../src/', import.meta.url);
  const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx') && f !== 'lib/Vid.tsx');
  assert.deepEqual(files.filter((f) => /<(OffthreadVideo|Html5Video|Video)\b/.test(fs.readFileSync(new URL(f, src), 'utf8'))), []);
});
