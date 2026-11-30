/** 設定 → 存檔 → 雲端存檔: Google sign-in, the state of the sync, and signing out. */
import { useEffect } from 'preact/hooks';
import { backupAtRisk, currentNow } from '../../core/appState';
import { cloud } from '../../core/cloud';
import { readLink } from '../../core/cloudLink';
import type { CloudError, CloudState } from '../../core/cloudSync';
import { isEnglish, t } from '../../core/i18n';
import { CODE_ERRORS, encodeSaveCode, saveFileName } from '../../core/saveCode';
import { settingsStore } from '../../core/settings';
import { browserStorage } from '../../core/storageKeys';
import { useStore } from '../../core/store';

/** What went wrong, in words for the player. */
export function errorText(error: CloudError): string {
  switch (error) {
    case 'popup':
      return t(
        '瀏覽器擋住了登入視窗，請允許彈出視窗再試一次。',
        'The browser blocked the sign-in window. Allow pop-ups and try again.',
      );
    case 'domain':
      return t('這個網址還不能用 Google 登入。', "Google sign-in isn't set up for this address.");
    case 'denied':
      return t(
        '雲端拒絕了這次同步，請登出再登入一次。',
        'The cloud refused this sync. Sign out and in again.',
      );
    case 'failed':
      return t(
        '連不上雲端，進度還在這台裝置上，請稍後再試。',
        "Couldn't reach the cloud. Your progress is still on this device; try again later.",
      );
    case 'unsent':
      return t(
        '最新的進度還沒上傳，所以沒有登出，也沒有清除。請連上網路後再試。',
        "Your latest progress isn't uploaded yet, so you are still signed in and nothing was cleared. Connect to the internet and try again.",
      );
    case 'kept':
      return t(
        '已登出，但另一個分頁有新的進度，所以這台裝置的進度沒有清除。',
        'Signed out, but another tab had new progress, so the progress on this device was not cleared.',
      );
    case 'tooNew':
      return CODE_ERRORS.tooNew;
    case 'tooLarge':
      return t('存檔太大，放不進雲端。', 'The save is too large for the cloud.');
    case 'unsupported':
      return t(
        '這個瀏覽器讀不了雲端存檔，請換新版瀏覽器。',
        "This browser can't read the cloud save. Try a newer browser.",
      );
    default:
      return t(
        '雲端的存檔讀不出來，所以沒有同步，也沒有改動它。',
        "The cloud save can't be read, so nothing was synced or changed.",
      );
  }
}

function syncedText(): string {
  const time = readLink(browserStorage())?.syncedAt;
  if (!time) return t('還沒有同步過。', 'Not synced yet.');
  const when = new Date(time).toLocaleString(isEnglish() ? 'en' : 'zh-TW', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
  return t(`上次同步：${when}`, `Last sync: ${when}`);
}

/** The question before anything is written, and its two answers. */
function questionText(question: CloudState['question'], email: string) {
  switch (question) {
    case 'merge':
      return {
        ask: t(
          `這台裝置和 ${email} 的雲端都有進度。這台裝置的進度是你的，就選合併（合併後不能分開）；是別人的，就只用雲端的（這台裝置的進度會留作備份）。`,
          `Both this device and ${email} have progress. If the progress here is yours, merge it (this can't be undone). If it's someone else's, use the cloud's only (the progress here is kept as a backup).`,
        ),
        merge: t('合併兩邊的進度', 'Merge both'),
        cloud: t('只用雲端的進度', "Use the cloud's only"),
      };
    case 'upload':
      return {
        ask: t(
          `${email} 的雲端還沒有進度。這台裝置的進度是你的，就存到這個帳號；是別人的，就從頭開始（這台裝置的進度會留作備份）。`,
          `${email} has no progress in the cloud yet. If the progress here is yours, save it to this account. If it's someone else's, start over (the progress here is kept as a backup).`,
        ),
        merge: t('存到這個帳號', 'Save to this account'),
        cloud: t('從頭開始', 'Start over'),
      };
    case 'account':
      return {
        ask: t(
          `這台裝置的進度屬於另一個帳號。登入 ${email} 要怎麼處理？「只用這個帳號的進度」會換掉這台裝置的進度（舊的留作備份）；這個帳號沒有存檔的話，就從頭開始。`,
          `The progress on this device belongs to another account. How should it be used with ${email}? "Use this account's only" replaces it (the old progress is kept as a backup), or starts over if the account has no save.`,
        ),
        merge: t('合併兩邊的進度', 'Merge both'),
        cloud: t('只用這個帳號的進度', "Use this account's only"),
      };
  }
}

/** Downloads the backup that signing out would delete, as a save file for 匯入. */
async function downloadBackup(): Promise<void> {
  const backup = backupAtRisk();
  if (!backup) return;
  const code = await encodeSaveCode(backup.save, settingsStore.get(), new Date());
  const url = URL.createObjectURL(new Blob([code], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = saveFileName(currentNow()).replace('save', 'backup');
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CloudGroup() {
  const { ready, phase, email, busy, signing, error, question, leaving } = useStore(cloud.store);
  const asked = questionText(question, email);
  useEffect(() => cloud.prepare(), []);

  const status = busy || signing ? t('請稍候…', 'Please wait…') : error ? errorText(error) : '';
  return (
    <div class="settings-group settings-save" data-testid="cloud-group">
      <p class="settings-label">{t('雲端存檔', 'Cloud save')}</p>
      {phase === 'out' && (
        <>
          <p class="settings-note">
            {t(
              '用 Google 登入，換裝置也能接著玩。進度會存到 Google 的 Firebase，帳號只用來認出是你。不登入也可以照常玩。',
              'Sign in with Google to continue on any device. Progress is stored in Google Firebase; your account is only used to recognise you. You can also play without signing in.',
            )}
          </p>
          <div class="settings-actions">
            <button
              type="button"
              class="pixel-button"
              disabled={signing || (!ready && !error)}
              onClick={() => (ready ? void cloud.signIn() : cloud.prepare())}
              data-testid="cloud-sign-in"
            >
              {ready || !error ? t('用 Google 登入', 'Sign in with Google') : t('重試', 'Retry')}
            </button>
          </div>
        </>
      )}
      {phase === 'choose' && (
        <>
          <p class="settings-note">{asked.ask}</p>
          <div class="settings-actions settings-cloud-choices">
            <button
              type="button"
              class="pixel-button"
              disabled={busy}
              onClick={() => void cloud.choose('merge')}
              data-testid="cloud-merge"
            >
              {asked.merge}
            </button>
            <button
              type="button"
              class="pixel-button"
              disabled={busy}
              onClick={() => void cloud.choose('cloud')}
              data-testid="cloud-cloud"
            >
              {asked.cloud}
            </button>
          </div>
        </>
      )}
      {phase === 'in' && (
        <p class="settings-note">
          {t(`已登入：${email}`, `Signed in: ${email}`)}
          <br />
          {syncedText()}
          <br />
          {t(
            '登出時會先確認進度已上傳，再清除這台裝置的進度（設定不變）。',
            'Signing out first makes sure your progress is uploaded, then clears it from this device (settings stay).',
          )}
        </p>
      )}
      {leaving && (
        <>
          <p class="settings-note">
            {t(
              '這台裝置的備份（「還原上一次的進度」）裡有雲端沒有的進度，登出會一起刪掉。想留著就先下載備份。',
              'The backup on this device ("Restore last progress") has progress that is not in the cloud. Signing out deletes it. Download it first if you want to keep it.',
            )}
          </p>
          <div class="settings-actions settings-cloud-choices">
            <button type="button" class="pixel-button" onClick={() => void downloadBackup()}>
              {t('下載備份', 'Download backup')}
            </button>
            <button
              type="button"
              class="pixel-button"
              disabled={busy}
              onClick={() => void cloud.signOut(true)}
              data-testid="cloud-leave"
            >
              {t('刪除備份並登出', 'Delete backup and sign out')}
            </button>
            <button type="button" class="pixel-button" onClick={() => cloud.stay()}>
              {t('取消', 'Cancel')}
            </button>
          </div>
        </>
      )}
      {phase !== 'out' && !leaving && (
        <div class="settings-actions">
          {phase === 'in' && (
            <button
              type="button"
              class="pixel-button"
              disabled={busy}
              onClick={() => void cloud.sync()}
              data-testid="cloud-sync"
            >
              {t('立即同步', 'Sync now')}
            </button>
          )}
          <button
            type="button"
            class="pixel-button"
            disabled={busy}
            onClick={() => void cloud.signOut()}
            data-testid="cloud-sign-out"
          >
            {t('登出', 'Sign out')}
          </button>
        </div>
      )}
      <p class="settings-note" role="status" aria-live="polite">
        {status}
      </p>
    </div>
  );
}
