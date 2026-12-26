import { ALL_FORMATS, Input, UrlSource, VideoSampleSink, type VideoSample } from 'mediabunny';

// Decodes video files inside the page (WebCodecs, the machine's own decoder) for <Vid>. Each render tab
// reads a file by itself and steps through it, so going on by a few frames never starts at a keyframe again.

const JUMP = 3; // s: further ahead than this, go to the nearest keyframe instead of decoding all the way
const CURSORS = 3; // read positions kept per file: the same clip can be on screen at different times

// `clock`: the file counts time in steps of 1/clock s, and each frame starts on one (WebM and MKV: 1/1000 s).
type Sink = Pick<VideoSampleSink, 'samples'> & { clock: number };
type Use = (frame: VideoSample) => void;

// One read position in one file. Calls run one after the other.
class Cursor {
  at = -1; // s: the time last asked for
  private sink: Sink;
  private iter: ReturnType<Sink['samples']> | null = null;
  private cur: VideoSample | null = null;
  private next: VideoSample | null = null;
  private last: Promise<unknown> = Promise.resolve();

  constructor(sink: Sink) {
    this.sink = sink;
  }

  show(t: number, use: Use): Promise<boolean> {
    this.at = t;
    return this.inTurn(async () => {
      try {
        // No next frame: the video is over, and its last frame stays up without reading the file again.
        if (!this.cur || t < this.cur.timestamp || (this.next && t > this.next.timestamp + JUMP)) await this.seek(t);
        while (this.next && this.next.timestamp <= t) {
          this.cur?.close();
          [this.cur, this.next] = [this.next, null];
          this.next = await this.pull();
        }
        if (this.cur) use(this.cur);
        return !!this.cur;
      } catch (e) {
        await this.drop(); // the next call seeks again; it must never show the frame this one stopped at
        throw e;
      }
    });
  }

  close = () => this.inTurn(() => this.drop());

  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const run = this.last.then(job);
    this.last = run.catch(() => {});
    return run;
  }

  private async seek(t: number) {
    await this.drop();
    this.iter = this.sink.samples(t); // starts with the frame on screen at t; past the end, with the last one
    this.cur = await this.pull();
    this.next = await this.pull();
  }

  private async pull(): Promise<VideoSample | null> {
    const r = await this.iter!.next();
    return r.done ? null : r.value;
  }

  private async drop() {
    const { iter, cur, next } = this;
    this.iter = this.cur = this.next = null;
    cur?.close();
    next?.close();
    await iter?.return();
  }
}

// One file, for as long as something on screen shows it.
export class Clip {
  users = 0;
  private sink: Promise<Sink | null>; // null: not a video the page can decode
  private dispose: () => void;
  private cursors: Cursor[] = []; // least recently used first

  constructor(sink: Promise<Sink | null>, dispose: () => void) {
    this.sink = sink;
    this.dispose = dispose;
  }

  /** Runs `use` with the frame on screen at `t` seconds: the last one that has started. False: can't decode it. */
  async show(t: number, use: Use): Promise<boolean> {
    const sink = await this.sink;
    if (!sink) return false;
    // A frame due at 66.67 ms starts at 67 in a WebM. Go to the nearest step of the file's clock first, as Remotion's
    // compositor does, or every third frame of a 30 fps WebM shows the one before.
    t = Math.round(t * sink.clock) / sink.clock;
    const behind = this.cursors.filter((c) => c.at <= t && t - c.at <= JUMP).sort((a, b) => b.at - a.at)[0];
    const cursor = behind ?? (this.cursors.length < CURSORS ? new Cursor(sink) : this.cursors[0]);
    this.cursors = [...this.cursors.filter((c) => c !== cursor), cursor];
    return cursor.show(t, use);
  }

  async close() {
    await Promise.allSettled(this.cursors.map((c) => c.close()));
    this.dispose();
  }
}

const open = (src: string): Clip => {
  const input = new Input({ source: new UrlSource(src), formats: ALL_FORMATS });
  const sink = async () => {
    const track = await input.getPrimaryVideoTrack();
    // HDR needs Remotion's tone mapping. A see-through video it draws solid; here it would fade to black.
    if (!track || !(await track.canDecode()) || (await track.hasHighDynamicRange()) || (await track.canBeTransparent())) return null;
    return Object.assign(new VideoSampleSink(track), { clock: await track.getTimeResolution() });
  };
  // A file that can't be opened goes to Remotion too, which stops the render and says what is wrong with it.
  return new Clip(sink().catch(() => null), () => input.dispose());
};

const clips = new Map<string, Clip>();

/** Keeps `src` open until the returned function is called. The last one to let go frees its decoder and memory. */
export const holdClip = (src: string) => {
  const clip = clips.get(src) ?? open(src);
  clips.set(src, clip);
  clip.users++;
  return () => {
    if (--clip.users > 0) return;
    clips.delete(src);
    void clip.close();
  };
};

/** `Clip.show` on a file that is held open. */
export const showClip = (src: string, t: number, use: Use) => clips.get(src)!.show(t, use);
