import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { tracker } from '../media/face.ts';
import { tmpDir, which } from '../media/util.ts';
import { REPO } from '../util.ts';

const dir = tmpDir('screenplay-face-');

describe('tracker: face.swift, built once', () => {
  const [cache, bin, log] = ['cache', 'bin', 'builds'].map((f) => path.join(dir, f));
  /** Stand-ins for Apple's tools, first on the PATH. This swiftc "builds" by copying the source it is given. */
  const fake = (name: string, script: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const swiftc = `echo built >> "${log}"; cat > "$3"`;
  fs.mkdirSync(bin);
  fake('sw_vers', 'echo 26A1');
  fake('xcrun', 'echo 26A2');
  fake('swiftc', swiftc);
  const PATH = process.env.PATH;
  before(() => void (process.env.PATH = `${bin}:${PATH}`));
  after(() => void (process.env.PATH = PATH));

  it('is reused until the source, macOS or the SDK changes', () => {
    const first = tracker('one', cache);
    assert.equal(tracker('one', cache), first);
    const edited = tracker('two', cache);
    assert.equal(fs.readFileSync(edited!, 'utf8'), 'two');
    fake('sw_vers', 'echo 26B1');
    const macos = tracker('two', cache);
    fake('xcrun', 'echo 26B2');
    const sdk = tracker('two', cache);
    assert.equal(fs.readFileSync(log, 'utf8'), 'built\n'.repeat(4));
    // four builds, four names, and no temp file left next to them
    assert.deepEqual(fs.readdirSync(cache).sort(), [first, edited, macos, sdk].map((f) => path.basename(f!)).sort());
  });

  it('a failed build is never used', () => {
    fake('swiftc', 'echo half > "$3"; exit 1');
    assert.equal(tracker('three', cache), null);
    fake('swiftc', swiftc);
    assert.equal(fs.readFileSync(tracker('three', cache)!, 'utf8'), 'three');
    assert.equal(tracker('three', path.join(log, 'cache')), null); // a cache folder that can't be made
  });
});

describe('face.swift', { skip: !which('swiftc') || !which('ffmpeg') }, () => {
  it('gets every frame, also where the picture stands still or macOS never answers', () => {
    // 4 s in which the head in a still moves left by an eighth of the picture every second, with no frames from 2.1 to 2.9 s.
    const video = path.join(dir, 'aroll.mp4');
    const still = path.join(REPO, 'docs/images/closing.jpg');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-loop', '1', '-framerate', '30', '-t', '4', '-i', still, '-vf', "crop=800:900:'100*t':0,select='not(between(t,2.1,2.9))'", '-pix_fmt', 'yuv420p', video], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const rows = (cmd: string) => spawnSync(cmd, [video, '5'], { encoding: 'utf8', timeout: 60_000 }).stdout;
    const all = rows(tracker()!);
    const found = all.trim().split('\n').map((l) => l.split(' ').map(Number));
    assert.equal(found.length, 20);
    found.forEach(([t, x], k) => {
      assert.equal(t, k / 5);
      const shown = t > 2 && t < 3 ? 2.07 : t;
      assert.ok(Math.abs(x - (found[0][1] - shown / 8)) < 0.012, `face at ${x} after ${t} s`); // one sample off is 0.025
    });

    // The same program with a generator that never answers for the frame at 1 s.
    const flaky = path.join(dir, 'flaky');
    const source = fs.readFileSync(path.join(REPO, 'cli/media/face.swift'), 'utf8');
    const patched = source.replace('AVAssetImageGenerator(asset', 'Flaky(asset').replace('.now() + 30)', '.now() + 1)');
    assert.match(patched, /Flaky\(asset.*now\(\) \+ 1\)/s);
    fs.writeFileSync(`${flaky}.swift`, `${patched}
class Flaky: AVAssetImageGenerator {
  override func generateCGImagesAsynchronously(forTimes times: [NSValue], completionHandler: @escaping AVAssetImageGeneratorCompletionHandler) {
    super.generateCGImagesAsynchronously(forTimes: times) { asked, image, actual, result, error in
      if asked.seconds != 1 { completionHandler(asked, image, actual, result, error) }
    }
  }
}`);
    const built = spawnSync('swiftc', [`${flaky}.swift`, '-o', flaky], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    assert.equal(rows(flaky), all);
  });
});
