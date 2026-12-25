import { loadFontFromInfo } from '@remotion/google-fonts/from-info';
import { getInfo as outfit } from '@remotion/google-fonts/Outfit';
import { getInfo as newsreader } from '@remotion/google-fonts/Newsreader';
import { getInfo as inter } from '@remotion/google-fonts/Inter';
import { getInfo as mono } from '@remotion/google-fonts/JetBrainsMono';
import { getInfo as openSans } from '@remotion/google-fonts/OpenSans';
import outfitFile from './fonts/Outfit-latin.woff2';
import newsreaderFile from './fonts/Newsreader-latin.woff2';
import interFile from './fonts/Inter-latin.woff2';
import monoFile from './fonts/JetBrainsMono-latin.woff2';
import openSansFile from './fonts/OpenSans-latin.woff2';

// The font files ship with the engine, so no page needs the network. They are the ones Google serves for
// the pinned @remotion/google-fonts (latin), one per family with every weight in it, license alongside.
const load = (info: Parameters<typeof loadFontFromInfo>[0], file: string, weights: string[]) =>
  loadFontFromInfo({ ...info, fonts: { normal: Object.fromEntries(weights.map((w) => [w, { latin: file }])) } }, 'normal', { weights, subsets: ['latin'] }).waitUntilDone();

// Loaded once at module scope. Remotion waits for these before rendering any frame, but anything that
// measures text has to await fontsReady itself: `document.fonts.ready` does not wait for them, because a
// font joins document.fonts only once its file has arrived.
export const fontsReady = Promise.all([
  load(outfit(), outfitFile, ['400', '500', '600', '700', '800', '900']),
  load(newsreader(), newsreaderFile, ['500', '600', '700']),
  load(inter(), interFile, ['400', '500', '600', '700', '800']),
  load(mono(), monoFile, ['400', '500', '700']),
  load(openSans(), openSansFile, ['400', '600']), // the telegram replica
]);
