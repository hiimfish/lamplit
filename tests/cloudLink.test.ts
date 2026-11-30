import { beforeEach, describe, expect, it } from 'vitest';
import { cloudOn } from '../src/core/cloudConfig';
import { daysSinceSync, noteReplaced, readLink, writeLink } from '../src/core/cloudLink';

const data = new Map<string, string>();
const storage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => void data.set(key, value),
  removeItem: (key: string) => void data.delete(key),
};
beforeEach(() => data.clear());

describe('cloudOn', () => {
  const full = { apiKey: 'k', authDomain: 'd', projectId: 'p', appId: 'i' };
  it('needs every value, and never runs with ?debugDate', () => {
    expect(cloudOn(full, '')).toBe(true);
    expect(cloudOn({ ...full, appId: '' }, '')).toBe(false);
    expect(cloudOn(full, '?debugDate=2026-12-01')).toBe(false);
  });
});

describe('the cloud link', () => {
  it('reads back what was written, and nothing from bad text or no storage', () => {
    const link = { uid: 'a', on: true, epoch: 3, base: { route: 'r', run: '' }, replace: 'x' };
    writeLink(storage, link);
    expect(readLink(storage)).toEqual(link);
    for (const bad of ['{', '[]', '{"uid":5}', 'null']) {
      data.set('lamplit.cloud.v1', bad);
      expect(readLink(storage)).toBeNull();
    }
    expect(readLink(null)).toBeNull();
  });

  it('notes a replacement only when signed in and synced before', () => {
    noteReplaced(storage, 't');
    expect(readLink(storage)).toBeNull();
    writeLink(storage, { uid: 'a', on: true, epoch: 1 });
    noteReplaced(storage, 't');
    expect(readLink(storage)?.replace).toBe('t');
    // Never synced: the cloud save has not been seen, so it must not be wiped.
    writeLink(storage, { uid: 'a', on: true, epoch: null });
    noteReplaced(storage, 't');
    expect(readLink(storage)?.replace).toBeUndefined();
  });

  it('forgets the account after a reset while signed out', () => {
    writeLink(storage, { uid: 'a', on: false, epoch: 4 });
    noteReplaced(storage, 't');
    expect(readLink(storage)).toBeNull();
  });

  it('counts the days since a sync only while signed in', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const link = { uid: 'a', on: true, epoch: 1, syncedAt: '2026-12-07T11:00:00Z' };
    writeLink(storage, link);
    expect(daysSinceSync(storage, now)).toBe(3);
    writeLink(storage, { ...link, on: false });
    expect(daysSinceSync(storage, now)).toBeNull();
  });
});
