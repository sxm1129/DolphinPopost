#!/usr/bin/env node
/**
 * Downloads one file for `popost video transcriber prepare`, to the end or not at all.
 *
 *   node fetch.cjs <url> <file> <sha256> <bytes>
 *
 * The bytes go to <file>.part and the file appears only once all of them are there and their SHA-256 is the one asked
 * for. A download that stops is taken up where it stopped (an HTTP range), now or on the next run, eight times with a
 * growing wait; a server that ignores the range starts over. Progress is a line on standard output every few seconds.
 * Exit code 0: the file is there and checked. 1: it is not (the reason is on standard error; the part is kept for the
 * next try unless its checksum was wrong).
 */
'use strict';
const fs = require('node:fs');
const { createHash } = require('node:crypto');

const TRIES = 8;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30 * 60 * 1000;
const EVERY_MS = 5000;
const MB = 1024 * 1024;
const say = (line) => process.stdout.write(line + '\n');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fatal = (message) => Object.assign(new Error(message), { fatal: true });
const asFatal = (error) => fatal(error instanceof Error ? error.message : String(error));

const hashOf = (file) => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});

const sizeOf = (file) => { try { const st = fs.statSync(file); return st.isFile() ? st.size : 0; } catch { return 0; } };

const parseContentRange = (header, have, bytes) => {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((header || '').trim());
  if (!match) throw fatal('the server returned a 206 response without a valid Content-Range header');
  const start = Number(match[1]), end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) throw fatal('the server returned an invalid Content-Range header: ' + header);
  if (start !== have) throw fatal('the server returned Content-Range starting at ' + start + ', expected ' + have);
  if (total !== null && (!Number.isSafeInteger(total) || total !== bytes || end >= total)) throw fatal('the server returned Content-Range total ' + match[3] + ', expected ' + bytes);
  if (total === null && end >= bytes) throw fatal('the server returned Content-Range ending at ' + end + ', past expected ' + bytes + ' bytes');
  return end;
};

const fetchFollowed = async (url, have, signal) => {
  let current = new URL(url);
  for (let hops = 0; ; hops += 1) {
    const response = await fetch(current.href, {
      redirect: 'manual',
      headers: have ? { range: 'bytes=' + have + '-' } : {},
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      if (hops >= MAX_REDIRECTS) throw fatal('too many redirects');
      const location = response.headers.get('location');
      if (!location) throw fatal('the server redirected without a location');
      let next;
      try { next = new URL(location, current); } catch { throw fatal('the server redirected to an invalid URL'); }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw fatal('refusing redirect to unsupported protocol ' + next.protocol);
      if (current.protocol === 'https:' && next.protocol !== 'https:') throw fatal('refusing insecure redirect from https to http');
      current = next;
      continue;
    }
    return response;
  }
};

const finishOut = (out, failed) => new Promise((resolve) => {
  if (out.closed) return resolve();
  out.once('close', resolve);
  if (failed || out.destroyed) {
    if (!out.destroyed) out.destroy();
  } else {
    out.end();
  }
});

/** One request from where the part ends; resolves when the response ends, however far it got. */
const pull = async (url, part, bytes, state) => {
  const have = sizeOf(part);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('download timed out')), TIMEOUT_MS);
  timer.unref?.();
  let reader = null, out = null, writeError = null, failed = false, removePart = false;
  try {
    const response = await fetchFollowed(url, have, controller.signal);
    if (response.status === 416) {
      await response.body?.cancel().catch(() => {});
      if (have > 0 && !state.reset416) {
        state.reset416 = true;
        fs.rmSync(part, { force: true });
        return 'reset';
      }
      throw fatal('the server answered 416');
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error('the server answered ' + response.status);
    }
    let resumed = false, limit = bytes;
    if (response.status === 206) {
      const rangeEnd = parseContentRange(response.headers.get('content-range'), have, bytes);
      resumed = have > 0;
      limit = Math.min(bytes, rangeEnd + 1);
    }
    out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
    let rejectPending = null;
    out.on('error', (err) => {
      if (!writeError) writeError = err;
      controller.abort(err);
      if (rejectPending) {
        const reject = rejectPending;
        rejectPending = null;
        reject(err);
      }
    });
    const writeChunk = (chunk) => new Promise((resolve, reject) => {
      if (writeError) return reject(writeError);
      if (out.write(chunk)) return resolve();
      const cleanup = () => {
        out.off('drain', onDrain);
        out.off('close', onClose);
        if (rejectPending === onErr) rejectPending = null;
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onClose = () => { cleanup(); reject(writeError || new Error('output stream closed unexpectedly')); };
      const onErr = (err) => { cleanup(); reject(err); };
      rejectPending = onErr;
      out.once('drain', onDrain);
      out.once('close', onClose);
    });
    reader = response.body.getReader();
    let got = resumed ? have : 0, told = Date.now();
    for (;;) {
      if (writeError) throw writeError;
      const { done, value } = await reader.read();
      if (writeError) throw writeError;
      if (done) break;
      if (got + value.byteLength > limit) {
        removePart = true;
        throw fatal(got + value.byteLength > bytes
          ? 'the server sent more than the expected ' + bytes + ' bytes'
          : 'the server sent more bytes than its Content-Range promised');
      }
      await writeChunk(value);
      got += value.byteLength;
      if (Date.now() - told >= EVERY_MS) { told = Date.now(); say('  ' + Math.round(got / MB) + ' of ' + Math.round(bytes / MB) + ' MB'); }
    }
    return 'ok';
  } catch (error) {
    failed = true;
    throw writeError ? asFatal(writeError) : error;
  } finally {
    clearTimeout(timer);
    if (reader) {
      if (failed) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (out) await finishOut(out, failed);
    if (removePart) { try { fs.rmSync(part, { force: true }); } catch {} }
    if (!failed && writeError) throw asFatal(writeError);
  }
};

const main = async () => {
  const [url, file, sha256, size] = process.argv.slice(2);
  const bytes = Number(size);
  if (!url || !file || !/^[0-9a-f]{64}$/.test(sha256 || '') || !(bytes > 0) || !Number.isSafeInteger(bytes)) { process.stderr.write('usage: fetch.cjs <url> <file> <sha256> <bytes>\n'); return 2; }
  let parsed;
  try { parsed = new URL(url); } catch { process.stderr.write('usage: fetch.cjs <url> <file> <sha256> <bytes>\n'); return 2; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { process.stderr.write('refusing unsupported protocol ' + parsed.protocol + '\n'); return 2; }
  const part = file + '.part';
  if (sizeOf(part) > bytes) fs.rmSync(part, { force: true });
  let last = '';
  const state = { reset416: false };
  for (let attempt = 1; attempt <= TRIES && sizeOf(part) < bytes; attempt += 1) {
    try {
      const outcome = await pull(parsed.href, part, bytes, state);
      if (outcome === 'reset') {
        last = 'the server answered 416';
        say('  the server answered 416; starting over from 0 MB');
        attempt -= 1;
        continue;
      }
    } catch (error) {
      last = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
      if (error && typeof error === 'object' && error.fatal) break;
    }
    if (sizeOf(part) < bytes && attempt < TRIES) { say('  the download stopped at ' + Math.round(sizeOf(part) / MB) + ' MB (' + (last || 'the connection closed') + '); going on in ' + attempt * 3 + ' s'); await sleep(attempt * 3000); }
  }
  if (sizeOf(part) !== bytes) { process.stderr.write('The download did not finish: ' + Math.round(sizeOf(part) / MB) + ' of ' + Math.round(bytes / MB) + ' MB' + (last ? ' (' + last + ')' : '') + '. Run the same command again: it goes on from there.\n'); return 1; }
  const found = await hashOf(part);
  if (found !== sha256) { fs.rmSync(part, { force: true }); process.stderr.write('The downloaded file is not the expected one (its checksum differs), so it was deleted. Run the same command again.\n'); return 1; }
  fs.renameSync(part, file);
  return 0;
};

main().then((code) => process.exit(code), (error) => { process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n'); process.exit(1); });
