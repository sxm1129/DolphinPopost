/**
 * A result the user paid for (a music track, a line of speech) is downloaded from the signed link the platform gave
 * for it. A GET of that link changes nothing, so a download that fails on the way (a dropped connection, no answer in
 * time, a 5xx of the storage) is tried again, each try with its own time limit, at most DOWNLOAD_TRIES times. Only after
 * the last try does the error reach the command: it names the host and why, and ends with what the caller says the
 * user can do (for a paid result: the same command again downloads it again without a new charge).
 *
 * A 4xx is an answer and is never tried again: the link was refused, most often because it ran out, and the same
 * command again signs a new one. A host that blocks the address, and a turn the host ends, are not tried again either.
 */
import { isHostBlocked, networkReason } from '../core/error-text';
import { checkUrl, isTooLarge, readCapped, userAgent } from '../providers/api';
import { isLoopbackHost } from '../providers/base';
import { PopostApiError } from '../providers/errors';
import { sleep, timeoutSignal } from '../providers/time';
import type { Runtime } from '../runtime';
import { ToolError } from './tool';

/** How many times a download is tried in all. */
export const DOWNLOAD_TRIES = 3;
/** The pauses before the second and the third try. */
export const DOWNLOAD_PAUSES_MS: readonly number[] = [1_000, 3_000];
/** How long one try may take, to the last byte. */
export const DOWNLOAD_TRY_MS = 120_000;
const MAX_DOWNLOAD_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface PaidDownload {
  /** What is downloaded, as a message names it: "the music". */
  readonly what: string;
  /** The last sentence of the error: what the user can do now. */
  readonly again: string;
  /** The largest answer taken, in bytes. */
  readonly maxBytes: number;
  /** How long one try may take, in ms (DOWNLOAD_TRY_MS). */
  readonly tryMs?: number;
}

/** Why a try failed, and whether another try may help. */
interface Failure {
  readonly reason: string;
  readonly retry: boolean;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const once = async (rt: Runtime, url: string, o: PaidDownload, allowedLoopbackOrigin?: string): Promise<Uint8Array | Failure> => {
  const label = 'the link of ' + o.what;
  let current = new URL(url);
  let response: Response | undefined;
  const signal = timeoutSignal(rt, o.tryMs ?? DOWNLOAD_TRY_MS);
  try {
    for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop += 1) {
      response = await rt.fetch(current.href, { headers: { 'User-Agent': userAgent() }, redirect: 'manual', signal });
      if (!REDIRECT_STATUSES.has(response.status)) break;
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      if (!location || hop === MAX_DOWNLOAD_REDIRECTS) {
        return { reason: 'too many or invalid redirects', retry: false };
      }
      let nextHref: string;
      try {
        nextHref = new URL(location, current.href).href;
      } catch {
        return { reason: 'invalid redirect address', retry: false };
      }
      const next = new URL(checkUrl(nextHref, label));
      if (current.protocol === 'https:' && next.protocol === 'http:') {
        return { reason: 'redirect from https to http refused', retry: false };
      }
      if (isLoopbackHost(next.hostname) && (allowedLoopbackOrigin === undefined || next.origin !== allowedLoopbackOrigin)) {
        return { reason: 'redirect to loopback refused', retry: false };
      }
      current = next;
    }
    if (response?.ok) return await readCapped(response, o.maxBytes);
  } catch (error) {
    if (error instanceof PopostApiError) return { reason: error.message, retry: false };
    if (isTooLarge(error)) return { reason: 'it is larger than ' + o.maxBytes / 1048576 + ' MiB, more than it can be', retry: false };
    // The host ends the turn: no other try.
    if (rt.signal?.aborted) throw error;
    return { reason: networkReason(error, current.href), retry: !isHostBlocked(error) };
  }
  await response?.body?.cancel().catch(() => undefined);
  const status = response?.status ?? 0;
  if (status >= 500) return { reason: 'HTTP ' + status, retry: true };
  return { reason: 'HTTP ' + status + ': the link was refused, most likely because it ran out, and the same command signs a new one', retry: false };
};

/** The bytes at the signed `url`, tried again after a failure on the way; see the file header. */
export const downloadPaid = async (rt: Runtime, url: string, o: PaidDownload): Promise<Uint8Array> => {
  const href = checkUrl(url, 'the link of ' + o.what);
  const initial = new URL(href);
  const allowedLoopbackOrigin = isLoopbackHost(initial.hostname) ? initial.origin : undefined;
  for (let attempt = 1; ; attempt += 1) {
    const got = await once(rt, href, o, allowedLoopbackOrigin);
    if (got instanceof Uint8Array) return got;
    if (!got.retry || attempt >= DOWNLOAD_TRIES)
      throw new ToolError(capital(o.what) + ' could not be downloaded (' + got.reason + (attempt > 1 ? '; tried ' + attempt + ' times' : '') + '). ' + o.again);
    await sleep(rt, DOWNLOAD_PAUSES_MS[Math.min(attempt, DOWNLOAD_PAUSES_MS.length) - 1] ?? 0);
  }
};
