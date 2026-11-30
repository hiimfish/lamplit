/**
 * What this device remembers about its cloud save, under STORAGE_KEYS.cloudLink. Kept apart
 * from cloudSync.ts so appState.ts can note a reset without loading any of the sync code.
 */
import type { ExamRun, SaveData } from './save';
import { STORAGE_KEYS, type MigrationStorage } from './storageKeys';

/**
 * The parts of a save where an older value may be the right one (a route changed back, an
 * exam given up), as they were at the last sync: they show which side changed since.
 */
export interface SyncBase {
  route: string;
  run: string;
}

export interface CloudLink {
  /** The account this device's progress belongs to. */
  uid: string;
  /** Signed in: Firebase is loaded at start-up. */
  on: boolean;
  /**
   * The cloud save's epoch at the last sync; null before the first. It goes up when the
   * progress is replaced (reset, 完全取代, 還原), so other devices take it without merging.
   */
  epoch: number | null;
  base?: SyncBase;
  /** Set while a replacement made here is still to be sent; a new value for each one. */
  replace?: string;
  /** ISO time of the last successful sync. */
  syncedAt?: string;
}

const runKey = (run: ExamRun | undefined): string =>
  run ? `${run.exam}/${run.seed}/${run.startedOn}` : '';

export function baseOf(save: SaveData): SyncBase {
  const { kind, start, weeks, askedOn } = save.route;
  return {
    route: JSON.stringify([kind, start, weeks ?? null, askedOn ?? null]),
    run: runKey(save.examRun),
  };
}

/** Whether there is anything to lose or to mix up; a chosen route alone is not progress. */
export function hasProgress(save: SaveData): boolean {
  return (
    Object.keys(save.tasks).length > 0 ||
    Object.keys(save.cards).length > 0 ||
    Object.keys(save.exams).length > 0 ||
    Object.keys(save.grammarSeen ?? {}).length > 0 ||
    save.checkpoints.length > 0 ||
    save.examRun !== undefined ||
    save.coins > 0 ||
    (save.skipTo ?? 0) > 0
  );
}

const isText = (value: unknown): value is string => typeof value === 'string';

export function readLink(storage: MigrationStorage | null): CloudLink | null {
  try {
    const raw = JSON.parse(storage?.getItem(STORAGE_KEYS.cloudLink) ?? 'null') as Record<
      string,
      unknown
    > | null;
    if (!raw || !isText(raw.uid) || raw.uid === '') return null;
    const link: CloudLink = {
      uid: raw.uid,
      on: raw.on === true,
      epoch: Number.isSafeInteger(raw.epoch) ? (raw.epoch as number) : null,
    };
    const base = raw.base as Partial<SyncBase> | undefined;
    if (base && isText(base.route) && isText(base.run)) {
      link.base = { route: base.route, run: base.run };
    }
    if (isText(raw.replace)) link.replace = raw.replace;
    if (isText(raw.syncedAt)) link.syncedAt = raw.syncedAt;
    return link;
  } catch {
    return null;
  }
}

export function writeLink(storage: MigrationStorage | null, link: CloudLink | null): void {
  try {
    if (link) storage?.setItem(STORAGE_KEYS.cloudLink, JSON.stringify(link));
    else storage?.removeItem(STORAGE_KEYS.cloudLink);
  } catch {
    // storage refused: the next sync merges as if it were the first
  }
}

/**
 * The player replaced this device's progress on purpose. Signed in (and synced before), the
 * cloud save is replaced too. Signed out, the device forgets its account instead, so signing
 * in later brings the cloud save back rather than wiping it.
 */
export function noteReplaced(storage: MigrationStorage | null, token: string): void {
  const link = readLink(storage);
  if (!link) return;
  if (!link.on) writeLink(storage, null);
  else if (link.epoch !== null) writeLink(storage, { ...link, replace: token });
}

/** Whole days since the last sync of a signed-in device, or null. */
export function daysSinceSync(storage: MigrationStorage | null, now: Date): number | null {
  const link = readLink(storage);
  const time = link?.on && link.syncedAt ? Date.parse(link.syncedAt) : NaN;
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.floor((now.getTime() - time) / 86_400_000));
}
