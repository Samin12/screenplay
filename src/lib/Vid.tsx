import React, { useLayoutEffect, useRef, useState } from 'react';
import { OffthreadVideo, continueRender, delayRender, useCurrentFrame, useRemotionEnvironment, useVideoConfig } from 'remotion';
import type { VideoSample } from 'mediabunny';
import { holdClip, showClip } from './clips';

// Every video in the engine. In a render the page decodes the file itself and draws the frame on a canvas.
// OffthreadVideo asks Remotion's compositor for each frame as an uncompressed picture (6 MB at 1080p), which
// goes through Node and HTTP before Chrome can draw it. It still draws in Studio, and for what the page can't
// decode (ProRes, HDR) or would draw differently (transparency).

// `muted` is required: nothing here hands sound to the render. Sound goes through <Audio>.
type Props = { src: string; startFrom?: number; muted: true; style?: React.CSSProperties };

export const Vid: React.FC<Props> = (props) => (useRemotionEnvironment().isRendering ? <PageDecoded {...props} /> : <OffthreadVideo {...props} />);

const halves: HTMLCanvasElement[] = []; // scratch, one per halving

// The page skips pixels when it shows a canvas at under half its size, and thin strokes break up. So halve the
// picture until it is less than twice as big as it is shown, the way the browser does for an <img>.
const draw = (picture: VideoSample, canvas: HTMLCanvasElement) => {
  const { displayWidth: w, displayHeight: h } = picture;
  const box = canvas.getBoundingClientRect();
  const shown = Math.max(box.width / w, box.height / h) * window.devicePixelRatio;
  const steps = shown > 0 && shown < 0.5 ? Math.floor(Math.log2(1 / shown)) : 0;
  let from: HTMLCanvasElement | null = null;
  for (let i = Math.min(1, steps); i <= steps; i++) {
    const to = i === steps ? canvas : (halves[i] ??= document.createElement('canvas'));
    const [tw, th] = [w, h].map((n) => Math.max(1, Math.round(n / 2 ** i)));
    if (to.width !== tw) to.width = tw;
    if (to.height !== th) to.height = th;
    const g = to.getContext('2d', { alpha: false })!;
    if (from) g.drawImage(from, 0, 0, tw, th);
    else picture.draw(g, 0, 0, tw, th);
    from = to;
  }
};

const PageDecoded: React.FC<Props> = (props) => {
  const { src, startFrom = 0, style } = props;
  const { fps } = useVideoConfig();
  const frame = useCurrentFrame();
  const time = Math.max(0, (frame + startFrom) / fps);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const fallback = failed === src;

  useLayoutEffect(() => holdClip(src), [src]);

  useLayoutEffect(() => {
    if (fallback) return;
    const handle = delayRender(`decode ${src} at ${time.toFixed(3)}`);
    let live = true;
    // The cleanup lets the frame go, in the commit that mounts OffthreadVideo with its own hold.
    const giveUp = () => live && setFailed(src);
    showClip(src, time, (picture) => live && canvas.current && draw(picture, canvas.current)).then(
      (ok) => (ok ? continueRender(handle) : giveUp()),
      (e) => {
        if (live) console.error(`decoding ${src} in the page failed at ${time.toFixed(2)} s, so Remotion decodes it from here: ${e}`);
        giveUp();
      },
    );
    return () => {
      live = false;
      continueRender(handle);
    };
  }, [src, time, fallback]);

  return fallback ? <OffthreadVideo {...props} /> : <canvas ref={canvas} style={{ objectFit: 'contain', ...style }} />;
};
