/**
 * 雲端存檔: keeps the local save and the account's cloud save in step. localStorage stays
 * the real save and the game never waits for this; what each sync does is in cloudPlan.ts.
 *
 * To stay within the free quota it does not write on every answer, only when the player
 * reaches the title, the town or a result, 30 s after a change made there, and when the
 * page is hidden. A change from the cloud is put in place only on the title or in the town.
 */
import { baseOf, hasProgress, readLink, writeLink, type CloudLink } from './cloudLink';
import { CloudSaveError, firstQuestion, planSync, type CloudDoc, type SyncPlan } from './cloudPlan';
import type { SaveData } from './save';
import type { CodeError } from './saveCode';
import type { Settings } from './settings';
import type { MigrationStorage } from './storageKeys';
import { createStore } from './store';

export interface CloudUser {
  uid: string;
  email: string;
}

/** The service behind it; only cloudFirebase.ts knows it is Firebase. */
export interface CloudBackend {
  /** Calls back with the signed-in user (or null) now and on every change. */
  watchUser(listener: (user: CloudUser | null) => void): unknown;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  /** Reads the save, asks `plan` and writes its `write`, as one transaction (may retry). */
  update(uid: string, plan: (remote: CloudDoc | null) => Promise<SyncPlan>): Promise<SyncPlan>;
}

/** The game, as far as a sync needs it. */
export interface CloudGame {
  save(): SaveData;
  emptySave(): SaveData;
  settings(): Settings;
  now(): Date;
  /** On a screen between rounds: worth syncing. */
  resting(): boolean;
  /** On a screen where the save may change underneath. */
  canApply(): boolean;
  merge(save: SaveData): void;
  replace(save: SaveData): void;
  /** The backup that clear() would lose for good, as text; null when nothing would be lost. */
  backupAtRisk(): string | null;
  /** Signed out: empties the save and the backup on this device. */
  clear(): void;
}

/** A sync as usual, or the player's answer: bring this device's progress, or take the cloud's. */
type Mode = 'sync' | 'merge' | 'cloud';

export type CloudError = CodeError | 'popup' | 'domain' | 'denied' | 'failed' | 'unsent' | 'kept';

export interface CloudState {
  /** The service is loaded, so the sign-in window can open straight from the tap. */
  ready: boolean;
  /** `choose`: signed in, and nothing is written until the player answers `question`. */
  phase: 'out' | 'choose' | 'in';
  /**
   * `account`: this device's progress belongs to another account. On a first sign-in with
   * progress here: `merge` when the account has some too, `upload` when it has none.
   */
  question: 'account' | 'merge' | 'upload';
  /** Signing out waits for a yes: a backup with progress that is not in the cloud would go. */
  leaving: boolean;
  email: string;
  /** A sync is running. */
  busy: boolean;
  /** Waiting for Google's window: the sign-in buttons are off (see returned()). */
  signing: boolean;
  error: CloudError | null;
}

/** How each press of a sign-in button went, for the statistics: one start, one outcome. */
export type SignInEvent =
  | { type: 'start' }
  | { type: 'done' }
  | { type: 'cancel'; reason: 'closed' | 'replaced' | 'declined' }
  | { type: 'error'; code: string };

export const SYNC_DELAY_MS = 30_000;
const VISIBLE_GAP_MS = 60_000;
/** Signing out gives up (and stays signed in) if the last sync takes longer. */
export const SIGN_OUT_WAIT_MS = 15_000;
/** Back in the game without being signed in for this long: the buttons work again. */
export const RETURN_WAIT_MS = 1_000;

/** Not mistakes, so no error shows: the window was closed, replaced, or Google's 拒絕 pressed. */
const CANCELS = {
  'auth/popup-closed-by-user': 'closed',
  'auth/cancelled-popup-request': 'replaced',
  'auth/user-cancelled': 'declined',
} as const;

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};

/** The outcome of a failed sign-in: only its code, never the message (it may name the account). */
export function signInFailure(err: unknown): SignInEvent {
  const code = errorCode(err);
  const reason = Object.hasOwn(CANCELS, code) ? CANCELS[code as keyof typeof CANCELS] : undefined;
  return reason ? { type: 'cancel', reason } : { type: 'error', code };
}

/** What went wrong, or null when the player just cancelled the sign-in. */
export function cloudError(err: unknown): CloudError | null {
  if (err instanceof CloudSaveError) return err.reason;
  const code = errorCode(err);
  if (Object.hasOwn(CANCELS, code)) return null;
  if (code === 'auth/popup-blocked') return 'popup';
  if (code === 'auth/unauthorized-domain') return 'domain';
  if (code === 'permission-denied') return 'denied';
  return 'failed';
}

export function createCloudSync(
  load: () => Promise<CloudBackend>,
  storage: MigrationStorage | null,
  game: CloudGame,
  report: (event: SignInEvent) => void = () => undefined,
) {
  const store = createStore<CloudState>({
    ready: false,
    phase: 'out',
    question: 'account',
    leaving: false,
    email: '',
    busy: false,
    signing: false,
    error: null,
  });
  /** Counts the presses: only the newest one may change the buttons or show an error. */
  let attempt = 0;
  let backend: Promise<CloudBackend> | null = null;
  let user: CloudUser | null = null;
  let running: Promise<void> | null = null;
  /** The save object as of the last finished sync: any other one has something new. */
  let syncedSave: SaveData | null = null;
  /** Synced (so asked, if needed) since signing in; the link may be lost with the storage. */
  let agreed = false;
  /** The backup the player was told signing out would delete. */
  let warnedOf: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastTry = -Infinity;
  let wasResting = game.resting();

  const fail = (err: unknown) => store.set({ error: cloudError(err) });

  function onUser(next: CloudUser | null): void {
    user = next;
    syncedSave = null;
    agreed = false;
    warnedOf = null;
    store.set({ leaving: false });
    if (next) store.set({ signing: false });
    const link = readLink(storage);
    if (!next || (link && link.uid !== next.uid)) {
      if (link?.on) writeLink(storage, { ...link, on: false });
      store.set({
        phase: next ? 'choose' : 'out',
        question: 'account',
        email: next?.email ?? '',
      });
      return;
    }
    writeLink(storage, { ...(link ?? { uid: next.uid, epoch: null }), on: true });
    store.set({ phase: 'in', email: next.email, error: null });
    void sync();
  }

  /** Loads the service once; a failed load can be tried again. */
  function connect(): Promise<CloudBackend> {
    backend ??= load().then(
      (loaded) => {
        loaded.watchUser(onUser);
        store.set({ ready: true, error: null });
        return loaded;
      },
      (err: unknown) => {
        backend = null;
        throw err;
      },
    );
    return backend;
  }

  /** Looks at the cloud save, writes nothing, and asks the player what to do. */
  async function ask(uid: string, local: SaveData): Promise<void> {
    let question: CloudState['question'] = 'upload';
    await (
      await connect()
    ).update(uid, async (remote) => {
      question = await firstQuestion(remote, game.now());
      return { write: null, save: local, apply: 'none', epoch: 0 };
    });
    if (user?.uid === uid) store.set({ phase: 'choose', question });
  }

  /**
   * One pass. `again`: the game moved on meanwhile, so it needs another. `later`: not now
   * (the screen does not allow it, or the player has to answer first).
   */
  async function pass(uid: string, mode: Mode): Promise<'done' | 'again' | 'later'> {
    const takeCloud = mode === 'cloud';
    const stored = readLink(storage);
    if (mode === 'sync' && stored && stored.uid !== uid) return 'later';
    const link: CloudLink = stored?.uid === uid ? stored : { uid, on: true, epoch: null };
    // A first sync changes both sides: wait for a screen that allows it.
    if (!game.canApply() && link.epoch === null) return 'later';
    const local = game.save();
    if (mode === 'sync' && link.epoch === null && !agreed && hasProgress(local)) {
      await ask(uid, local);
      return 'later';
    }
    const service = await connect();
    const plan = await service.update(uid, (remote) =>
      planSync({
        local,
        link,
        remote,
        settings: game.settings(),
        now: game.now(),
        ...(takeCloud ? { takeCloud: game.emptySave() } : {}),
      }),
    );
    if (user?.uid !== uid) return 'later';

    const after = readLink(storage);
    const replace = after?.uid === uid ? after.replace : undefined;
    const newReplace = replace !== undefined && replace !== link.replace;
    // Reset while we waited: this result is out of date (unless it sent a reset itself).
    if (newReplace && link.replace === undefined) return 'again';
    if (plan.apply !== 'none') {
      if (!game.canApply()) return 'later'; // put in place at the next stop in the town
      if (!takeCloud && game.save() !== local) return 'again';
      if (plan.apply === 'merge') game.merge(plan.save);
      else game.replace(plan.save);
      syncedSave = game.save();
    } else {
      syncedSave = local;
    }
    agreed = true;
    writeLink(storage, {
      uid,
      on: true,
      epoch: plan.epoch,
      base: baseOf(plan.save),
      syncedAt: new Date().toISOString(),
      ...(newReplace ? { replace } : {}),
    });
    return newReplace ? 'again' : 'done';
  }

  async function run(mode: Mode): Promise<void> {
    const uid = user?.uid;
    if (!uid) return;
    clearTimeout(timer);
    timer = undefined;
    lastTry = Date.now();
    store.set({ busy: true, error: null });
    try {
      let result = await pass(uid, mode);
      for (let tries = 1; result === 'again' && tries < 3; tries++) result = await pass(uid, mode);
      // An answer stays open until it is carried out.
      if (mode !== 'sync' && result === 'done' && user?.uid === uid) store.set({ phase: 'in' });
    } catch (err) {
      fail(err);
    } finally {
      store.set({ busy: false });
    }
  }

  /** Syncs now; while one is running, waits for that one. Never rejects. */
  function sync(mode: Mode = 'sync'): Promise<void> {
    if (store.get().phase !== 'in' && mode === 'sync') return Promise.resolve();
    const uid = user?.uid;
    running ??= run(mode).finally(() => {
      running = null;
      // Another account signed in meanwhile: its own sync was waiting for this one.
      if (user && user.uid !== uid) void sync();
    });
    return running;
  }

  const unsent = () => store.get().phase === 'in' && game.save() !== syncedSave;

  /** Everything here is in the cloud, as far as this device knows. */
  const allSent = () => agreed && !running && !unsent() && readLink(storage)?.replace === undefined;

  /** Sends what is left, within SIGN_OUT_WAIT_MS. False: something is still only here. */
  async function sendAll(): Promise<boolean> {
    const send = async () => {
      if (running) await running;
      if (!allSent()) await sync();
    };
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      send(),
      new Promise((done) => {
        wait = setTimeout(done, SIGN_OUT_WAIT_MS);
      }),
    ]);
    clearTimeout(wait);
    return store.get().phase === 'in' && allSent();
  }

  async function leave(confirmed: boolean): Promise<void> {
    const uid = user?.uid;
    if (!uid) return;
    const link = readLink(storage);
    const synced = agreed || (link?.uid === uid && link.epoch !== null);
    // Never joined with the account (unanswered, or no first sync yet): it may be the only
    // copy of this device's progress, so it stays.
    const clears = store.get().phase === 'in' && synced;
    if (clears) {
      if (!(await sendAll())) {
        const { error, phase } = store.get();
        if (phase === 'in') {
          store.set({ error: error === null || error === 'failed' ? 'unsent' : error });
        }
        return;
      }
      // Looked at after the sync: that may itself have made a new backup.
      const risk = game.backupAtRisk();
      if (risk !== null && !(confirmed && risk === warnedOf)) {
        warnedOf = risk;
        store.set({ leaving: true });
        return;
      }
    }
    const sent = game.save();
    const backup = game.backupAtRisk();
    await (await connect()).signOut();
    if (user && user.uid !== uid) return;
    // Firebase may only tell us later. Until we know, emptying the save would start a sync
    // that brings the cloud's progress straight back.
    onUser(null);
    if (!clears) {
      const left = readLink(storage);
      if (left?.uid === uid && left.epoch === null) writeLink(storage, null);
    } else if (game.save() !== sent || game.backupAtRisk() !== backup) {
      store.set({ error: 'kept' }); // played on in another tab: that is not in the cloud
    } else {
      game.clear();
      writeLink(storage, null);
    }
  }
  let leavingNow = false;

  return {
    store,
    sync: () => sync(),
    /** Start-up: loads the service only on a device that is signed in. */
    start(): void {
      if (readLink(storage)?.on) connect().catch(fail);
    },
    /** A sign-in button is on the screen (the title, the 存檔 settings): load now, so the sign-in tap can open its window at once. */
    prepare(): void {
      connect().catch(fail);
    },
    async signIn(): Promise<void> {
      const mine = ++attempt;
      store.set({ signing: true, error: null });
      report({ type: 'start' });
      try {
        await (await connect()).signIn();
        report({ type: 'done' });
      } catch (err) {
        report(signInFailure(err));
        if (mine === attempt && !user) fail(err);
      } finally {
        if (mine === attempt) store.set({ signing: false });
      }
    },
    /**
     * The player is back on the page. Firebase takes 8 s or more to notice a closed window, so
     * the buttons come back on sooner. That is not a cancel: the sign-in may still succeed, and
     * only its own result is reported. Pressing again makes Firebase cancel the older one.
     */
    returned(): void {
      if (!store.get().signing) return;
      const mine = attempt;
      setTimeout(() => {
        if (mine === attempt && store.get().signing) store.set({ signing: false });
      }, RETURN_WAIT_MS);
    },
    /**
     * Signs out and empties this device, but only once everything is in the cloud; otherwise
     * it stays signed in and says why. `confirmed` answers `leaving`.
     */
    async signOut(confirmed = false): Promise<void> {
      if (leavingNow) return;
      leavingNow = true;
      store.set({ leaving: false, error: null });
      try {
        await leave(confirmed);
      } catch (err) {
        fail(err);
      } finally {
        leavingNow = false;
      }
    },
    /** The player keeps the backup, and stays signed in. */
    stay(): void {
      warnedOf = null;
      store.set({ leaving: false });
    },
    /** Answers `question`: bring this device's progress along, or take the account's. */
    async choose(answer: 'merge' | 'cloud'): Promise<void> {
      const uid = user?.uid;
      if (running) await running;
      if (store.get().phase === 'choose' && uid && user?.uid === uid) await sync(answer);
    },
    /** The save or the screen changed. */
    changed(): void {
      const resting = game.resting();
      const arrived = resting && !wasResting;
      wasResting = resting;
      if (!resting || !unsent()) return;
      if (arrived) {
        void sync();
        return;
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        if (game.resting() && unsent()) void sync();
      }, SYNC_DELAY_MS);
    },
    hidden(): void {
      if (unsent()) void sync();
    },
    shown(): void {
      if (game.canApply() && Date.now() - lastTry >= VISIBLE_GAP_MS) void sync();
    },
  };
}
