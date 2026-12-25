import type { Timeline } from '../types';

// The video's length, fps and size all come from the compiled timeline. Shared with `screenplay still`, which takes
// them from here instead of loading a page to ask the composition.
export const videoConfig = (t: Timeline) => ({ durationInFrames: Math.max(1, t.durationInFrames), fps: t.fps, width: t.width, height: t.height });
