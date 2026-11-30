/**
 * Decides what one sync does with this device's save and the cloud's. No network and no
 * storage here, so every case can be tested.
 */
import { baseOf, hasProgress, type CloudLink, type SyncBase } from './cloudLink';
import { mergeSaves, type SaveData } from './save';
import { decodeSaveCode, encodeSaveCode, type CodeError } from './saveCode';
import type { Settings } from './settings';

/** The document at `saves/{uid}`: the save as a save code, and its epoch (CloudLink.epoch). */
export interface CloudDoc {
  epoch: number;
  code: string;
}

/** Longest code stored; firestore.rules has the same limit (a document holds 1 MiB). */
export const MAX_CLOUD_CODE = 1_000_000;

/** The cloud save cannot be read, or ours is too large to store. Nothing is written. */
export class CloudSaveError extends Error {
  readonly reason: CodeError;
  constructor(reason: CodeError) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Merges the cloud's save with ours. Progress merges per item, as between two tabs. For the
 * route and the exam in progress, the side that changed since the last sync wins (ours if
 * both did); on a first sync (no base) the cloud's route wins.
 */
export function mergeCloud(
  local: SaveData,
  remote: SaveData,
  base: SyncBase | undefined,
): SaveData {
  if (!base) return mergeSaves(remote, local);
  const merged = mergeSaves(local, remote);
  const ours = baseOf(local);
  const theirs = baseOf(remote);
  if (ours.route === base.route) merged.route = remote.route;
  else if (theirs.route === base.route) merged.route = local.route;
  if (ours.run !== theirs.run) {
    let run = merged.examRun;
    if (ours.run === base.run) run = remote.examRun;
    else if (theirs.run === base.run) run = local.examRun;
    if (run) merged.examRun = run;
    else delete merged.examRun;
  }
  return merged;
}

/** JSON with sorted keys: equal for two saves that hold the same progress. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** Whether `save` already holds everything in `other`: merging it in would change nothing. */
export function holdsAll(save: SaveData, other: SaveData): boolean {
  return canonical(mergeSaves(save, other)) === canonical(save);
}

/**
 * What to ask before a first sync, when this device has progress: `merge` if the account has
 * some too, `upload` if it has none. Throws CloudSaveError when that cannot be told.
 */
export async function firstQuestion(
  remote: CloudDoc | null,
  now: Date,
): Promise<'merge' | 'upload'> {
  if (!remote) return 'upload';
  const read = await decodeSaveCode(remote.code, now);
  if (!read.ok) throw new CloudSaveError(read.reason);
  return hasProgress(read.save) ? 'merge' : 'upload';
}

export interface SyncInput {
  local: SaveData;
  link: CloudLink | null;
  remote: CloudDoc | null;
  settings: Settings;
  now: Date;
  /** 只用這個帳號的進度: take the cloud's save, or this empty one if there is none. */
  takeCloud?: SaveData;
}

export interface SyncPlan {
  /** What to write to the cloud; null leaves it alone. */
  write: CloudDoc | null;
  /** The save both sides have afterwards. */
  save: SaveData;
  /** How this device gets `save`: it has it already, merged in, or in place of its own. */
  apply: 'none' | 'merge' | 'replace';
  epoch: number;
}

async function pack(save: SaveData, epoch: number, input: SyncInput): Promise<CloudDoc> {
  const code = await encodeSaveCode(save, input.settings, input.now);
  if (code.length > MAX_CLOUD_CODE) throw new CloudSaveError('tooLarge');
  return { epoch, code };
}

/** Throws CloudSaveError, and then nothing may be written. */
export async function planSync(input: SyncInput): Promise<SyncPlan> {
  const { local, link, remote, takeCloud } = input;
  const known = link?.epoch ?? null;
  const top = Math.max(1, remote?.epoch ?? 0, known ?? 0);

  // Our replacement comes first: it must work even when the cloud save cannot be read.
  if (!takeCloud && link?.replace !== undefined && known !== null) {
    const epoch = top + 1;
    return { write: await pack(local, epoch, input), save: local, apply: 'none', epoch };
  }
  if (!remote) {
    const save = takeCloud ?? local;
    const write = await pack(save, top, input);
    return { write, save, apply: takeCloud ? 'replace' : 'none', epoch: top };
  }

  const read = await decodeSaveCode(remote.code, input.now);
  if (!read.ok) throw new CloudSaveError(read.reason);
  if (takeCloud || (known !== null && remote.epoch > known)) {
    // Already the same (another tab took it): replacing again would lose the backup.
    const same = canonical(read.save) === canonical(local);
    const apply = same ? 'none' : 'replace';
    return { write: null, save: read.save, apply, epoch: remote.epoch };
  }

  const save = mergeCloud(local, read.save, link?.base);
  const text = canonical(save);
  const changed = text !== canonical(read.save) || top !== remote.epoch;
  return {
    write: changed ? await pack(save, top, input) : null,
    save,
    apply: text === canonical(local) ? 'none' : 'merge',
    epoch: top,
  };
}
