/**
 * The Firebase side of 雲端存檔, behind CloudBackend. Only ever loaded with import() (it is
 * a large chunk), in the background of the title screen.
 */
import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import { doc, getFirestore, runTransaction, serverTimestamp } from 'firebase/firestore/lite';
import type { FirebaseConfig } from './cloudConfig';
import type { CloudDoc } from './cloudPlan';
import type { CloudBackend } from './cloudSync';

function readDoc(data: Record<string, unknown> | undefined): CloudDoc | null {
  if (!data) return null;
  const { epoch, code } = data;
  // A code that is not text decodes as 'notCode', so a bad document is never overwritten.
  return {
    epoch: Number.isSafeInteger(epoch) ? (epoch as number) : 1,
    code: typeof code === 'string' ? code : '',
  };
}

export function createFirebaseBackend(config: FirebaseConfig): CloudBackend {
  const app = initializeApp({ ...config });
  const auth = initializeAuth(app, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
    popupRedirectResolver: browserPopupRedirectResolver,
  });
  const db = getFirestore(app);
  return {
    watchUser: (listener) =>
      onAuthStateChanged(auth, (user) =>
        listener(user ? { uid: user.uid, email: user.email ?? '' } : null),
      ),
    async signIn() {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    },
    signOut: () => signOut(auth),
    update: (uid, plan) =>
      runTransaction(db, async (tx) => {
        const ref = doc(db, 'saves', uid);
        const result = await plan(readDoc((await tx.get(ref)).data()));
        if (result.write) tx.set(ref, { ...result.write, updatedAt: serverTimestamp() });
        return result;
      }),
  };
}
