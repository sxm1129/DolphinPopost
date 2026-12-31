/** Cloud sync in the local editor service: routes, the account connection, status phases and the background pushes. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudService } from '../src/cloud/service';
import { readCloudRecord } from '../src/cloud/state';
import { Project } from '../src/core/project';
import { sha256 } from '../src/core/util';
import { login, parseDeviceGrant } from '../src/device-login';
import { PopostClient } from '../src/providers/api';
import { cloudEditor, cloudScene, DEVICE_CODE, DEVICE_TOKEN, deviceEditor, settled, USER_CODE, type CloudEditor, type DeviceEditor } from './cloud-helpers';
import { bodyJson, bodyText, get, post } from './editor-helpers';
import { err, KEY, type Json } from './image-helpers';

afterEach(() => {
  vi.useRealTimers();
});

const status = async (e: CloudEditor): Promise<Json> => bodyJson(await get(e.rt, e.state, '/api/cloud/status'));
const syncCalls = (e: CloudEditor) => e.stub.calls('POST', '/projects/sync');
const projectId = (e: CloudEditor) => e.project.manifest.projectId;

/** Save through the route, like the editor does. */
const save = async (e: CloudEditor, html: string) => {
  const { canvasRev } = bodyJson(await get(e.rt, e.state, '/api/project')) as { canvasRev: string };
  return post(e.rt, e.state, '/api/project', { pages: [{ id: 'p1', name: 'P1', width: 300, height: 400, html }], canvasRev });
};

const phase = async (e: CloudEditor): Promise<string> => (await status(e)).state as string;
const untilPhase = (e: CloudEditor, expected: string) => settled(async () => (await phase(e)) === expected, `phase ${expected}`);

describe('the editor page', () => {
  it('tells the editor which cloud mode this service is in, or nothing when cloud save is off', async () => {
    const anonymous = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    expect(bodyText(await get(anonymous.rt, anonymous.state, '/'))).toContain('"cloud":{"mode":"anonymous"}');
    const keyed = await cloudEditor();
    expect(bodyText(await get(keyed.rt, keyed.state, '/'))).toContain('"cloud":{"mode":"keyed"}');
    const off = await cloudEditor({ enabled: false });
    expect(bodyText(await get(off.rt, off.state, '/'))).not.toContain('"cloud"');
    expect((await status(off)).mode).toBe('off');
    expect((await post(off.rt, off.state, '/api/cloud/start', {})).status).toBe(409);
    expect((await post(off.rt, off.state, '/api/cloud/push', {})).status).toBe(409);
  });
});

describe('connecting the account from the editor', () => {
  const start = async (e: DeviceEditor, body: Record<string, unknown> = {}) => post(e.rt, e.state, '/api/cloud/start', body);
  const pendingFile = (e: DeviceEditor) => `${e.grantFile}.pending`;
  const exists = async (e: DeviceEditor, file: string) => (await e.rt.fs.stat(file)) !== null;
  /** Let one poll happen and wait until the service has dealt with its answer. */
  const poll = async (e: DeviceEditor) => {
    const before = e.site.polls;
    await settled(() => e.waiting() > 0, 'the wait before a poll');
    e.tick();
    await settled(() => e.site.polls > before, 'the poll');
  };
  const SECRETS = [DEVICE_TOKEN, DEVICE_CODE];

  it('starts the device authorization of popost auth login and waits, showing the code and its approval page', async () => {
    const e = await deviceEditor();
    expect(await status(e)).toEqual({ ok: true, mode: 'anonymous', state: 'idle', dirty: true });
    const response = await start(e, { lang: 'zh' });
    expect(response.status).toBe(200);
    const body = bodyJson(response) as Json;
    expect(body).toMatchObject({ ok: true, connected: false, authorizeUrl: `https://stub.popost.test/workspace/device?code=${USER_CODE}`, userCode: USER_CODE });
    expect(Math.abs(Date.parse(body.expiresAt) - Date.now() - 600_000)).toBeLessThan(60_000);
    expect(e.site).toMatchObject({ starts: 1, labels: ['CLI · test-machine'] });
    const waiting = await status(e);
    expect(waiting).toMatchObject({ mode: 'anonymous', state: 'waiting', connect: { authorizeUrl: body.authorizeUrl, userCode: USER_CODE, expiresAt: body.expiresAt } });
    // the request is saved where `popost auth login --no-wait` keeps it, and no answer carries what it holds
    const saved = JSON.parse(await e.rt.fs.readText(pendingFile(e))) as { userCode: string; privateKey: string };
    expect(saved.userCode).toBe(USER_CODE);
    for (const secret of [...SECRETS, saved.privateKey]) expect(JSON.stringify([body, waiting])).not.toContain(secret);
    expect(e.stub.requests).toHaveLength(0);
    e.state.cloud.dispose();
  });

  it('chooses the site by itself: nothing in the request redirects the connection', async () => {
    const e = await deviceEditor();
    const forged = { lang: '../evil', host: 'evil.test', port: 80, redirect: 'http://evil.test', site: 'https://evil.test', baseUrl: 'https://evil.test/api/open/v1' };
    const body = bodyJson(await start(e, forged)) as { authorizeUrl: string };
    expect(new URL(body.authorizeUrl).origin).toBe('https://stub.popost.test');
    expect(body.authorizeUrl).not.toContain('evil');
    e.state.cloud.dispose();
  });

  it('approved: the grant is saved, the service is keyed and the project is synced, with no credential in any answer', async () => {
    const e = await deviceEditor();
    await start(e, { lang: 'zh' });
    await poll(e);
    expect(await phase(e)).toBe('waiting');
    expect(syncCalls(e)).toHaveLength(0);
    e.site.outcome = 'approved';
    await poll(e);
    await untilPhase(e, 'saved');
    const saved = await status(e);
    expect(saved).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1', manageUrl: 'https://stub.popost.test/account/api-keys' });
    expect(saved).not.toHaveProperty('connect');
    expect(syncCalls(e)).toHaveLength(1);
    expect(syncCalls(e)[0]!.headers.authorization).toBe(`Bearer ${DEVICE_TOKEN}`);
    expect(syncCalls(e)[0]!.json!.locale).toBe('zh');
    const grant = parseDeviceGrant(await e.rt.fs.readText(e.grantFile));
    expect(grant).toMatchObject({ baseUrl: 'https://stub.popost.test/api/open/v1', deviceCode: DEVICE_CODE });
    expect(await exists(e, pendingFile(e))).toBe(false);
    for (const secret of [...SECRETS, grant.privateKey]) {
      expect(JSON.stringify(saved)).not.toContain(secret);
      expect(e.rt.stdoutText() + e.rt.err.join('')).not.toContain(secret);
    }
    // connected: the button no longer starts anything, and later saves sync like any keyed service
    expect((await start(e)).status).toBe(409);
    expect(e.waiting()).toBe(0);
  });

  it('declined: no connection is kept, the button says so, and a new start asks for a new code', async () => {
    const e = await deviceEditor();
    await start(e);
    e.site.outcome = 'denied';
    await poll(e);
    await untilPhase(e, 'failed');
    expect(await status(e)).toMatchObject({ mode: 'anonymous', state: 'failed', error: { code: 'CONNECT_DENIED' } });
    expect(await exists(e, e.grantFile)).toBe(false);
    expect(await exists(e, pendingFile(e))).toBe(false);
    expect(e.stub.requests).toHaveLength(0);
    e.site.outcome = 'pending';
    expect(bodyJson(await start(e))).toMatchObject({ ok: true, connected: false });
    expect(e.site.starts).toBe(2);
    expect(await phase(e)).toBe('waiting');
    e.state.cloud.dispose();
  });

  it('expired: by the site\'s answer or by the clock, the wait ends in CONNECT_EXPIRED and nothing is kept', async () => {
    const bySite = await deviceEditor();
    await start(bySite);
    bySite.site.outcome = 'expired';
    await poll(bySite);
    await untilPhase(bySite, 'failed');
    expect(await status(bySite)).toMatchObject({ mode: 'anonymous', error: { code: 'CONNECT_EXPIRED' } });
    expect(await exists(bySite, bySite.grantFile)).toBe(false);
    const byClock = await deviceEditor();
    byClock.site.expiresIn = 0;
    await start(byClock);
    await untilPhase(byClock, 'failed');
    expect(await status(byClock)).toMatchObject({ error: { code: 'CONNECT_EXPIRED' } });
    expect(byClock.site.polls).toBe(0);
  });

  it('resumes the request popost auth login --no-wait left: the same code, no second request', async () => {
    const e = await deviceEditor();
    await login(e.rt, undefined, true, true);
    expect(e.site.starts).toBe(1);
    const before = await e.rt.fs.readText(pendingFile(e));
    expect(bodyJson(await start(e))).toMatchObject({ connected: false, userCode: USER_CODE });
    expect(e.site.starts).toBe(1);
    expect(await e.rt.fs.readText(pendingFile(e))).toBe(before);
    e.site.outcome = 'approved';
    await poll(e);
    await untilPhase(e, 'saved');
    expect(parseDeviceGrant(await e.rt.fs.readText(e.grantFile)).publicKey).toBe((JSON.parse(before) as { publicKey: string }).publicKey);
  });

  it('finds an approval given while no editor was waiting, even after the code expired', async () => {
    const e = await deviceEditor();
    await login(e.rt, undefined, true, true);
    const pending = JSON.parse(await e.rt.fs.readText(pendingFile(e))) as Record<string, unknown>;
    await e.rt.fs.writeFile(pendingFile(e), JSON.stringify({ ...pending, expiresAt: Date.now() - 1 }));
    e.site.outcome = 'approved';
    expect(bodyJson(await start(e))).toEqual({ ok: true, connected: true });
    expect(e.site.starts).toBe(1);
    await untilPhase(e, 'saved');
    expect(await status(e)).toMatchObject({ mode: 'keyed', state: 'saved' });
    expect(await exists(e, pendingFile(e))).toBe(false);
  });

  it('keeps waiting through a dropped connection, and stops when the service closes', async () => {
    const e = await deviceEditor();
    await start(e);
    e.site.pollFailures = 1;
    await poll(e);
    expect(await phase(e)).toBe('waiting');
    await poll(e);
    expect(e.site.polls).toBe(2);
    e.state.cloud.dispose();
    await settled(() => e.waiting() > 0);
    e.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(e.site.polls).toBe(2);
    // the request itself stays for a later resume
    expect(await exists(e, pendingFile(e))).toBe(true);
  });

  it('two editors waiting on one request: the one that loses the race is connected too, not failed', async () => {
    const e = await deviceEditor();
    await start(e);
    // the other editor (or `popost auth login`) finishes the same request: the grant appears and the request is used up
    const pending = JSON.parse(await e.rt.fs.readText(pendingFile(e))) as Record<string, unknown>;
    e.site.outcome = 'approved';
    await e.rt.fs.writeFile(`${e.grantFile}.tmp`, JSON.stringify({ baseUrl: pending.baseUrl, deviceCode: pending.deviceCode, publicKey: pending.publicKey, privateKey: pending.privateKey }));
    await e.rt.fs.rename(`${e.grantFile}.tmp`, e.grantFile);
    await e.rt.fs.rm(pendingFile(e));
    e.site.outcome = 'expired';
    await settled(() => e.waiting() > 0);
    e.tick();
    await untilPhase(e, 'saved');
    expect(await status(e)).toMatchObject({ mode: 'keyed', state: 'saved' });
    expect(await status(e)).not.toHaveProperty('error');
    expect(e.site.polls).toBe(0);
  });

  it('says why when no connection can be kept here: no user storage, or POPOST_API_KEY selects the account', async () => {
    const hosted = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    const refused = await post(hosted.rt, hosted.state, '/api/cloud/start', {});
    expect(refused.status).toBe(400);
    expect(String(bodyJson(refused).error)).toContain('persistent user storage');
    expect(await phase(hosted)).toBe('idle');
    const keyed = await deviceEditor({ env: { POPOST_API_KEY: KEY }, explicitApiKey: true, loginOnly: true });
    const answer = await start(keyed);
    expect(answer.status).toBe(400);
    expect(String(bodyJson(answer).error)).toContain('POPOST_API_KEY');
    expect(bodyText(answer)).not.toContain(KEY);
    expect(keyed.site.starts).toBe(0);
  });

  it('--cloud login holds a service with a stored key in anonymous mode until an account is connected from it', async () => {
    const e = await deviceEditor({ env: { POPOST_API_KEY: KEY }, loginOnly: true });
    expect((await status(e)).mode).toBe('anonymous');
    await start(e);
    e.site.outcome = 'approved';
    await poll(e);
    await untilPhase(e, 'saved');
    expect((await status(e)).mode).toBe('keyed');
  });

  it('is refused when an account is already connected (the project syncs by itself)', async () => {
    const e = await cloudEditor();
    expect((await post(e.rt, e.state, '/api/cloud/start', {})).status).toBe(409);
  });

  it('a push without an account answers LOGIN_REQUIRED and sends nothing', async () => {
    const e = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    const response = await post(e.rt, e.state, '/api/cloud/push', {});
    expect(response.status).toBe(409);
    expect(bodyJson(response)).toMatchObject({ ok: false, mode: 'anonymous', state: 'idle', error: { code: 'LOGIN_REQUIRED' } });
    expect(e.stub.requests).toHaveLength(0);
  });

  it('the old one-project upload login is gone: no callback route, no done page', async () => {
    const e = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    expect((await get(e.rt, e.state, '/api/cloud/callback', { query: `code=${'C'.repeat(43)}&state=${'S'.repeat(43)}` })).status).toBe(404);
    expect((await get(e.rt, e.state, '/cloud-done.html')).status).toBe(404);
  });
});

describe('keyed mode', () => {
  it('pushes on demand and reports the deck', async () => {
    const e = await cloudEditor();
    expect(await status(e)).toMatchObject({ mode: 'keyed', state: 'idle', dirty: true });
    const pushed = bodyJson(await post(e.rt, e.state, '/api/cloud/push', { lang: 'zh' }));
    expect(pushed).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1' });
    expect(String(pushed.webUrl)).toContain('/zh/');
    expect(syncCalls(e)[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(pushed)).not.toContain(KEY);
  });

  it('syncs once after saves go quiet for three seconds, never inside a save', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const e = await cloudEditor();
    await post(e.rt, e.state, '/api/cloud/push', {});
    expect(syncCalls(e)).toHaveLength(1);
    const first = await save(e, '<div class="post">one</div>');
    expect(first.status).toBe(200);
    expect(syncCalls(e)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    await save(e, '<div class="post">two</div>');
    await vi.advanceTimersByTimeAsync(2999);
    expect(syncCalls(e)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await untilPhase(e, 'saved');
    expect(syncCalls(e)).toHaveLength(2);
    expect(await status(e)).toMatchObject({ dirty: false });
  });

  it('serializes pushes: a save during an upload waits its turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let open: () => void = () => undefined;
    let gate: Promise<void> | null = null;
    let running = 0;
    let peak = 0;
    const e = await cloudEditor({
      fetchHandler: (stub) => async (request) => {
        if (!new URL(request.url).pathname.endsWith('/projects/sync')) return stub.fetch(request);
        running += 1;
        peak = Math.max(peak, running);
        if (gate) await gate;
        const response = await stub.fetch(request);
        running -= 1;
        return response;
      },
    });
    gate = new Promise<void>((resolve) => (open = resolve));
    await save(e, '<div class="post">one</div>');
    await vi.advanceTimersByTimeAsync(3000);
    await settled(() => running === 1);
    await save(e, '<div class="post">two</div>');
    await vi.advanceTimersByTimeAsync(3000);
    open();
    gate = null;
    await settled(async () => syncCalls(e).length === 2 && (await phase(e)) === 'saved');
    expect(peak).toBe(1);
    expect(await status(e)).toMatchObject({ dirty: false });
  });

  it('a failing sync never fails a save; the next save tries again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const e = await cloudEditor();
    e.stub.set('POST', '/projects/sync', err(500, 'INTERNAL_ERROR', 'boom'));
    expect((await save(e, '<div class="post">one</div>')).status).toBe(200);
    await vi.advanceTimersByTimeAsync(3000);
    await untilPhase(e, 'failed');
    e.stub.clear('POST', '/projects/sync');
    expect((await save(e, '<div class="post">two</div>')).status).toBe(200);
    await vi.advanceTimersByTimeAsync(3000);
    await untilPhase(e, 'saved');
  });

  it('stops syncing on its own after a conflict until the user overwrites', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const e = await cloudEditor();
    await post(e.rt, e.state, '/api/cloud/push', {});
    e.stub.editOnWeb(projectId(e));
    await save(e, '<div class="post">local</div>');
    await vi.advanceTimersByTimeAsync(3000);
    await untilPhase(e, 'conflict');
    const before = syncCalls(e).length;
    await save(e, '<div class="post">local again</div>');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(syncCalls(e)).toHaveLength(before);
    const forced = bodyJson(await post(e.rt, e.state, '/api/cloud/push', { force: true }));
    expect(forced).toMatchObject({ state: 'saved' });
  });

  it('syncs once when the service starts if the project changed since the last sync, and not otherwise', async () => {
    const e = await cloudEditor();
    e.state.cloud.autoStart();
    await untilPhase(e, 'saved');
    expect(syncCalls(e)).toHaveLength(1);
    e.state.cloud.autoStart();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(syncCalls(e)).toHaveLength(1);
  });

  it('does not sync by itself without a key or with cloud save off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const options of [{ env: { POPOST_API_KEY: '' } }, { enabled: false }]) {
      const e = await cloudEditor(options);
      e.state.cloud.autoStart();
      await save(e, '<div class="post">x</div>');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(e.stub.requests).toHaveLength(0);
    }
  });
});

describe('the account switch', () => {
  const ME = { user: { id: 'u1', name: 'Tester' } };
  const meCalls = (e: CloudEditor) => e.stub.calls('GET', '/me');
  /** A clock the test moves: the 30 s of the switch cache are counted on it. */
  const clocked = async (cloudSync?: { enabled: boolean }) => {
    const clock = { at: Date.UTC(2026, 11, 2, 12) };
    const e = await cloudEditor({ now: () => new Date(clock.at) });
    e.stub.me = { ...ME, ...(cloudSync ? { cloudSync } : {}) };
    return { e, clock };
  };

  it('off: the service is paused, says where to turn it on, and sends nothing on its own or on demand', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { e } = await clocked({ enabled: false });
    expect(await status(e)).toEqual({ ok: true, mode: 'paused', state: 'idle', dirty: true, manageUrl: 'https://stub.popost.test/account/api-keys' });
    e.state.cloud.autoStart();
    expect((await save(e, '<div class="post">one</div>')).status).toBe(200);
    await vi.advanceTimersByTimeAsync(10_000);
    const response = await post(e.rt, e.state, '/api/cloud/push', { force: true });
    expect(response.status).toBe(409);
    expect(bodyJson(response)).toMatchObject({ ok: false, mode: 'paused', state: 'idle', error: { code: 'CLOUD_SYNC_OFF' } });
    expect(String((bodyJson(response) as Json).error.message)).toContain('https://stub.popost.test/account/api-keys');
    expect(syncCalls(e)).toHaveLength(0);
    expect(e.stub.calls('POST', '/uploads')).toHaveLength(0);
    // the editor page is told, and a login is not what is missing
    expect(bodyText(await get(e.rt, e.state, '/'))).toContain('"cloud":{"mode":"paused"}');
    expect((await post(e.rt, e.state, '/api/cloud/start', {})).status).toBe(409);
  });

  it('a platform from before the switch (no field in /me), and one that cannot be reached, mean on', async () => {
    const old = await clocked();
    expect(await status(old.e)).toMatchObject({ mode: 'keyed', manageUrl: 'https://stub.popost.test/account/api-keys' });
    expect(bodyJson(await post(old.e.rt, old.e.state, '/api/cloud/push', {}))).toMatchObject({ ok: true, mode: 'keyed', state: 'saved' });
    const unreachable = await cloudEditor({
      fetchHandler: (stub) => async (request) => {
        if (new URL(request.url).pathname.endsWith('/me')) throw new TypeError('fetch failed');
        return stub.fetch(request);
      },
    });
    expect(await status(unreachable)).toMatchObject({ mode: 'keyed' });
    expect(bodyJson(await post(unreachable.rt, unreachable.state, '/api/cloud/push', {}))).toMatchObject({ ok: true, state: 'saved' });
  });

  it('reads /me at most every 30 seconds, and keeps the last answer when a later read fails', async () => {
    const { e, clock } = await clocked({ enabled: false });
    for (let i = 0; i < 5; i++) expect((await status(e)).mode).toBe('paused');
    expect(meCalls(e)).toHaveLength(1);
    clock.at += 29_000;
    await status(e);
    expect(meCalls(e)).toHaveLength(1);
    clock.at += 2_000;
    e.stub.set('GET', '/me', err(500, 'INTERNAL_ERROR', 'boom'));
    expect((await status(e)).mode).toBe('paused');
    expect(meCalls(e)).toHaveLength(2);
    e.stub.clear('GET', '/me');
    await status(e);
    expect(meCalls(e)).toHaveLength(2);
  });

  it('turned on again: the next read makes the service keyed and the waiting changes are synced', async () => {
    const { e, clock } = await clocked({ enabled: false });
    expect((await status(e)).mode).toBe('paused');
    e.stub.me = { ...ME, cloudSync: { enabled: true } };
    clock.at += 31_000;
    expect((await status(e)).mode).toBe('keyed');
    await settled(() => syncCalls(e).length === 1);
    await untilPhase(e, 'saved');
  });

  it('turned off between two reads: the refused sync pauses the service without a failure', async () => {
    const { e } = await clocked({ enabled: true });
    expect((await status(e)).mode).toBe('keyed');
    e.stub.me = { ...ME, cloudSync: { enabled: false } };
    const response = await post(e.rt, e.state, '/api/cloud/push', {});
    expect(response.status).toBe(409);
    expect(bodyJson(response)).toMatchObject({ ok: false, mode: 'paused', state: 'idle', error: { code: 'CLOUD_SYNC_OFF' } });
    expect(syncCalls(e)).toHaveLength(1);
    expect(meCalls(e)).toHaveLength(1);
    // the cache learned it from the refusal: nothing more is sent
    await post(e.rt, e.state, '/api/cloud/push', {});
    expect(syncCalls(e)).toHaveLength(1);
    expect(await status(e)).not.toHaveProperty('error');
  });
});

describe('account scoping and project switch races', () => {
  it('scopes cloud records to the authenticated account and hides/re-uploads when switching accounts', async () => {
    const keyA = 'pat_account_a_' + '1'.repeat(32);
    const keyB = 'pat_account_b_' + '2'.repeat(32);
    const keyC = 'pat_account_c_' + '3'.repeat(32);
    let active = { key: keyA, scope: 'cred-a' };
    const scene = await cloudScene({ env: { POPOST_API_KEY: keyA } });
    scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
    const rt = {
      ...scene.rt,
      refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
    };
    const service = new CloudService(rt, () => scene.project.root, { session: scene.session });

    const pushedA = await service.push({});
    expect(pushedA).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1' });
    const expectedScopeA = sha256(JSON.stringify([new PopostClient(rt).baseUrl, 'user-a']));
    expect((await readCloudRecord(await Project.load(rt, scene.project.root)))?.accountScope).toBe(expectedScopeA);
    expect(scene.stub.calls('POST', '/uploads')).toHaveLength(2);

    // Switch to account B with a distinct userId: A's link must not be shown, and B must re-upload assets fresh.
    active = { key: keyB, scope: 'cred-b' };
    scene.stub.me = { user: { id: 'user-b' }, cloudSync: { enabled: true } };
    const statusB = await service.status();
    expect(statusB).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    expect(statusB).not.toHaveProperty('deckId');
    expect(statusB).not.toHaveProperty('webUrl');
    expect(statusB).not.toHaveProperty('syncedAt');
    await service.push({});
    expect(scene.stub.calls('POST', '/uploads')).toHaveLength(4);

    // Switch to account C whose /me omits a usable user.id: must still stay isolated from B's link and upload cache.
    active = { key: keyC, scope: 'cred-c' };
    scene.stub.me = { user: { id: '' }, cloudSync: { enabled: true } };
    const statusC = await service.status();
    expect(statusC).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    expect(statusC).not.toHaveProperty('deckId');
    await service.push({});
    expect(scene.stub.calls('POST', '/uploads')).toHaveLength(6);
    service.dispose();
  });

  it('guards in-flight push mutations with project root and epoch across project switches (including A -> B -> A)', async () => {
    let releaseSync!: () => void;
    let syncStarted!: () => void;
    const syncInFlight = new Promise<void>((resolve) => (syncStarted = resolve));
    const syncGate = new Promise<void>((resolve) => (releaseSync = resolve));
    const scene = await cloudScene({
      fetchHandler: (stub) => async (request) => {
        if (!new URL(request.url).pathname.endsWith('/projects/sync')) return stub.fetch(request);
        syncStarted();
        await syncGate;
        return Response.json(
          { success: false, error: { code: 'DECK_CONFLICT', message: 'stale conflict from project A', details: { currentVersion: 9 } } },
          { status: 409 },
        );
      },
    });
    const projectB = await Project.create(scene.rt, 'Q', 'Project B brief', 'original', 300, 400);
    let currentRoot = scene.project.root;
    const service = new CloudService(scene.rt, () => currentRoot, { session: scene.session });

    // Start push for project A and pause mid-flight.
    const pushPromise = service.push({});
    await syncInFlight;

    // Switch to project B mid-push.
    currentRoot = projectB.root;
    expect(await service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });

    // Even if switched back to A (A -> B -> A), the earlier push belongs to an older epoch.
    currentRoot = scene.project.root;
    expect(await service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });

    releaseSync();
    const afterStale = await pushPromise;
    expect(afterStale).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    expect(afterStale).not.toHaveProperty('error');
    service.dispose();
  });

  it('resets uploading phase when switching credentials mid-upload and ignores stale resolve/reject', async () => {
    const keyA = 'pat_race_a_' + '1'.repeat(32);
    const keyB = 'pat_race_b_' + '2'.repeat(32);
    for (const outcome of ['resolve', 'reject'] as const) {
      let active = { key: keyA, scope: 'cred-a' };
      let syncStarted!: () => void;
      let releaseSync!: () => void;
      const inFlight = new Promise<void>((resolve) => (syncStarted = resolve));
      const gate = new Promise<void>((resolve) => (releaseSync = resolve));
      let pauseFirst = true;

      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          if (!new URL(request.url).pathname.endsWith('/projects/sync') || !pauseFirst) return stub.fetch(request);
          pauseFirst = false;
          syncStarted();
          await gate;
          if (outcome === 'reject') {
            return Response.json(
              { success: false, error: { code: 'INTERNAL_ERROR', message: 'stale failure from A' } },
              { status: 500 },
            );
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const rt = {
        ...scene.rt,
        refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
      };
      const service = new CloudService(rt, () => scene.project.root, { session: scene.session });

      const pushA = service.push({});
      await inFlight;
      expect((await service.status()).state).toBe('uploading');

      // Switch to account B while A's upload is still in flight.
      active = { key: keyB, scope: 'cred-b' };
      scene.stub.me = { user: { id: 'user-b' }, cloudSync: { enabled: true } };
      const whileInFlightB = await service.status();
      expect(whileInFlightB).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
      expect(whileInFlightB).not.toHaveProperty('error');

      // Settle A's stale upload: account B must remain idle with no error or deck from A.
      releaseSync();
      const afterStale = await pushA;
      expect(afterStale).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
      expect(afterStale).not.toHaveProperty('deckId');
      expect(afterStale).not.toHaveProperty('error');

      // Account B can immediately push cleanly.
      const pushedB = await service.push({});
      expect(pushedB).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1' });
      service.dispose();
    }
  });

  it('guards in-flight push and CLOUD_SYNC_OFF refusal across A -> B -> A credential switches and disconnect', async () => {
    const keyA = 'pat_aba_a_' + '1'.repeat(32);
    const keyB = 'pat_aba_b_' + '2'.repeat(32);
    let active = { key: keyA, scope: 'cred-a' };
    let syncStarted!: () => void;
    let releaseSync!: () => void;
    let inFlight = new Promise<void>((resolve) => (syncStarted = resolve));
    let gate = new Promise<void>((resolve) => (releaseSync = resolve));
    let mode: 'conflict' | 'sync_off' | 'normal' = 'sync_off';

    const scene = await cloudScene({
      env: { POPOST_API_KEY: keyA },
      fetchHandler: (stub) => async (request) => {
        if (!new URL(request.url).pathname.endsWith('/projects/sync') || mode === 'normal') return stub.fetch(request);
        const currentMode = mode;
        syncStarted();
        await gate;
        if (currentMode === 'sync_off') {
          return Response.json(
            { success: false, error: { code: 'CLOUD_SYNC_OFF', message: 'stale switch off from A' } },
            { status: 409 },
          );
        }
        return Response.json(
          { success: false, error: { code: 'DECK_CONFLICT', message: 'stale conflict from A', details: { currentVersion: 9 } } },
          { status: 409 },
        );
      },
    });
    scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
    const rt = {
      ...scene.rt,
      refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
    };
    const service = new CloudService(rt, () => scene.project.root, { session: scene.session });

    // A -> B -> A while A's upload is in flight and rejects with CLOUD_SYNC_OFF.
    const pushA1 = service.push({});
    await inFlight;
    active = { key: keyB, scope: 'cred-b' };
    scene.stub.me = { user: { id: 'user-b' }, cloudSync: { enabled: true } };
    expect(await service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    active = { key: keyA, scope: 'cred-a' };
    scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
    expect(await service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });

    releaseSync();
    const afterAba = await pushA1;
    expect(afterAba).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    expect(afterAba).not.toHaveProperty('error');

    // Disconnect (keyed -> anonymous) mid-upload also resets uploading phase and ignores stale conflict.
    mode = 'conflict';
    inFlight = new Promise<void>((resolve) => (syncStarted = resolve));
    gate = new Promise<void>((resolve) => (releaseSync = resolve));
    const pushA2 = service.push({});
    await inFlight;
    active = { key: '', scope: '' };
    expect(await service.status()).toMatchObject({ ok: true, mode: 'anonymous', state: 'idle', dirty: true });
    releaseSync();
    await pushA2;
    const afterDisconnect = await service.status();
    expect(afterDisconnect).toMatchObject({ ok: true, mode: 'anonymous', state: 'idle', dirty: true });
    expect(afterDisconnect).not.toHaveProperty('error');

    // Reconnect A and confirm the stale conflict did not block a fresh upload.
    mode = 'normal';
    active = { key: keyA, scope: 'cred-a' };
    expect(await service.push({})).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false });
    service.dispose();
  });

  it('drops queued force push when credentials switch before it runs, while preserving single-account queued pushes', async () => {
    const keyA = 'pat_queue_a_' + '1'.repeat(32);
    const keyB = 'pat_queue_b_' + '2'.repeat(32);
    const makeHarness = async () => {
      let active = { key: keyA, scope: 'cred-a' };
      const syncAuths: string[] = [];
      let syncStarted!: () => void;
      let releaseSync!: () => void;
      let pauseFirst = true;
      const firstStarted = new Promise<void>((resolve) => (syncStarted = resolve));
      const firstGate = new Promise<void>((resolve) => (releaseSync = resolve));
      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          if (!new URL(request.url).pathname.endsWith('/projects/sync')) return stub.fetch(request);
          syncAuths.push(request.headers.get('authorization') ?? '');
          if (pauseFirst) {
            pauseFirst = false;
            syncStarted();
            await firstGate;
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const rt = {
        ...scene.rt,
        refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
      };
      const service = new CloudService(rt, () => scene.project.root, { session: scene.session });
      return {
        scene,
        service,
        syncAuths,
        firstStarted,
        releaseSync,
        setActive: (next: { key: string; scope: string }, userId: string) => {
          active = next;
          scene.stub.me = { user: { id: userId }, cloudSync: { enabled: true } };
        },
      };
    };

    // Case 1: switch A -> B while #2 is queued (without calling status() first).
    const h1 = await makeHarness();
    const p1 = h1.service.push({});
    await h1.firstStarted;
    const p2 = h1.service.push({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    h1.setActive({ key: keyB, scope: 'cred-b' }, 'user-b');
    h1.releaseSync();
    await p1;
    const res2 = await p2;
    expect(h1.syncAuths).toEqual([`Bearer ${keyA}`]);
    expect(res2).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    expect(res2).not.toHaveProperty('deckId');
    expect(res2).not.toHaveProperty('error');
    h1.service.dispose();

    // Case 2: switch A -> B -> A with status() during B while #2 is queued (credEpoch guard).
    const h2 = await makeHarness();
    const q1 = h2.service.push({});
    await h2.firstStarted;
    const q2 = h2.service.push({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    h2.setActive({ key: keyB, scope: 'cred-b' }, 'user-b');
    expect(await h2.service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    h2.setActive({ key: keyA, scope: 'cred-a' }, 'user-a');
    expect(await h2.service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
    h2.releaseSync();
    await q1;
    const resQ2 = await q2;
    // q1 persisted Account A's synced cloud record before returning; only one sync proves q2 was dropped.
    expect(h2.syncAuths).toEqual([`Bearer ${keyA}`]);
    expect(resQ2).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false });
    expect(resQ2).not.toHaveProperty('error');
    h2.service.dispose();

    // Case 3: normal single-account queued force push still succeeds.
    const h3 = await makeHarness();
    const s1 = h3.service.push({});
    await h3.firstStarted;
    const s2 = h3.service.push({ force: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    h3.releaseSync();
    await s1;
    const resS2 = await s2;
    expect(h3.syncAuths).toEqual([`Bearer ${keyA}`, `Bearer ${keyA}`]);
    expect(resS2).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1' });
    h3.service.dispose();
  });

  it('guards autoPush across disconnect+waiting and A -> B account switch during status(), while keeping normal autoPush working', async () => {
    const keyA = 'pat_auto_a_' + '1'.repeat(32);
    const keyB = 'pat_auto_b_' + '2'.repeat(32);

    // (a) Disconnect to anonymous + start device login ('waiting') during autoPush()'s await this.status().
    {
      let active = { key: keyA, scope: 'cred-a' };
      let enteredRecord = false;
      let releaseRecord!: () => void;
      const recordGate = new Promise<void>((resolve) => (releaseRecord = resolve));
      let recordFinished = false;
      let pushCalls = 0;

      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          const route = new URL(request.url).pathname;
          if (route === '/api/device/start') {
            return Response.json({ success: true, data: { userCode: USER_CODE, deviceCode: DEVICE_CODE, expiresIn: 600, interval: 1 } });
          }
          if (route === '/api/device/poll') {
            return Response.json({ success: true, data: { status: 'pending' } });
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const sleeps: (() => void)[] = [];
      const rt = {
        ...scene.rt,
        homeDir: '/home/u',
        deviceName: 'test-machine',
        sleep: () => new Promise<void>((resolve) => void sleeps.push(resolve)),
        refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
      };
      const service = new CloudService(rt, () => scene.project.root, {
        project: {
          info: async () => ({ projectId: 'p1', title: 'P1', pages: 1 }),
          record: async () => {
            if (!enteredRecord) {
              enteredRecord = true;
              await recordGate;
              recordFinished = true;
            }
            return null;
          },
          revision: async () => 'rev-1',
          push: async () => {
            pushCalls += 1;
          },
        },
      });

      service.autoStart();
      await settled(() => enteredRecord, 'autoPush entering status()');

      // Disconnect to anonymous and start device login while autoPush() is paused inside status().
      active = { key: '', scope: 'none' };
      const started = await service.start('en');
      expect(started).toMatchObject({ connected: false, userCode: USER_CODE });

      releaseRecord();
      await settled(() => recordFinished, 'autoPush status() record read finishing');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(pushCalls).toBe(0);
      expect(scene.stub.calls('POST', '/projects/sync')).toHaveLength(0);
      const after = await service.status();
      expect(after).toMatchObject({ ok: true, mode: 'anonymous', state: 'waiting', dirty: true });
      expect(after).not.toHaveProperty('error');
      service.dispose();
    }

    // (a2) Same disconnect+waiting race when status() itself already observes anonymous before record() resolves,
    // or when record() throws after disconnect+waiting.
    {
      let active = { key: keyA, scope: 'cred-a' };
      let enteredRecord = false;
      let releaseRecord!: () => void;
      const recordGate = new Promise<void>((resolve) => (releaseRecord = resolve));
      let recordFinished = false;
      let pushCalls = 0;

      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          const route = new URL(request.url).pathname;
          if (route === '/api/device/start') {
            return Response.json({ success: true, data: { userCode: USER_CODE, deviceCode: DEVICE_CODE, expiresIn: 600, interval: 1 } });
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const sleeps: (() => void)[] = [];
      const rt = {
        ...scene.rt,
        homeDir: '/home/u',
        deviceName: 'test-machine',
        sleep: () => new Promise<void>((resolve) => void sleeps.push(resolve)),
        refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
      };
      const service = new CloudService(rt, () => scene.project.root, {
        project: {
          info: async () => ({ projectId: 'p1', title: 'P1', pages: 1 }),
          record: async () => {
            if (!enteredRecord) {
              enteredRecord = true;
              await recordGate;
              recordFinished = true;
              throw new Error('stale status failure after disconnect');
            }
            return null;
          },
          revision: async () => 'rev-1',
          push: async () => {
            pushCalls += 1;
          },
        },
      });

      service.autoStart();
      await settled(() => enteredRecord, 'autoPush entering status() before throw');

      active = { key: '', scope: 'none' };
      await service.start('en');
      // Refresh credential state to anonymous (as a concurrent status() poll would) before record() rejects.
      expect(await service.status()).toMatchObject({ mode: 'anonymous', state: 'waiting' });

      releaseRecord();
      await settled(() => recordFinished, 'autoPush status() record read rejecting');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(pushCalls).toBe(0);
      const after = await service.status();
      expect(after).toMatchObject({ ok: true, mode: 'anonymous', state: 'waiting', dirty: true });
      expect(after).not.toHaveProperty('error');
      service.dispose();
    }

    // (b) Switch A -> B during autoPush()'s await this.status(): must not push under Account B using A's stale dirty.
    {
      let active = { key: keyA, scope: 'cred-a' };
      let enteredRecord = false;
      let releaseRecord!: () => void;
      const recordGate = new Promise<void>((resolve) => (releaseRecord = resolve));
      let recordFinished = false;
      const pushAuths: string[] = [];

      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          if (new URL(request.url).pathname.endsWith('/projects/sync')) {
            pushAuths.push(request.headers.get('authorization') ?? '');
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const rt = {
        ...scene.rt,
        refreshAccount: () => ({ env: { ...scene.rt.env, POPOST_API_KEY: active.key }, credentialScope: active.scope }),
      };
      const service = new CloudService(rt, () => scene.project.root, {
        project: {
          info: async () => ({ projectId: 'p1', title: 'P1', pages: 1 }),
          record: async () => {
            if (!enteredRecord) {
              enteredRecord = true;
              await recordGate;
              recordFinished = true;
            }
            return null;
          },
          revision: async () => 'rev-1',
          push: async (client) => {
            pushAuths.push(client.hasKey() ? `keyed:${active.scope}` : 'none');
          },
        },
      });

      service.autoStart();
      await settled(() => enteredRecord, 'autoPush entering status() before A->B switch');

      // Switch to Account B while autoPush() is paused inside status().
      active = { key: keyB, scope: 'cred-b' };
      scene.stub.me = { user: { id: 'user-b' }, cloudSync: { enabled: true } };

      releaseRecord();
      await settled(() => recordFinished, 'autoPush status() finishing after A->B switch');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(pushAuths).toEqual([]);
      const after = await service.status();
      expect(after).toMatchObject({ ok: true, mode: 'keyed', state: 'idle', dirty: true });
      expect(after).not.toHaveProperty('error');
      service.dispose();
    }

    // (c) Normal single-account autoPush() still pushes cleanly.
    {
      const syncAuths: string[] = [];
      const scene = await cloudScene({
        env: { POPOST_API_KEY: keyA },
        fetchHandler: (stub) => async (request) => {
          if (new URL(request.url).pathname.endsWith('/projects/sync')) {
            syncAuths.push(request.headers.get('authorization') ?? '');
          }
          return stub.fetch(request);
        },
      });
      scene.stub.me = { user: { id: 'user-a' }, cloudSync: { enabled: true } };
      const service = new CloudService(scene.rt, () => scene.project.root, { session: scene.session });

      service.autoStart();
      await settled(async () => (await service.status()).state === 'saved', 'single-account autoPush saved');
      expect(syncAuths).toEqual([`Bearer ${keyA}`]);
      expect(await service.status()).toMatchObject({ ok: true, mode: 'keyed', state: 'saved', dirty: false, deckId: 'deck-1' });
      service.dispose();
    }
  });
});
