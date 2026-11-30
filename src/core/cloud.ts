/** 雲端存檔 joined to the game: the one CloudSync, and the page events that drive it. */
import { track } from './analytics';
import {
  appStore,
  backupAtRisk,
  clearAfterSignOut,
  currentNow,
  mergeFromCloud,
  replaceFromCloud,
} from './appState';
import { FIREBASE_CONFIG, cloudOn } from './cloudConfig';
import { createCloudSync, type SignInEvent } from './cloudSync';
import { createEmptySave } from './save';
import { settingsStore } from './settings';
import { browserStorage } from './storageKeys';

/** Whether this build and page offer 雲端存檔 at all. */
export const CLOUD_ON = cloudOn(FIREBASE_CONFIG, window.location.search);

const onScreen = (...screens: string[]) => screens.includes(appStore.get().screen);

/** 匿名使用統計: how a sign-in went, never whose it was. Starts without an outcome were left. */
function trackSignIn(event: SignInEvent): void {
  if (event.type === 'start') track('sign_in_start', { method: 'Google' });
  else if (event.type === 'done') track('login', { method: 'Google' });
  else if (event.type === 'cancel') track('sign_in_cancel', { reason: event.reason });
  else track('sign_in_error', { code: event.code });
}

export const cloud = createCloudSync(
  async () => (await import('./cloudFirebase')).createFirebaseBackend(FIREBASE_CONFIG),
  browserStorage(),
  {
    save: () => appStore.get().save,
    emptySave: () => createEmptySave(currentNow()),
    settings: () => settingsStore.get(),
    now: currentNow,
    resting: () => onScreen('title', 'town', 'result'),
    canApply: () => onScreen('title', 'town'),
    merge: mergeFromCloud,
    replace: replaceFromCloud,
    backupAtRisk: () => backupAtRisk()?.text ?? null,
    clear: clearAfterSignOut,
  },
  trackSignIn,
);

/** Call once at start-up. Does nothing while cloudConfig.ts is empty. */
export function startCloud(): void {
  if (!CLOUD_ON) return;
  appStore.subscribe(() => cloud.changed());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') cloud.hidden();
    else {
      cloud.shown();
      cloud.returned();
    }
  });
  // Google's window beside the page (on a computer) never hides it: focus tells instead.
  window.addEventListener('focus', () => cloud.returned());
  window.addEventListener('online', () => cloud.shown());
  cloud.start();
}
