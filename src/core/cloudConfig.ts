/**
 * The Firebase project behind 雲端存檔 (Google sign-in and the save in Firestore). These
 * values are public by design: what protects the saves is firestore.rules and the project's
 * authorised domains. Copied from Firebase console → project settings → your web app.
 * While any is empty the feature is off: no sign-in button, and Firebase is never loaded.
 */
export interface FirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

export const FIREBASE_CONFIG: FirebaseConfig = {
  apiKey: 'AIzaSyBtTJa7tQhrv8kmkehPlC9REfzUF2Sw2_w',
  authDomain: 'lamplit-b1703.firebaseapp.com',
  projectId: 'lamplit-b1703',
  appId: '1:191290525558:web:0858f1a94d9638295d5c57',
};

/** Whether 雲端存檔 exists at all; never in a `?debugDate` session (its save is not real). */
export function cloudOn(config: FirebaseConfig, search: string): boolean {
  if (Object.values(config).some((value) => value === '')) return false;
  return !new URLSearchParams(search).has('debugDate');
}
