import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Clip } from '../../src/lib/clips.ts';

type Sink = NonNullable<Awaited<ConstructorParameters<typeof Clip>[0]>>;

// A video file with frames starting at `times`, read the way mediabunny reads one. Counts what is still open.
const video = (times: number[]) => {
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
  const clip = new Clip(Promise.resolve({ samples } as unknown as Sink), () => (v.disposed = true));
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
const every = (fps: number, seconds: number) => Array.from({ length: Math.round(fps * seconds) }, (_, i) => i / fps);

test('clips: one tab going through a video sees the frame on screen at each moment, from one seek', async () => {
  for (const fps of [23.976, 25, 30, 59.94]) {
    const times = every(fps, 20);
    const v = video(times);
    for (let f = 3; f < 570; f += 8) assert.equal(await v.at(f / 30), times.filter((t) => t <= f / 30 + 1e-4).at(-1), `${fps} fps, frame ${f}`);
    assert.equal(v.seeks, 1);
  }
});

test('clips: going back or far ahead seeks, and past its end a video holds its last frame', async () => {
  const v = video(every(30, 20));
  assert.deepEqual([await v.at(10), await v.at(12), v.seeks], [10, 12, 1]);
  assert.deepEqual([await v.at(4), v.seeks], [4, 2]);
  assert.deepEqual([await v.at(18), v.seeks], [18, 3]);
  assert.deepEqual([await v.at(60), await v.at(61)], [599 / 30, 599 / 30]);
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
