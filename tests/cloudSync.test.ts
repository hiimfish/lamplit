import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readLink, noteReplaced } from '../src/core/cloudLink';
import { MAX_CLOUD_CODE, holdsAll, planSync, type CloudDoc } from '../src/core/cloudPlan';
import {
  RETURN_WAIT_MS,
  SIGN_OUT_WAIT_MS,
  SYNC_DELAY_MS,
  cloudError,
  createCloudSync,
  type CloudBackend,
  type CloudGame,
  type CloudUser,
  type SignInEvent,
} from '../src/core/cloudSync';
import { createEmptySave, type ExamRun, type SaveData } from '../src/core/save';
import { decodeSaveCode } from '../src/core/saveCode';
import { DEFAULT_SETTINGS } from '../src/core/settings';

const now = new Date();
const today = createEmptySave(now).daily.date;

/** The accounts' cloud saves, shared by every device of a test. */
const cloudDocs = new Map<string, CloudDoc>();
let writes = 0;
let offline = false;
/** The network never answers. */
let stalled = false;
/** Runs once between a device's read and the end of its sync. */
let meanwhile: (() => void) | null = null;

const task = (id: string) => ({ [id]: { stars: 1, plays: 1 } });
const run = (seed: number): ExamRun => ({
  exam: 'exam1',
  seed,
  startedOn: today,
  done: [],
  answers: {},
});

/** A Google window that stays open until the test settles it. */
function openWindow() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function device(uid = 'a') {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  const d = {
    save: createEmptySave(now),
    screen: 'town',
    account: uid,
    backup: null as SaveData | null,
    loads: 0,
    events: [] as SignInEvent[],
    /** The service already knows the account when it loads (a restored sign-in). */
    remembered: false,
    /** The service tells of a sign-out only after its promise settles. */
    lateSignOut: false,
    /** The sign-in ran out: not the player signing out, so nothing is cleared. */
    expire: () => listener(null),
    /** Google's windows, when set: each press adds one, to be settled by the test. */
    windows: null as ReturnType<typeof openWindow>[] | null,
    storage,
    link: () => readLink(storage),
    edit(patch: Partial<SaveData>) {
      d.save = { ...d.save, ...patch };
      d.cloud.changed();
    },
    play(id: string) {
      d.edit({ tasks: { ...d.save.tasks, ...task(id) } });
    },
    /** What resetProgress does in appState. */
    reset() {
      noteReplaced(storage, String(Math.random()));
      d.edit(createEmptySave(now));
    },
    go(screen: string) {
      d.screen = screen;
      d.cloud.changed();
    },
    tasks: () => Object.keys(d.save.tasks).sort(),
    async signIn() {
      await d.cloud.signIn();
      await d.cloud.sync();
    },
    /** Signs in, and answers the question if there is one. */
    async join(answer: 'merge' | 'cloud' = 'merge') {
      await d.signIn();
      await d.cloud.choose(answer);
    },
    cloud: null as unknown as ReturnType<typeof createCloudSync>,
  };
  let listener: (user: CloudUser | null) => void = () => undefined;
  const backend: CloudBackend = {
    watchUser(next) {
      listener = next;
      if (d.remembered) next({ uid: d.account, email: `${d.account}@example.com` });
    },
    async signIn() {
      if (d.windows) {
        const opened = openWindow();
        d.windows.push(opened);
        await opened.promise;
      }
      listener({ uid: d.account, email: `${d.account}@example.com` });
    },
    async signOut() {
      if (d.lateSignOut) setTimeout(() => listener(null), 20);
      else listener(null);
    },
    async update(id, plan) {
      if (offline) throw new Error('offline');
      if (stalled) await new Promise(() => undefined);
      const result = await plan(cloudDocs.get(id) ?? null);
      if (result.write) {
        cloudDocs.set(id, result.write);
        writes++;
      }
      const then = meanwhile;
      meanwhile = null;
      then?.();
      return result;
    },
  };
  const game: CloudGame = {
    save: () => d.save,
    emptySave: () => createEmptySave(now),
    settings: () => DEFAULT_SETTINGS,
    now: () => now,
    resting: () => ['town', 'result'].includes(d.screen),
    canApply: () => d.screen === 'town',
    merge: (save) => void (d.save = save),
    replace(save) {
      d.backup = d.save;
      d.save = save;
    },
    backupAtRisk: () => (d.backup && !holdsAll(d.save, d.backup) ? JSON.stringify(d.backup) : null),
    clear() {
      d.backup = null;
      d.edit(createEmptySave(now));
    },
  };
  d.cloud = createCloudSync(
    async () => (d.loads++, backend),
    storage,
    game,
    (event) => void d.events.push(event),
  );
  return d;
}

async function cloudSave(uid = 'a'): Promise<SaveData> {
  const read = await decodeSaveCode(cloudDocs.get(uid)!.code, now);
  if (!read.ok) throw new Error(read.error);
  return read.save;
}

beforeEach(() => {
  cloudDocs.clear();
  writes = 0;
  offline = false;
  stalled = false;
  meanwhile = null;
});
afterEach(() => {
  vi.useRealTimers();
});

/** Two signed-in devices that both hold `t/1`. */
async function pair() {
  const a = device();
  const b = device();
  a.play('t/1');
  await a.join();
  await b.signIn();
  return { a, b };
}

describe('merging', () => {
  it('brings the progress of two devices together', async () => {
    const { a, b } = await pair();
    expect(b.tasks()).toEqual(['t/1']);
    a.play('t/2');
    b.play('t/3');
    await a.cloud.sync();
    await b.cloud.sync();
    await a.cloud.sync();
    expect(a.tasks()).toEqual(['t/1', 't/2', 't/3']);
    expect(b.tasks()).toEqual(a.tasks());
  });

  it('does not write when nothing changed', async () => {
    const { a, b } = await pair();
    expect(writes).toBe(1);
    await a.cloud.sync();
    await b.cloud.sync();
    expect(writes).toBe(1);
  });

  it('keeps the cloud route on a first sign-in, then whichever side changed it', async () => {
    const a = device();
    a.edit({ route: { kind: 'sprint', start: today } });
    await a.signIn();
    const b = device();
    await b.signIn();
    expect(b.save.route.kind).toBe('sprint');
    b.edit({ route: { kind: 'normal', start: today } });
    await b.cloud.sync();
    a.play('t/1'); // a has its own news, but did not touch the route
    await a.cloud.sync();
    expect(a.save.route.kind).toBe('normal');
    expect((await cloudSave()).route.kind).toBe('normal');
  });

  it('does not bring back an exam given up on either device', async () => {
    const a = device();
    a.edit({ examRun: run(1) });
    await a.join();
    const b = device();
    await b.signIn();
    expect(b.save.examRun?.seed).toBe(1);
    const given = { ...a.save };
    delete given.examRun;
    a.save = given;
    await a.cloud.sync();
    expect(a.save.examRun).toBeUndefined();
    await b.cloud.sync();
    expect(b.save.examRun).toBeUndefined();
    b.edit({ examRun: run(2) });
    await b.cloud.sync();
    await a.cloud.sync();
    expect(a.save.examRun?.seed).toBe(2);
  });
});

describe('replaced progress', () => {
  it('a reset reaches the cloud and the other device, which keeps a backup', async () => {
    const { a, b } = await pair();
    a.reset();
    await a.cloud.sync();
    expect((await cloudSave()).tasks).toEqual({});
    expect(a.link()?.replace).toBeUndefined();
    b.play('t/9');
    await b.cloud.sync();
    expect(b.tasks()).toEqual([]);
    expect(Object.keys(b.backup!.tasks).sort()).toEqual(['t/1', 't/9']);
    await a.cloud.sync();
    expect(a.tasks()).toEqual([]);
  });

  it('a reset made offline is sent later', async () => {
    const { a } = await pair();
    offline = true;
    a.reset();
    await a.cloud.sync();
    expect(a.cloud.store.get().error).toBe('failed');
    offline = false;
    await a.cloud.sync();
    expect(a.tasks()).toEqual([]);
    expect((await cloudSave()).tasks).toEqual({});
  });

  it('a reset made during a sync is not undone by it', async () => {
    const { a, b } = await pair();
    b.play('t/2');
    await b.cloud.sync();
    meanwhile = () => a.reset();
    await a.cloud.sync();
    expect(a.tasks()).toEqual([]);
    expect((await cloudSave()).tasks).toEqual({});
  });

  it('signed out, a reset leaves the cloud alone and signing in brings it back', async () => {
    const { a } = await pair();
    a.expire();
    a.reset();
    await a.signIn();
    expect(a.tasks()).toEqual(['t/1']);
  });
});

describe('when it syncs', () => {
  it('keeps an answer given while it waited', async () => {
    const { a, b } = await pair();
    b.play('t/2');
    await b.cloud.sync();
    meanwhile = () => a.play('t/3');
    await a.cloud.sync();
    expect(a.tasks()).toEqual(['t/1', 't/2', 't/3']);
  });

  it('in a round only sends, when the page is hidden, and takes the rest in the town', async () => {
    const { a, b } = await pair();
    b.play('t/2');
    await b.cloud.sync();
    a.go('task');
    const before = writes;
    a.play('t/3');
    expect(writes).toBe(before);
    a.cloud.hidden();
    await a.cloud.sync();
    expect(Object.keys((await cloudSave()).tasks).sort()).toEqual(['t/1', 't/2', 't/3']);
    expect(a.tasks()).toEqual(['t/1', 't/3']);
    a.go('town');
    await a.cloud.sync();
    expect(a.tasks()).toEqual(['t/1', 't/2', 't/3']);
  });

  it('never replaces the save in the middle of a round', async () => {
    const { a, b } = await pair();
    b.go('task');
    b.play('t/5');
    a.reset();
    await a.cloud.sync();
    b.cloud.hidden();
    await b.cloud.sync();
    expect(b.tasks()).toEqual(['t/1', 't/5']);
    expect((await cloudSave()).tasks).toEqual({});
    b.go('town');
    await b.cloud.sync();
    expect(b.tasks()).toEqual([]);
  });

  it('sends many changes in the town as one write', async () => {
    const { a } = await pair();
    vi.useFakeTimers();
    const before = writes;
    for (let i = 10; i < 20; i++) a.play(`t/${i}`);
    expect(writes).toBe(before);
    vi.advanceTimersByTime(SYNC_DELAY_MS);
    vi.useRealTimers();
    await a.cloud.sync();
    expect(writes).toBe(before + 1);
  });

  it('loads the service at start-up only on a signed-in device', async () => {
    const fresh = device();
    fresh.cloud.start();
    expect(fresh.loads).toBe(0);
    const { a } = await pair();
    await a.cloud.signOut();
    expect(a.cloud.store.get().phase).toBe('out');
    a.cloud.start();
    expect(a.link()).toBeNull();
    expect(a.loads).toBe(1);
  });
});

describe('another account on the same device', () => {
  async function switched() {
    const a = device('a');
    a.play('t/1');
    await a.join();
    a.expire();
    a.account = 'b';
    await a.signIn();
    return a;
  }

  it('asks before anything is synced', async () => {
    const a = await switched();
    expect(a.cloud.store.get().phase).toBe('choose');
    expect(cloudDocs.has('b')).toBe(false);
  });

  it('can bring the progress along', async () => {
    const a = await switched();
    await a.cloud.choose('merge');
    expect(a.cloud.store.get().phase).toBe('in');
    expect(Object.keys((await cloudSave('b')).tasks)).toEqual(['t/1']);
  });

  it('can take only the account’s progress, starting over when it has none', async () => {
    const a = await switched();
    offline = true;
    await a.cloud.choose('cloud');
    expect(a.cloud.store.get()).toMatchObject({ phase: 'choose', error: 'failed' });
    expect(a.tasks()).toEqual(['t/1']);
    offline = false;
    await a.cloud.choose('cloud');
    expect(a.cloud.store.get().phase).toBe('in');
    expect(a.tasks()).toEqual([]);
    expect(Object.keys(a.backup!.tasks)).toEqual(['t/1']);
    expect((await cloudSave('a')).tasks).toHaveProperty(['t/1']);
    expect((await cloudSave('b')).tasks).toEqual({});
  });
});

describe('a save that cannot be synced', () => {
  it('never overwrites a cloud save it cannot read', async () => {
    cloudDocs.set('a', { epoch: 1, code: 'not a code' });
    const a = device();
    a.play('t/1');
    await a.signIn();
    expect(a.cloud.store.get().error).toBe('notCode');
    expect(cloudDocs.get('a')!.code).toBe('not a code');
    expect(a.tasks()).toEqual(['t/1']);
  });

  it('refuses one over the limit, and a much-played one is far below it', async () => {
    const input = { link: null, remote: null, settings: DEFAULT_SETTINGS, now };
    const save = createEmptySave(now);
    for (let i = 0; i < 6000; i++) {
      save.cards[`unit${i % 42}.chunk.some_item_${i}`] = {
        due: new Date(now.getTime() + i * 7_654_321).toISOString(),
        stability: Math.abs(Math.sin(i)) * 100,
        difficulty: 1 + Math.abs(Math.cos(i)) * 9,
        scheduled_days: i % 90,
        learning_steps: 0,
        reps: i % 20,
        lapses: i % 3,
        state: 2,
        last_review: new Date(now.getTime() - i * 1_234_567).toISOString(),
      };
    }
    const plan = await planSync({ ...input, local: save });
    expect(plan.write!.code.length).toBeLessThan(MAX_CLOUD_CODE / 2);

    let noise = '';
    while (noise.length < MAX_CLOUD_CODE * 1.5) noise += Math.random().toString(36).slice(2);
    const huge = { ...save, tasks: task(noise) };
    await expect(planSync({ ...input, local: huge })).rejects.toMatchObject({ reason: 'tooLarge' });
  });

  it('puts errors in terms the settings can explain', () => {
    expect(cloudError({ code: 'auth/popup-closed-by-user' })).toBeNull();
    expect(cloudError({ code: 'auth/user-cancelled' })).toBeNull();
    expect(cloudError({ code: 'auth/popup-blocked' })).toBe('popup');
    expect(cloudError({ code: 'auth/unauthorized-domain' })).toBe('domain');
    expect(cloudError({ code: 'permission-denied' })).toBe('denied');
    expect(cloudError(new Error('offline'))).toBe('failed');
  });
});

describe('waiting for Google’s window', () => {
  const closed = { code: 'auth/popup-closed-by-user' };

  /** A device whose sign-in windows the test settles, with the first one open. */
  async function waiting() {
    const d = device();
    d.windows = [];
    const first = d.cloud.signIn();
    await vi.waitFor(() => expect(d.windows).toHaveLength(1));
    return { d, first, signing: () => d.cloud.store.get().signing };
  }

  it('turns the button back on soon after the player returns, without calling it a cancel', async () => {
    const { d, first, signing } = await waiting();
    vi.useFakeTimers();
    d.cloud.returned();
    vi.advanceTimersByTime(RETURN_WAIT_MS - 1);
    expect(signing()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(signing()).toBe(false);
    expect(d.events).toEqual([{ type: 'start' }]);
    vi.useRealTimers();
    // The result was only on its way: it still signs in.
    d.windows![0]!.resolve();
    await first;
    expect(d.cloud.store.get().phase).toBe('in');
    expect(d.events).toEqual([{ type: 'start' }, { type: 'done' }]);
  });

  it('does not let an older press change the newer one', async () => {
    const { d, first, signing } = await waiting();
    vi.useFakeTimers();
    d.cloud.returned();
    const second = d.cloud.signIn();
    vi.advanceTimersByTime(RETURN_WAIT_MS);
    expect(signing()).toBe(true); // the timer was for the first press
    vi.useRealTimers();
    await vi.waitFor(() => expect(d.windows).toHaveLength(2));
    d.windows![0]!.reject({ code: 'auth/network-request-failed' });
    await first;
    expect(d.cloud.store.get()).toMatchObject({ signing: true, error: null });
    d.windows![1]!.reject(closed);
    await second;
    expect(d.cloud.store.get()).toMatchObject({ signing: false, error: null, phase: 'out' });
  });

  it('reports one outcome for each press, and only codes', async () => {
    const outcomes: [unknown, SignInEvent][] = [
      [closed, { type: 'cancel', reason: 'closed' }],
      [{ code: 'auth/cancelled-popup-request' }, { type: 'cancel', reason: 'replaced' }],
      [{ code: 'auth/user-cancelled' }, { type: 'cancel', reason: 'declined' }],
      [
        { code: 'auth/popup-blocked', message: 'me@example.com' },
        { type: 'error', code: 'auth/popup-blocked' },
      ],
      [new Error('me@example.com'), { type: 'error', code: 'unknown' }],
    ];
    for (const [err, outcome] of outcomes) {
      const { d, first } = await waiting();
      d.windows![0]!.reject(err);
      await first;
      expect(d.events).toEqual([{ type: 'start' }, outcome]);
    }
  });

  it('reports nothing when a sign-in is restored at start-up, and returning does nothing then', async () => {
    const d = device();
    d.cloud.returned();
    d.remembered = true;
    d.cloud.prepare();
    await vi.waitFor(() => expect(d.cloud.store.get().phase).toBe('in'));
    await d.cloud.sync();
    expect(d.events).toEqual([]);
    expect(d.cloud.store.get().signing).toBe(false);
  });
});

describe('the first sign-in on a device with progress', () => {
  /** A device with its own progress, signed in to an account that has `t/1` (or nothing). */
  async function guest(cloudHasProgress: boolean) {
    if (cloudHasProgress) await pair();
    const d = device();
    d.play('t/guest');
    const before = writes;
    await d.signIn();
    return { d, before };
  }

  it('asks whether to merge, and writes nothing until it is answered', async () => {
    const { d, before } = await guest(true);
    expect(d.cloud.store.get()).toMatchObject({ phase: 'choose', question: 'merge' });
    d.play('t/more');
    d.cloud.hidden();
    d.go('task');
    d.go('town');
    await d.cloud.sync();
    expect(writes).toBe(before);
    expect(d.tasks()).toEqual(['t/guest', 't/more']);
    await d.cloud.choose('merge');
    expect(d.cloud.store.get().phase).toBe('in');
    expect(d.tasks()).toEqual(['t/1', 't/guest', 't/more']);
    // Agreed once: the next sync does not ask again.
    d.play('t/later');
    await d.cloud.sync();
    expect(d.cloud.store.get().phase).toBe('in');
  });

  it('can use only the cloud’s, keeping a backup and leaving the cloud as it was', async () => {
    const { d, before } = await guest(true);
    await d.cloud.choose('cloud');
    expect(d.tasks()).toEqual(['t/1']);
    expect(Object.keys(d.backup!.tasks)).toEqual(['t/guest']);
    expect(writes).toBe(before);
  });

  it('also asks when the account is empty: save it there, or start over', async () => {
    const first = await guest(false);
    expect(first.d.cloud.store.get()).toMatchObject({ phase: 'choose', question: 'upload' });
    expect(cloudDocs.size).toBe(0);
    await first.d.cloud.choose('merge');
    expect(Object.keys((await cloudSave()).tasks)).toEqual(['t/guest']);

    cloudDocs.clear();
    const second = await guest(false);
    await second.d.cloud.choose('cloud');
    expect(second.d.tasks()).toEqual([]);
    expect((await cloudSave()).tasks).toEqual({});
    expect(Object.keys(second.d.backup!.tasks)).toEqual(['t/guest']);
  });

  it('keeps asking when the answer could not be carried out', async () => {
    const { d } = await guest(true);
    offline = true;
    await d.cloud.choose('merge');
    expect(d.cloud.store.get()).toMatchObject({ phase: 'choose', error: 'failed' });
    expect(d.tasks()).toEqual(['t/guest']);
  });

  it('asks once back online when the sign-in could not look at the cloud', async () => {
    const d = device();
    d.play('t/guest');
    offline = true;
    await d.signIn();
    expect(d.cloud.store.get().error).toBe('failed');
    offline = false;
    await d.cloud.sync();
    expect(d.cloud.store.get().phase).toBe('choose');
    expect(writes).toBe(0);
  });

  it('keeps the progress when the player signs out instead of answering', async () => {
    const { d, before } = await guest(true);
    await d.cloud.signOut();
    expect(d.cloud.store.get().phase).toBe('out');
    expect(d.tasks()).toEqual(['t/guest']);
    expect(d.link()).toBeNull();
    expect(writes).toBe(before);
  });
});

describe('signing out', () => {
  it('uploads what is left, then empties the device but not the cloud', async () => {
    const { a } = await pair();
    a.play('t/2');
    await a.cloud.signOut();
    expect(a.cloud.store.get()).toMatchObject({ phase: 'out', error: null });
    expect(a.tasks()).toEqual([]);
    expect(a.link()).toBeNull();
    expect(Object.keys((await cloudSave()).tasks).sort()).toEqual(['t/1', 't/2']);
    // The next player's progress stays apart: the account's owner is asked first.
    a.play('t/guest');
    await a.signIn();
    expect(a.cloud.store.get()).toMatchObject({ phase: 'choose', question: 'merge' });
  });

  it('does not fetch the progress back when the service reports the sign-out late', async () => {
    const { a } = await pair();
    a.lateSignOut = true;
    await a.cloud.signOut();
    a.cloud.hidden();
    a.go('task');
    a.go('town');
    await a.cloud.sync();
    await new Promise((done) => setTimeout(done, 40));
    expect(a.tasks()).toEqual([]);
    expect(a.link()).toBeNull();
    expect(a.cloud.store.get().phase).toBe('out');
  });

  it('stays signed in and clears nothing when the upload fails', async () => {
    const { a } = await pair();
    a.play('t/2');
    offline = true;
    await a.cloud.signOut();
    expect(a.cloud.store.get()).toMatchObject({ phase: 'in', error: 'unsent' });
    expect(a.tasks()).toEqual(['t/1', 't/2']);
    offline = false;
    await a.cloud.signOut();
    expect(a.tasks()).toEqual([]);
  });

  it('stays signed in when the upload takes too long', async () => {
    const { a } = await pair();
    a.play('t/2');
    stalled = true;
    vi.useFakeTimers();
    const leaving = a.cloud.signOut();
    await vi.advanceTimersByTimeAsync(SIGN_OUT_WAIT_MS);
    await leaving;
    expect(a.cloud.store.get()).toMatchObject({ phase: 'in', error: 'unsent' });
    expect(a.tasks()).toEqual(['t/1', 't/2']);
  });

  it('sends a reset that was still waiting first', async () => {
    const { a } = await pair();
    a.reset();
    await a.cloud.signOut();
    expect(a.cloud.store.get().phase).toBe('out');
    expect((await cloudSave()).tasks).toEqual({});
  });

  it('asks before it deletes a backup that is not in the cloud', async () => {
    await pair();
    const d = device();
    d.play('t/guest');
    await d.join('cloud');
    await d.cloud.signOut();
    expect(d.cloud.store.get()).toMatchObject({ phase: 'in', leaving: true });
    d.cloud.stay();
    expect(d.cloud.store.get().leaving).toBe(false);
    expect(d.backup).not.toBeNull();
    await d.cloud.signOut();
    await d.cloud.signOut(true);
    expect(d.cloud.store.get().phase).toBe('out');
    expect(d.backup).toBeNull();
    expect(d.tasks()).toEqual([]);
  });

  it('asks again when its own sync made a new backup', async () => {
    const { a, b } = await pair();
    a.backup = { ...createEmptySave(now), tasks: task('t/old') };
    await a.cloud.signOut();
    expect(a.cloud.store.get().leaving).toBe(true);
    b.reset();
    await b.cloud.sync();
    a.play('t/new'); // the other device's reset replaces this, so it is only in the backup
    await a.cloud.signOut(true);
    expect(a.cloud.store.get()).toMatchObject({ phase: 'in', leaving: true });
    expect(Object.keys(a.backup.tasks).sort()).toEqual(['t/1', 't/new']);
  });
});
