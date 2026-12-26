// Draws one frame of a timeline: Remotion's own still renderer, minus most of its waiting.
//
// `selectComposition` + `renderStill` load the page twice, and their server copies every video on screen (the whole
// A-roll) into a temp folder, probes its sound, then decodes and converts every frame since the last keyframe. Here
// the page loads once, videos are read where they are, and of a plain one only the frame asked for is converted.
// The picture is the same, bit for bit.
//
// RenderInternals belongs to the pinned @remotion/renderer. cli/test/still.test.ts fails when an upgrade changes the
// pictures or starts copying again.

import fs from 'node:fs';
import path from 'node:path';
import { RenderInternals, type HeadlessBrowser } from '@remotion/renderer';
import { NoReactInternals } from 'remotion/no-react';
import { CHROMIUM, onBrowserLog } from './bundle.ts';
import { videoConfig } from '../src/lib/videoConfig.ts';
import type { Timeline } from '../src/types.ts';

const QUIET = { logLevel: 'error', indent: false, binariesDirectory: null } as const;

type Still = { bundle: string; browser: HeadlessBrowser; timeline: Timeline; frame: number; output: string; scale: number };

export async function drawStill({ bundle, browser, timeline, frame, output, scale }: Still): Promise<void> {
  const props = { timeline };
  const serialized = NoReactInternals.serializeJSONWithSpecialTypes({ data: props, indent: undefined, staticBase: null }).serializedString;
  const server = await openServer(bundle);
  try {
    await RenderInternals.internalRenderStill({
      ...QUIET,
      server,
      serveUrl: bundle,
      puppeteerInstance: browser,
      chromiumOptions: CHROMIUM,
      onBrowserLog,
      // what selectComposition loads a page to find out
      composition: { id: 'Main', ...videoConfig(timeline), props, defaultProps: {}, defaultCodec: null, defaultOutName: null, defaultVideoImageFormat: null, defaultPixelFormat: null, defaultProResProfile: null, defaultSampleRate: null },
      serializedInputPropsWithCustomSchema: serialized,
      serializedResolvedPropsWithCustomSchema: serialized,
      frame,
      output,
      scale,
      imageFormat: /\.jpe?g$/i.test(output) ? 'jpeg' : 'png',
      jpegQuality: 90,
      overwrite: true,
      // the rest is what renderStill fills in
      timeoutInMilliseconds: RenderInternals.DEFAULT_TIMEOUT,
      onLog: RenderInternals.defaultOnLog,
      onBrowserDownload: () => ({ version: null, onProgress: () => undefined }),
      chromeMode: 'headless-shell',
      envVariables: {},
      browserExecutable: null,
      cancelSignal: null,
      onArtifact: null,
      onDownload: null,
      port: null,
      offthreadVideoCacheSizeInBytes: null,
      offthreadVideoThreads: null,
      mediaCacheSizeInBytes: null,
      licenseKey: null,
      isProduction: null,
    });
  } finally {
    await server.closeServer(false).catch(() => {});
  }
}

/** Remotion's server for a bundle, except that it reads the videos in <bundle>/public where they are. */
export async function openServer(bundle: string) {
  const server = await RenderInternals.prepareServer({
    ...QUIET,
    webpackConfigOrServeUrl: bundle,
    port: null,
    remotionRoot: RenderInternals.findRemotionRoot(),
    offthreadVideoThreads: 2,
    offthreadVideoCacheSizeInBytes: null,
    forceIPv4: false,
    sampleRate: 48000,
  });
  const { compositor, downloadMap, serveUrl } = server;
  // Remotion looks here before it downloads a video from its own server: say that it already has.
  downloadMap.hasBeenDownloadedMap = new Proxy(downloadMap.hasBeenDownloadedMap, {
    get(downloaded, src: string) {
      if (downloaded[src] || !src.startsWith(`${serveUrl}/public/`)) return downloaded[src];
      const file = path.join(bundle, decodeURIComponent(new URL(src).pathname));
      return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? { [downloadMap.downloadDir]: file } : undefined;
    },
  });
  const read = compositor.executeCommand;
  compositor.executeCommand = async (command, params) => {
    if (command === 'ExtractFrame') {
      const { src, time, transparent } = params as { src: string; time: number; transparent: boolean };
      const frame = transparent ? null : await oneFrame(src, time).catch(() => null);
      if (frame) return frame;
    }
    return read(command, params);
  };
  return server;
}

// ---------- one frame of a video ----------

export type Stream = Record<string, unknown> & { width: number; height: number; time_base: string; avg_frame_rate: string };

// What a plain video says about itself. Remotion's reader has its own way with everything else (HDR, 10 bit, wide
// pixels, other colours), so that stays with the reader.
const BT709 = ['bt709', 'unknown', undefined];
const PLAIN: Record<string, unknown[]> = {
  codec_name: ['h264', 'hevc'],
  pix_fmt: ['yuv420p'],
  field_order: ['progressive', 'unknown', undefined],
  sample_aspect_ratio: ['1:1', undefined],
  color_range: ['tv', 'unknown', undefined],
  color_space: BT709,
  color_transfer: BT709,
  color_primaries: BT709,
};

/**
 * The tick on the file's own clock where the frame shown at `time` starts, if one ffmpeg gives the reader's picture of
 * it. Null: that's for the reader. `streams` are the file's video streams, as ffprobe lists them.
 */
export function plainFrame(streams: Stream[], time: number): number | null {
  const [s] = streams;
  if (streams.length !== 1 || !Object.entries(PLAIN).every(([k, ok]) => ok.includes(s[k]))) return null;
  if (s.color_space !== 'bt709' && s.height < 720) return null; // no colour tag: the reader takes a small one for SD
  if ((s.side_data_list as { side_data_type: string }[] | undefined)?.some((d) => d.side_data_type !== 'CPB properties')) return null; // turned, HDR
  if (s.r_frame_rate !== s.avg_frame_rate || Number(s.start_time) !== 0) return null; // variable rate, late start
  if (!(time < Number(s.duration) - 1)) return null; // near its end a file can lack frames, and the reader repeats one
  const [num, den] = s.time_base.split('/').map(Number);
  const [frames, seconds] = s.avg_frame_rate.split('/').map(Number);
  const tick = Math.round((time * den) / num);
  return tick % ((den * seconds) / (num * frames)) === 0 ? tick : null; // null between two frames, as in 24 fps video
}

// Remotion's own ffmpeg: the reader decodes and converts with the same libraries.
const ff = (bin: 'ffmpeg' | 'ffprobe', args: string[]) =>
  RenderInternals.callFf({ ...QUIET, bin, args: ['-v', 'error', ...args], cancelSignal: undefined, options: { encoding: null, stripFinalNewline: false } as object }) as unknown as Promise<{ stdout: Buffer; stderr: Buffer }>;

/** The picture the reader would send, from one ffmpeg. Null: ask the reader. */
export async function oneFrame(file: string, time: number): Promise<Buffer | null> {
  const probe = await ff('ffprobe', ['-select_streams', 'v', '-show_streams', '-of', 'json', file]);
  const { streams } = JSON.parse(String(probe.stdout)) as { streams: Stream[] };
  const tick = plainFrame(streams, time);
  if (tick === null) return null;
  const { width, height, time_base, avg_frame_rate } = streams[0];
  const [frames, seconds] = avg_frame_rate.split('/').map(Number);
  const { stdout, stderr } = await ff('ffmpeg', [
    ...['-nostdin', '-noautorotate'], // the reader ignores a rotation written inside the stream
    ...['-seek_timestamp', '1', '-ss', String(Math.max(0, time - seconds / frames / 2)), '-copyts', '-i', file], // from half a frame early
    ...['-map', '0:v', '-frames:v', '1', '-fps_mode', 'passthrough'],
    ...['-vf', 'scale=in_color_matrix=bt709:flags=bilinear,format=bgr24', '-c:v', 'rawvideo'], // the reader's conversion
    ...['-stats_enc_pre', 'pipe:2', '-stats_enc_pre_fmt', '{ptsi} {tbi}'], // says which tick the frame starts on
    ...['-f', 'image2pipe', 'pipe:1'],
  ]);
  // It has to be the very frame. A complaint from the decoder ends up here too.
  if (String(stderr).trim() !== `${tick} ${time_base}` || stdout.length !== width * height * 3) return null;
  return bmp(stdout, width, height);
}

/** The BMP the reader makes: 24 bits, rows from the bottom up, each padded to 4 bytes. */
function bmp(pixels: Buffer, width: number, height: number): Buffer {
  const row = width * 3;
  const padded = Math.ceil(row / 4) * 4;
  const out = Buffer.alloc(54 + padded * height);
  out.write('BM');
  out.writeUInt32LE(out.length, 2);
  out.writeUInt32LE(54, 10); // where the pixels start
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(width, 18);
  out.writeInt32LE(height, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(padded * height, 34);
  out.writeInt32LE(2835, 38); // 72 dpi
  out.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) pixels.copy(out, 54 + (height - 1 - y) * padded, y * row, (y + 1) * row);
  return out;
}
