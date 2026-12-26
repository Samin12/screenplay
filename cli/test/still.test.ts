import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RenderInternals } from '@remotion/renderer';
import { openServer, plainFrame, type Stream } from '../still.ts';
import { sha1 } from '../util.ts';

// an aroll.mp4, as ffprobe lists it
const aroll: Stream = { codec_name: 'h264', width: 1920, height: 1080, sample_aspect_ratio: '1:1', pix_fmt: 'yuv420p', field_order: 'progressive', r_frame_rate: '30/1', avg_frame_rate: '30/1', time_base: '1/15360', start_time: '0.000000', duration: '100.000000' };
const tick = (odd: Partial<Stream>, time: number) => plainFrame([{ ...aroll, ...odd }], time);

test('still: a plain video gives up one frame, found by its tick on the file’s clock', () => {
  assert.equal(tick({}, 0), 0);
  assert.equal(tick({}, 1 / 30), 512);
  assert.equal(tick({}, 245 / 30), 245 * 512); // 125439.99999999999 in floating point
  assert.equal(tick({ codec_name: 'hevc', color_range: 'tv', color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709' }, 2), 30720);
  assert.equal(tick({ height: 360, color_space: 'bt709' }, 2), 30720);
  assert.equal(tick({ side_data_list: [{ side_data_type: 'CPB properties' }] }, 2), 30720);
  assert.equal(tick({ r_frame_rate: '60/1', avg_frame_rate: '60/1' }, 1 / 30), 512); // its third frame
  assert.equal(tick({ r_frame_rate: '24/1', avg_frame_rate: '24/1', time_base: '1/12288' }, 0.5), 6144);
});

test('still: anything unusual is left to the reader', () => {
  const odd: Record<string, Partial<Stream>> = {
    'another codec': { codec_name: 'vp9' },
    '10 bit': { pix_fmt: 'yuv420p10le' },
    alpha: { pix_fmt: 'yuva420p' },
    'full range': { pix_fmt: 'yuvj420p', color_range: 'pc' },
    'full range by its tag alone': { color_range: 'pc' },
    'SD colours': { color_space: 'smpte170m' },
    'small, with no colour tag': { height: 718 },
    HDR: { color_space: 'bt709', color_transfer: 'arib-std-b67' },
    'wide colours': { color_primaries: 'smpte432' },
    interlaced: { field_order: 'tt' },
    'wide pixels': { sample_aspect_ratio: '4:3' },
    turned: { side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] },
    'variable rate': { avg_frame_rate: '15/1' },
    'late start': { start_time: '0.500000' },
    'no length': { duration: undefined },
  };
  for (const [what, o] of Object.entries(odd)) assert.equal(tick(o, 2), null, what);
  assert.equal(plainFrame([aroll, aroll], 2), null, 'two video streams');
  assert.equal(plainFrame([], 2), null, 'no video stream');
  assert.equal(tick({ r_frame_rate: '24/1', avg_frame_rate: '24/1', time_base: '1/12288' }, 1 / 30), null, 'between two frames');
  assert.equal(tick({ r_frame_rate: '30000/1001', avg_frame_rate: '30000/1001', time_base: '1/30000' }, 1 / 30), null, 'a frame that starts one tick later');
  assert.equal(tick({}, 98.9), 2967 * 512);
  for (const time of [99, 99.9, 100, 120]) assert.equal(tick({}, time), null, `${time} s into 100 s: the last second, or past the end`);
});

test('still: videos are read in place, and every frame is the one Remotion’s own server gives', async () => {
  const quiet = { logLevel: 'error', indent: false, binariesDirectory: null } as const;
  const bundle = fs.mkdtempSync(path.join(os.tmpdir(), 'screenplay-still-'));
  const media = path.join(bundle, 'public', 'media');
  fs.mkdirSync(media, { recursive: true });
  for (const f of ['index.html', 'bundle.js']) fs.writeFileSync(path.join(bundle, f), '');
  const servers: Awaited<ReturnType<typeof openServer>>[] = [];
  const start = async (s: ReturnType<typeof openServer>) => servers[servers.push(await s) - 1];
  try {
    // soft blobs of colour that turn, so that every frame and every rounding shows
    const clip = (name: string, format: string, ...more: string[]) =>
      RenderInternals.callFf({ ...quiet, bin: 'ffmpeg', args: ['-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=71x40:r=30:d=2,format=yuv444p,rotate=1+4*t:c=orange,scale=142:80', '-c:v', 'libx264', '-colorspace', 'bt709', '-pix_fmt', format, ...more, path.join(media, name)], cancelSignal: undefined });
    await Promise.all([clip('plain & 100% ordinary.mp4', 'yuv420p'), clip('10 bit.mp4', 'yuv420p10le'), clip('turned.mp4', 'yuv420p', '-bsf:v', 'h264_metadata=display_orientation=insert:rotate=90')]);
    const ours = await start(openServer(bundle));
    const theirs = await start(RenderInternals.prepareServer({ ...quiet, webpackConfigOrServeUrl: bundle, port: null, remotionRoot: bundle, offthreadVideoThreads: 2, offthreadVideoCacheSizeInBytes: null, forceIPv4: false, sampleRate: 48000 }));
    const same = async (name: string, frame: number) => {
      const [a, b] = await Promise.all(
        [ours, theirs].map(async ({ serveUrl }) => {
          const src = `${serveUrl}/public/media/${encodeURIComponent(name)}`;
          const res = await fetch(`${serveUrl}/proxy?src=${encodeURIComponent(src)}&time=${frame / 30}&transparent=false&toneMapped=true`);
          assert.equal(res.status, 200);
          return Buffer.from(await res.arrayBuffer());
        }),
      );
      assert.ok(a.equals(b), `${name}, frame ${frame}`);
      return sha1(a);
    };
    const seen = [];
    for (const f of [0, 1, 17, 29]) seen.push(await same('plain & 100% ordinary.mp4', f));
    assert.equal(new Set(seen).size, 4); // four different pictures
    assert.equal(await same('turned.mp4', 17), seen[2]); // the turn is a note inside the stream, and nobody turns it
    assert.equal(ours.compositor.pid, null); // and the reader never had to start
    await same('plain & 100% ordinary.mp4', 59);
    await same('10 bit.mp4', 17);
    assert.notEqual(ours.compositor.pid, null);
    assert.deepEqual(fs.readdirSync(ours.downloadMap.downloadDir), []); // nothing was copied
    assert.equal(fs.readdirSync(theirs.downloadMap.downloadDir).length, 3);
  } finally {
    await Promise.all(servers.map((s) => s.closeServer(true)));
    fs.rmSync(bundle, { recursive: true, force: true });
  }
});
