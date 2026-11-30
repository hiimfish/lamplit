import { computeLayout, type Layout } from '../layout';
import type { TaskOutcome } from '../learning/sessionPlan';
import { hasProgress, noteReplaced } from './cloudLink';
import { holdsAll } from './cloudPlan';
import {
  createEmptySave,
  loadSave,
  mergeSaves,
  resolveNow,
  saveKeyFor,
  writeSave,
  type SaveData,
} from './save';
import { importedSave, type ImportMode } from './saveCode';
import { settingsStore, type Settings } from './settings';
import { STORAGE_KEYS } from './storageKeys';
import { createStore } from './store';

type Screen =
  | 'title'
  /** The first-visit questions (WelcomeScreen). */
  | 'welcome'
  | 'town'
  | 'task'
  | 'review'
  | 'sprint'
  | 'listen'
  | 'progress'
  | 'exam'
  | 'skip'
  | 'grammar'
  | 'result'
  /** Development only: a few questions of one kind (開發測試 in the town). */
  | 'devquiz';

/** What the result screen shows after a task, a daily review, a 單字快練 round or a 文法快練 round. */
interface ResultData {
  kind: 'task' | 'review' | 'sprint' | 'grammar';
  unitId?: string;
  taskId?: string;
  outcome: TaskOutcome;
  /** Coins earned this round (already added to the save). */
  coins: number;
}

export interface AppState {
  screen: Screen;
  layout: Layout;
  save: SaveData;
  /** The task being played, as `${unitId}/${taskId}` parts. */
  activeTask?: { unitId: string; taskId: string };
  /** The Act (1 to 4) whose 結業考 is open on the exam screen. */
  activeExam?: number;
  /** The Act (1 to 3) whose 跳級考 is open on the skip screen. */
  activeSkip?: number;
  /**
   * What the town shows: an act (index into ACTS) and, when a location is open,
   * its unit. Unset until the player picks one; the town then opens on the act
   * with the task to continue.
   */
  town?: { act: number; unitId?: string; picking?: boolean };
  result?: ResultData;
  /**
   * Development only (開發測試): the screen was opened from the dev list, so when it has
   * nothing to do today (no due words, no new words, no story heard) it uses the first
   * place's content instead. Cleared when the town shows again.
   */
  devPlay?: boolean;
  /** Development only: the question kind 開發測試 plays on the devquiz screen. */
  devKind?: string;
  /** The last write to localStorage failed; cleared by the next one that works. */
  saveError?: boolean;
}

/**
 * The stage box (the window less the notch and rounded sides, styles.css), else the window.
 * Until styles.css is in, #stage is a plain block inside the body's margin: use the window.
 */
function measure(): Layout {
  const stage = typeof document === 'undefined' ? null : document.getElementById('stage');
  const placed = stage !== null && getComputedStyle(stage).position === 'fixed';
  const w = placed ? stage.clientWidth : window.innerWidth;
  const h = placed ? stage.clientHeight : window.innerHeight;
  return computeLayout(w, h, window.devicePixelRatio || 1);
}

/** The app's clock. `?debugDate=YYYY-MM-DD` shifts the date for testing reviews. */
export function currentNow(): Date {
  return resolveNow(window.location.search, new Date());
}

function readStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** `?debugDate` plays on a separate save so the real one (and its streak) stays untouched. */
const saveKey = saveKeyFor(window.location.search);

/** The save text this tab last read or wrote; anything else in storage came from another tab. */
let lastSynced: string | null = null;

function readStored(storage: Storage): string | null {
  try {
    return storage.getItem(saveKey);
  } catch {
    return null;
  }
}

/** The stored saveGeneration that this tab's save belongs to. */
let generation: string | null = null;

/** Null for the `?debugDate` save: replacing that one must not touch the real save. */
function readGeneration(storage: Storage): string | null {
  if (saveKey !== STORAGE_KEYS.save) return null;
  try {
    return storage.getItem(STORAGE_KEYS.saveGeneration);
  } catch {
    return null;
  }
}

/** Marks the save about to be written as a replacement; `byPlayer` sends it to the cloud too. */
function startGeneration(storage: Storage, byPlayer: boolean): void {
  if (saveKey !== STORAGE_KEYS.save) return;
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  generation = token;
  try {
    storage.setItem(STORAGE_KEYS.saveGeneration, token);
  } catch {
    // storage refused: other tabs merge instead
  }
  if (byPlayer) noteReplaced(storage, token);
}

/** True once after another tab replaced the save. */
function replacedElsewhere(storage: Storage): boolean {
  const stored = readGeneration(storage);
  if (stored === null || stored === generation) return false;
  generation = stored;
  return true;
}

function initialSave(): SaveData {
  const storage = readStorage();
  const now = currentNow();
  if (!storage) return createEmptySave(now);
  generation = readGeneration(storage);
  lastSynced = readStored(storage);
  return loadSave(storage, now, saveKey);
}

export const appStore = createStore<AppState>({
  screen: 'title',
  layout: measure(),
  save: initialSave(),
});

type DayStamp = (save: SaveData, now: Date) => SaveData;

/** Writes today's line of `history` into each save (set by the UI, which knows the town). */
let stampDay: DayStamp = (save) => save;

export function setDayStamp(stamp: DayStamp): void {
  stampDay = stamp;
}

/**
 * Stores the new save in memory and in localStorage. Call after every answer.
 * If another tab wrote since we last synced, the two saves are merged per item
 * instead of one overwriting the other; if it replaced the save (a reset), that one stays.
 * Today's history line is brought up to date.
 */
export function commitSave(save: SaveData): void {
  const storage = readStorage();
  const now = currentNow();
  let next = save;
  if (storage) {
    const stored = readStored(storage);
    if (stored !== null && stored !== lastSynced) {
      const other = loadSave(storage, now, saveKey);
      next = replacedElsewhere(storage) ? other : mergeSaves(save, other);
    }
  }
  next = stampDay(next, now);
  appStore.set({ save: next });
  persist(storage, next);
}

/** Writes the save; a failure (or no storage at all) raises `saveError` until a write works. */
function persist(storage: Storage | null, save: SaveData): void {
  const ok = storage !== null && writeSave(storage, save, saveKey);
  if (ok) lastSynced = readStored(storage);
  if (ok === !!appStore.get().saveError) appStore.set({ saveError: !ok });
}

/**
 * Another tab saved: merge its progress into ours so neither undoes the other.
 * The other tab is the one just played, so its save leads (its route, its exam run).
 * One that it replaced (a reset, 完全取代) is taken as it is.
 * A cleared storage (key null, or our key gone) keeps what we have and writes it back.
 */
function onStorage(event: StorageEvent): void {
  if (event.key !== saveKey && event.key !== null) return;
  const storage = readStorage();
  if (!storage) return;
  const stored = readStored(storage);
  const memory = appStore.get().save;
  if (event.key === null || stored === null) {
    persist(storage, memory);
    return;
  }
  lastSynced = stored;
  const other = loadSave(storage, currentNow(), saveKey);
  appStore.set({ save: replacedElsewhere(storage) ? other : mergeSaves(other, memory) });
}

/**
 * Writes a save read from a save code. 合併 merges it into the current progress;
 * 完全取代 replaces it, and only then are the code's settings applied too. The raw
 * save as it was is kept under STORAGE_KEYS.preImportSave first. Returns the new save.
 */
export function applyImport(
  imported: SaveData,
  settings: Settings | undefined,
  mode: ImportMode,
): SaveData {
  const storage = readStorage();
  if (storage) {
    const before = readStored(storage);
    try {
      if (before !== null) storage.setItem(STORAGE_KEYS.preImportSave, before);
    } catch {
      // no room for the backup; the import still goes ahead
    }
    // 完全取代 must not be merged with what another tab wrote meanwhile.
    if (mode === 'replace') {
      lastSynced = before;
      startGeneration(storage, true);
    }
  }
  commitSave(importedSave(appStore.get().save, imported, mode));
  if (mode === 'replace' && settings) settingsStore.set(settings);
  return appStore.get().save;
}

/**
 * 重置進度 (設定): an empty save in place of this device's progress. The old save is kept
 * under STORAGE_KEYS.preImportSave first (as before a 完全取代 import), and it is not merged
 * with what is stored. Settings (voices, 中文, ...) stay as they are.
 * Signed in to 雲端存檔, the cloud save and the other devices follow.
 */
export function resetProgress(): void {
  replaceSave(createEmptySave(currentNow()), true);
}

/** 雲端存檔: `save` already holds both our progress and the cloud's. */
export function mergeFromCloud(save: SaveData): void {
  commitSave(save);
}

/** 雲端存檔: progress replaced on another device, or the account's progress was chosen. */
export function replaceFromCloud(save: SaveData): void {
  replaceSave(save, false);
}

/**
 * The backup (還原上一次的進度) when it holds progress the current save does not: signing out
 * deletes it, so the player is asked first. `text` tells one backup from another.
 */
export function backupAtRisk(): { text: string; save: SaveData } | null {
  const storage = readStorage();
  if (!storage) return null;
  let text: string | null;
  try {
    text = storage.getItem(STORAGE_KEYS.preImportSave);
  } catch {
    return null;
  }
  if (!text) return null;
  const save = loadSave(storage, currentNow(), STORAGE_KEYS.preImportSave);
  return hasProgress(save) && !holdsAll(appStore.get().save, save) ? { text, save } : null;
}

/**
 * Signed out of 雲端存檔, with the progress safely there: this device goes back to an empty
 * save, and the backup goes too (還原上一次的進度 would show it to the next player). Settings stay.
 */
export function clearAfterSignOut(): void {
  replaceSave(createEmptySave(currentNow()), false);
  const storage = readStorage();
  try {
    storage?.removeItem(STORAGE_KEYS.preImportSave);
    storage?.removeItem(STORAGE_KEYS.lastExport);
  } catch {
    // storage refused
  }
}

/** Keeps the old save as the backup, then puts `save` in its place without merging. */
function replaceSave(save: SaveData, byPlayer: boolean): void {
  const storage = readStorage();
  if (storage) {
    const before = readStored(storage);
    try {
      if (before !== null) storage.setItem(STORAGE_KEYS.preImportSave, before);
    } catch {
      // no room for the backup; the replacement still goes ahead
    }
    lastSynced = before;
    startGeneration(storage, byPlayer);
  }
  appStore.set({
    town: undefined,
    activeTask: undefined,
    activeExam: undefined,
    activeSkip: undefined,
    result: undefined,
  });
  commitSave(save);
}

window.addEventListener('storage', onStorage);

export function remeasureLayout(): Layout {
  const layout = measure();
  appStore.set({ layout });
  return layout;
}

/** Whether a save is kept from before the last 完全取代 import or 重置進度. */
export function hasBackup(): boolean {
  const storage = readStorage();
  try {
    return !!storage?.getItem(STORAGE_KEYS.preImportSave);
  } catch {
    return false;
  }
}

/**
 * 還原上一次的進度 (設定): the save kept before the last 完全取代 import or 重置進度 comes back,
 * and the progress it replaces becomes the backup, so a wrong press can be swapped back. Not
 * merged with what is stored. False when there is no backup or no storage.
 */
export function restoreBackup(): boolean {
  const storage = readStorage();
  if (!storage || !hasBackup()) return false;
  const restored = loadSave(storage, currentNow(), STORAGE_KEYS.preImportSave);
  const current = readStored(storage);
  try {
    if (current !== null) storage.setItem(STORAGE_KEYS.preImportSave, current);
    else storage.removeItem(STORAGE_KEYS.preImportSave);
  } catch {
    // the swap could not keep the current save; the restore still goes ahead
  }
  lastSynced = current;
  startGeneration(storage, true);
  appStore.set({
    town: undefined,
    activeTask: undefined,
    activeExam: undefined,
    activeSkip: undefined,
    result: undefined,
  });
  commitSave(restored);
  return true;
}
