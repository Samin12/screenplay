import React, { useLayoutEffect, useRef, useState } from 'react';
import { OffthreadVideo, continueRender, delayRender, useCurrentFrame, useRemotionEnvironment, useVideoConfig } from 'remotion';
import { holdClip, showClip } from './clips';

// Every video in the engine. In a render the page decodes the file itself and draws the frame on a canvas.
// OffthreadVideo asks Remotion's compositor for each frame as an uncompressed picture (6 MB at 1080p), which
// goes through Node and HTTP before Chrome can draw it. It still draws in Studio, and for what the page can't
// decode (ProRes, HDR).

// `muted` is required: nothing here hands sound to the render. Sound goes through <Audio>.
type Props = { src: string; startFrom?: number; muted: true; style?: React.CSSProperties };

export const Vid: React.FC<Props> = (props) => (useRemotionEnvironment().isRendering ? <PageDecoded {...props} /> : <OffthreadVideo {...props} />);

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
    showClip(src, time, (picture) => {
      const c = canvas.current;
      if (!live || !c) return;
      if (c.width !== picture.displayWidth) c.width = picture.displayWidth;
      if (c.height !== picture.displayHeight) c.height = picture.displayHeight;
      picture.draw(c.getContext('2d', { alpha: false })!, 0, 0, c.width, c.height);
    }).then(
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
