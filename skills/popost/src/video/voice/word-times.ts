/**
 * Word times for a catalog voice that gives none (a voice that is free for a limited time, `"wordTimes": false`): the
 * captions and cuts of a narration follow each word only when something hears the spoken voice. Who hears, in this
 * order: a transcriber on this machine (the user's own, or the local one once `popost video transcriber prepare` put it
 * here), at no charge; else popost.ai's transcription, at its ordinary price, which the command shows the user with the
 * rest of its price before anything is spoken. A balance that does not cover it, or a user who declines it
 * (--no-word-times), leaves the voice-over as it is: the captions are then spread over each line.
 */
import type { Runtime } from '../../runtime';
import { accountBalance, quoteTranscription } from '../hosted-api';
import { hearsFree, syllablesOf, transcriberKind } from '../speech';
import type { PriceItem } from '../wallet';
import { hasHostedVoice, selectHostedVoice } from './hosted';

export const PREPARE_HINT = 'popost video transcriber prepare puts a transcriber on this machine (a download of about 1 GB; --light about 170 MB) that times the words at no charge';

/** Syllables a second of a narration, on the slow side, and a small cushion per clip: the estimate must not fall short. */
const SYLLABLES_A_SECOND = 3.2;
const LINE_PAUSE_SECONDS = 0.5;
/** Each trimmed line clip is heard on its own (no video silence padding): priced with headroom above the estimate. */
const MARGIN = 1.25;

/** Speaking speed factor for conservative quote sizing: slow speech stretches (< 1), fast speech never under-quotes (> 1). */
const quoteSpeed = (speed: number | undefined): number =>
  speed !== undefined && Number.isFinite(speed) && speed > 0 && speed < 1 ? speed : 1;

/** About how long one spoken line's unpadded clip lasts, in seconds: what its transcription will be priced on. */
const estimatedLineSeconds = (line: string, speed?: number): number =>
  Math.max(1, Math.ceil(((syllablesOf(line) / SYLLABLES_A_SECOND + LINE_PAUSE_SECONDS) / quoteSpeed(speed)) * MARGIN));

/** About how long `lines` last when spoken, in seconds: the sum of the unpadded clips sent to transcription. */
export const estimatedSpeechSeconds = (lines: readonly string[], speed?: number): number =>
  lines.map((l) => l.trim()).filter(Boolean).reduce((n, l) => n + estimatedLineSeconds(l, speed), 0);

export interface WordTimesPlan {
  /** What hearing the voice will cost: empty when a transcriber here hears it, or when nothing will. */
  items: PriceItem[];
  /** false: nothing hears the voice (declined, or the balance does not cover it): no transcriber is given to the speaking. */
  hear: boolean;
  /** For the command's notes: who times the words, or why nobody does and what would. */
  note?: string;
}

/** How the words of `lines` spoken in `voice` get their times. A voice that times its own words needs nothing. */
export const wordTimesPlan = async (rt: Runtime, lines: readonly string[], voice: string | undefined, o: { declined?: boolean; speed?: number } = {}): Promise<WordTimesPlan> => {
  const spoken = lines.map((l) => l.trim()).filter(Boolean);
  if (!hasHostedVoice(rt) || !spoken.length) return { items: [], hear: true };
  const chosen = await selectHostedVoice(rt, voice);
  if (chosen.wordTimes !== false) return { items: [], hear: true };
  const name = 'The voice ' + chosen.name + ' gives no word times';
  const kind = await transcriberKind(rt);
  if (hearsFree(kind)) return { items: [], hear: true, note: name + ': a transcriber on this machine hears it, at no charge.' };
  const spread = 'the captions are spread over each line instead of following each word';
  if (kind !== 'hosted') return { items: [], hear: false, note: name + ' and nothing here can hear it: ' + spread + '. ' + PREPARE_HINT + '.' };
  // Each non-empty line is transcribed as its own unpadded clip (retarget/speak.ts): quote per line so per-call minimums match.
  let seconds = 0;
  let credits = 0;
  for (const line of spoken) {
    const lineSeconds = estimatedLineSeconds(line, o.speed);
    seconds += lineSeconds;
    credits += await quoteTranscription(rt, lineSeconds);
  }
  if (o.declined) return { items: [], hear: false, note: name + ', and timing them with popost.ai (about ' + credits + ' credits) was declined with --no-word-times: ' + spread + '.' };
  const balance = await accountBalance(rt);
  if (balance !== undefined && balance < credits)
    return { items: [], hear: false, note: name + ', and the balance (' + balance + ') does not cover timing them with popost.ai (about ' + credits + ' credits): ' + spread + '. Tell the user: ' + PREPARE_HINT + '; or with credits popost.ai times them.' };
  return { items: [{ kind: 'transcription', what: 'timing the words of the voice-over in ' + chosen.name + ' (about ' + seconds + ' s across ' + spoken.length + ' line(s); this voice is free and gives no word times; ' + PREPARE_HINT + ', and --no-word-times goes without them)', seconds, credits }], hear: true };
};
