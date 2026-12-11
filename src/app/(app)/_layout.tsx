import { NativeTabs } from 'expo-router/unstable-native-tabs';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useTranslation } from 'react-i18next';

import { setBackupTaskEnabled } from '@/backup/background';
import { syncPhotos } from '@/backup/photo-sync';
import { useTheme } from '@/hooks/use-theme';
import { getPrefs } from '@/session/prefs';
import { updateProfile } from '@/session/servers';
import { useSelf, useSession } from '@/session/session';
import { isRunning, useTransfers } from '@/transfers/store';

/** 前台自动备份的最小间隔。 */
const FOREGROUND_SYNC_INTERVAL = 15 * 60 * 1000;
let lastForegroundSync = 0;

export default function AppTabs() {
  const { t } = useTranslation();
  const theme = useTheme();
  const running = useTransfers().filter(isRunning).length;
  const { activeId, profiles } = useSession();
  const { data: self } = useSelf();

  // Profiles carried over from the single-server version don't know their account name yet.
  const savedName = profiles.find((p) => p.id === activeId)?.username;
  useEffect(() => {
    if (activeId && self && savedName === null) {
      updateProfile(activeId, { username: self.username });
    }
  }, [activeId, self, savedName]);

  // 相册备份：启动/回前台时确保后台任务注册，并按间隔跑一轮前台同步。
  useEffect(() => {
    if (!getPrefs().backupEnabled) return;
    void setBackupTaskEnabled(true);
    const kick = () => {
      const p = getPrefs();
      if (!p.backupEnabled || p.backupPaused) return;
      if (Date.now() - lastForegroundSync < FOREGROUND_SYNC_INTERVAL) return;
      lastForegroundSync = Date.now();
      void syncPhotos({});
    };
    kick();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') kick();
    });
    return () => sub.remove();
  }, []);

  return (
    <NativeTabs
      backgroundColor={theme.surfacePrimary}
      indicatorColor={theme.selected}
      labelStyle={{ selected: { color: theme.primary } }}>
      <NativeTabs.Trigger name="files">
        <NativeTabs.Trigger.Label>{t('general.files')}</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="folder" md="folder" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="transfers">
        <NativeTabs.Trigger.Label>{t('mobile.transfers')}</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="arrow.up.arrow.down" md="swap_vert" />
        {/* `hidden` is ignored once the badge has a value, so leave it out entirely at zero. */}
        {running > 0 ? (
          <NativeTabs.Trigger.Badge>{String(running)}</NativeTabs.Trigger.Badge>
        ) : null}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="shares">
        <NativeTabs.Trigger.Label>{t('mobile.shares')}</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="square.and.arrow.up" md="share" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="settings">
        <NativeTabs.Trigger.Label>{t('general.settings')}</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf="gearshape" md="settings" />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
