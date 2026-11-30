/**
 * 開始畫面's Google sign-in (2026-11-30): Google's own button, not a pixel one, as its branding
 * guidelines ask (https://developers.google.com/identity/branding-guidelines): the colours,
 * the logo, the words and the spacing must stay as they are. Once signed in, the account
 * takes its place; the slot keeps its height, so nothing on the screen moves.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { CLOUD_ON, cloud } from '../core/cloud';
import { readLink } from '../core/cloudLink';
import { t } from '../core/i18n';
import { browserStorage } from '../core/storageKeys';
import { useStore } from '../core/store';
import { CloudGroup, errorText } from './settings/CloudGroup';
import './titleSignIn.css';
import { useModal } from './useModal';

/** The start key waits at most this long (ms) for a first sync. */
const FIRST_SYNC_WAIT_MS = 5_000;

/**
 * True while this device's first sync runs (for a few seconds at most): starting before the
 * progress is here would ask a returning player the first-visit questions.
 */
export function useFirstSync(): boolean {
  const { phase, busy } = useStore(cloud.store);
  const first = phase === 'in' && busy && readLink(browserStorage())?.epoch === null;
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!first) return;
    const timer = setTimeout(() => setLate(true), FIRST_SYNC_WAIT_MS);
    return () => clearTimeout(timer);
  }, [first]);
  return first && !late;
}

function GoogleLogo() {
  return (
    <svg class="google-logo" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

/** `onChoose` opens the question about another account's progress again. */
export function TitleSignIn({ onChoose }: { onChoose: () => void }) {
  const { ready, phase, email, busy, signing, error } = useStore(cloud.store);
  // Loaded now, so the tap can open Google's window at once (phones block it otherwise).
  useEffect(() => {
    if (CLOUD_ON) cloud.prepare();
  }, []);
  if (!CLOUD_ON) return null;

  // Signed in last time, and the account is still being read: show neither button nor account.
  const restoring = phase === 'out' && !error && readLink(browserStorage())?.on === true;
  return (
    <div class="title-sign-in" data-testid="title-sign-in">
      {phase === 'out' && !restoring && (
        <button
          type="button"
          class="google-button"
          disabled={signing || (!ready && !error)}
          onClick={() => (ready ? void cloud.signIn() : cloud.prepare())}
          data-testid="title-google"
        >
          <GoogleLogo />
          <span>{t('使用 Google 帳戶登入', 'Sign in with Google')}</span>
        </button>
      )}
      {phase === 'choose' && (
        <button type="button" class="pixel-button" onClick={onChoose}>
          {t('選擇要用的進度', 'Choose your progress')}
        </button>
      )}
      {phase === 'in' && !error && (
        <p class="title-account">
          {busy ? t('同步中…', 'Syncing…') : t(`已登入：${email}`, `Signed in: ${email}`)}
        </p>
      )}
      <p class="title-sign-in-error" role="status" aria-live="polite">
        {error ? errorText(error) : ''}
      </p>
    </div>
  );
}

/** Signed in to another account than this device's progress: the same question as in 設定. */
export function AccountDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref, onClose);
  return (
    <div class="account-overlay">
      <div
        ref={ref}
        class="pixel-panel account-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('雲端存檔', 'Cloud save')}
        tabIndex={-1}
      >
        <CloudGroup />
        <button type="button" class="pixel-button" onClick={onClose}>
          {t('稍後再選', 'Later')}
        </button>
      </div>
    </div>
  );
}
