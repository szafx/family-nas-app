import * as Device from 'expo-device';
import { requestPermissionsAsync } from 'expo-media-library';
import { router, Stack } from 'expo-router';
import { type ReactNode, useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';

import {
  backupPickedFiles,
  backupTargetLabel,
  statBackupDir,
  stopBackup,
  syncPhotos,
} from '@/backup/photo-sync';
import { setBackupTaskEnabled } from '@/backup/background';
import { useBackupState } from '@/backup/store';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Button } from '@/components/ui/button';
import { Icon, type IconName } from '@/components/ui/icon';
import { TextPrompt } from '@/components/ui/text-prompt';
import { ToastHost } from '@/components/ui/toast-host';
import { Radius, Spacing } from '@/constants/theme';
import { useTabBarPadding } from '@/hooks/use-tab-bar-padding';
import { useTheme } from '@/hooks/use-theme';
import { formatDate, formatSize } from '@/lib/files';
import { errorMessage, showMessage, toast } from '@/lib/notify';
import { ensureUploadPass, getUploadPass } from '@/lib/upload-auth';
import { getPrefs, setPrefs, usePrefs } from '@/session/prefs';
import { pickMedia } from '@/transfers/upload';

/** 目录名里去掉文件系统不认的字符。 */
function sanitizeName(raw: string): string {
  return raw.replace(/[\\/:*?"<>|]/g, '').trim() || '设备';
}

const OUTCOME_TEXT: Record<string, string> = {
  done: '备份完成',
  paused: '已暂停',
  disabled: '备份未启用',
  busy: '已有备份在进行',
  'no-permission': '没有相册访问权限',
  'no-network': '当前不是 Wi-Fi（已开启仅 Wi-Fi）',
  'need-password': '需要上传密码',
  error: '备份出错',
};

export default function BackupScreen() {
  const theme = useTheme();
  const prefs = usePrefs();
  const state = useBackupState();
  const tabPadBottom = useTabBarPadding();
  const [editingName, setEditingName] = useState(false);
  // 网盘实际存量（每轮备份结束后/进入页面时刷新，不依赖本地记录）。
  const [cloudStat, setCloudStat] = useState<{ files: number; bytes: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void statBackupDir().then((s) => {
      if (!cancelled) setCloudStat(s);
    });
    return () => {
      cancelled = true;
    };
  }, [prefs.backupDeviceName, state.lastRunAt]);

  async function toggle(next: boolean) {
    if (!next) {
      setPrefs({ backupEnabled: false });
      void setBackupTaskEnabled(false);
      return;
    }
    const perm = await requestPermissionsAsync();
    if (!perm.granted) {
      showMessage('需要相册权限', '请在系统设置中允许访问相册后再开启备份。');
      return;
    }
    if (!prefs.backupDeviceName) {
      const fallback = Platform.OS === 'ios' ? 'iPhone' : Device.modelName || 'Android';
      setPrefs({ backupDeviceName: sanitizeName(Device.deviceName || fallback) });
    }
    setPrefs({ backupEnabled: true });
    void setBackupTaskEnabled(true);
    void runNow();
  }

  async function runNow() {
    // 「立即备份」即用户想备份：自动打开总开关、解除暂停并注册后台任务。
    const p0 = getPrefs();
    if (!p0.backupEnabled) {
      const perm = await requestPermissionsAsync();
      if (!perm.granted) {
        showMessage('需要相册权限', '请在系统设置中允许访问相册后再备份。');
        return;
      }
      setPrefs({ backupEnabled: true });
      void setBackupTaskEnabled(true);
    }
    if (getPrefs().backupPaused) setPrefs({ backupPaused: false });
    // 上传需要密码：没有就走全局密码弹窗（输入一次后持久保存，后台备份也能用）。
    const pass = getUploadPass() ?? (await ensureUploadPass());
    if (!pass) return;
    try {
      const outcome = await syncPhotos({});
      if (outcome === 'done') toast('本轮备份完成');
      else if (outcome === 'no-permission')
        showMessage('没有相册访问权限', '请在系统设置中允许访问相册。');
      else if (outcome === 'no-network') toast('仅 Wi-Fi 模式下才会上传，当前网络不符合');
      else if (outcome === 'busy') toast('备份进行中…');
      else if (outcome === 'need-password') toast('需要上传密码才能备份');
      else if (outcome === 'error') showMessage('备份出错', state.lastError ?? '');
    } catch (e) {
      showMessage('备份出错', errorMessage(e));
    }
  }

  async function pickAndBackup() {
    // 手动备份不需要打开自动备份开关（设备目录名会自动初始化）。
    const picked = await pickMedia();
    if (picked.length === 0) return;
    const pass = getUploadPass() ?? (await ensureUploadPass());
    if (!pass) return;
    const outcome = await backupPickedFiles(picked);
    if (outcome === 'done') toast(`已备份 ${picked.length} 个文件`);
    else if (outcome === 'busy') toast('已有备份在进行');
    else if (outcome === 'error') toast('备份出错，请重试');
  }

  const statusLine = prefs.backupPaused
    ? '已暂停，点「继续备份」恢复'
    : state.running
      ? state.total > 0
        ? `上传中 ${state.uploaded + state.skipped + state.failed}/${state.total}（跳过 ${state.skipped}，失败 ${state.failed}）`
        : '正在扫描相册…'
      : state.lastRunAt
        ? `上次备份：${formatDate(new Date(state.lastRunAt).toISOString())}${state.lastOutcome && state.lastOutcome !== 'done' ? `（${OUTCOME_TEXT[state.lastOutcome] ?? state.lastOutcome}）` : ''}`
        : '尚未备份过';

  return (
    <ThemedView style={[styles.flex, { paddingBottom: tabPadBottom }]}>
      <Stack.Screen options={{ title: '相册备份', headerBackTitle: '设置' }} />
      <ScrollView contentContainerStyle={styles.body}>
        <View style={[styles.card, { backgroundColor: theme.surfacePrimary }]}>
          <View style={styles.hintRow}>
            <Icon name="info" color={theme.primary} />
            <ThemedText type="caption" themeColor="textSecondary" style={styles.flex}>
              {Platform.OS === 'ios'
                ? '新照片会自动备份到网盘的「照片备份」目录。iOS 不允许应用常驻后台：打开 App 时会立即同步，充电或夜间系统空闲时也会尽量补备份。'
                : '新照片会自动备份到网盘的「照片备份」目录：打开 App 时同步，后台约每 15 分钟也会尝试一次。'}
            </ThemedText>
          </View>
        </View>

        <Section title="备份">
          <Row
            icon="backup"
            title="自动备份照片"
            subtitle="新照片自动上传到网盘"
            trailing={
              <Switch
                value={prefs.backupEnabled}
                onValueChange={(v) => void toggle(v)}
                trackColor={{ true: theme.primary }}
              />
            }
          />
          <Row
            icon="smartphone"
            title="设备名"
            subtitle={prefs.backupDeviceName ?? '默认使用本机名称'}
            onPress={() => setEditingName(true)}
            chevron
          />
          <Row icon="folder" title="备份位置" subtitle={backupTargetLabel()} />
        </Section>

        <Section title="选项">
          <Row
            icon="videocam"
            title="包含视频"
            subtitle="视频体积大，建议在 Wi-Fi 下"
            trailing={
              <Switch
                value={prefs.backupIncludeVideos}
                onValueChange={(v) => setPrefs({ backupIncludeVideos: v })}
                trackColor={{ true: theme.primary }}
              />
            }
          />
          <Row
            icon="wifi"
            title="仅 Wi-Fi 上传"
            trailing={
              <Switch
                value={prefs.backupWifiOnly}
                onValueChange={(v) => setPrefs({ backupWifiOnly: v })}
                trackColor={{ true: theme.primary }}
              />
            }
          />
          {Platform.OS === 'ios' ? (
            <Row
              icon="cloud"
              title="包含 iCloud 照片"
              subtitle="不在本机的照片会先从 iCloud 下载"
              trailing={
                <Switch
                  value={prefs.backupIncludeICloud}
                  onValueChange={(v) => setPrefs({ backupIncludeICloud: v })}
                  trackColor={{ true: theme.primary }}
                />
              }
            />
          ) : null}
        </Section>

        <Section title="手动备份">
          <Row
            icon="photo_library"
            title="选择照片备份"
            subtitle="从系统相册多选照片/视频，备份到网盘"
            onPress={() => void pickAndBackup()}
            chevron
          />
          <Row
            icon="collections"
            title="备份指定相簿"
            subtitle="按相簿整簿备份"
            onPress={() => router.push('/backup-albums')}
            chevron
          />
        </Section>

        <Section title="状态">
          <Row icon="schedule" title={statusLine} />
          <Row
            icon="cloud_done"
            title={
              cloudStat
                ? `网盘已存 ${cloudStat.files} 个文件 · ${formatSize(cloudStat.bytes)}`
                : '正在统计网盘存量…'
            }
            subtitle="直接统计网盘备份目录里的实际文件"
          />
          <Row
            icon="restart_alt"
            title="重置备份进度"
            subtitle="网盘备份被清空后点此，下轮从相册最早重新比对（已有文件自动跳过）"
            onPress={() => {
              setPrefs({ backupWatermark: 0 });
              toast('已重置，下次同步将从头比对');
            }}
            chevron
          />
          {state.running && state.total > 0 ? (
            <View style={styles.progressWrap}>
              <View style={[styles.progressTrack, { backgroundColor: theme.surfaceSecondary }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      backgroundColor: theme.primary,
                      width: `${Math.min(100, Math.round(((state.uploaded + state.skipped + state.failed) * 100) / Math.max(1, state.total)))}%`,
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}
        </Section>

        <View style={styles.actions}>
          {state.running ? (
            <Button title="停止备份" icon="pause" variant="secondary" onPress={stopBackup} />
          ) : prefs.backupPaused ? (
            <Button
              title="继续备份"
              icon="backup"
              onPress={() => {
                setPrefs({ backupPaused: false });
                void runNow();
              }}
            />
          ) : (
            <Button title="立即备份" icon="backup" onPress={() => void runNow()} />
          )}
        </View>
      </ScrollView>

      <TextPrompt
        visible={editingName}
        title="设备名"
        label="备份目录名（不同设备各用各的目录）"
        initialValue={prefs.backupDeviceName ?? ''}
        submitLabel="保存"
        cancelLabel="取消"
        onSubmit={(value) => {
          setPrefs({ backupDeviceName: sanitizeName(value) });
          setEditingName(false);
        }}
        onCancel={() => setEditingName(false)}
      />
      <ToastHost />
    </ThemedView>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      <ThemedText type="smallBold" themeColor="primary" style={styles.sectionTitle}>
        {title}
      </ThemedText>
      <View style={[styles.card, { backgroundColor: theme.surfacePrimary }]}>{children}</View>
    </View>
  );
}

type RowProps = {
  icon: IconName;
  title: string;
  subtitle?: string;
  onPress?: () => void;
  chevron?: boolean;
  trailing?: ReactNode;
};

function Row({ icon, title, subtitle, onPress, chevron, trailing }: RowProps) {
  const theme = useTheme();
  const content = (
    <>
      <Icon name={icon} color={theme.textPrimary} />
      <View style={styles.flex}>
        <ThemedText numberOfLines={2}>{title}</ThemedText>
        {subtitle ? (
          <ThemedText type="caption" themeColor="textSecondary" numberOfLines={2}>
            {subtitle}
          </ThemedText>
        ) : null}
      </View>
      {trailing}
      {chevron ? <Icon name="chevron_right" color={theme.textSecondary} /> : null}
    </>
  );
  if (!onPress) return <View style={styles.row}>{content}</View>;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.surfaceSecondary }]}>
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { padding: Spacing.three, gap: Spacing.four, paddingBottom: Spacing.six },
  section: { gap: Spacing.two },
  sectionTitle: { paddingHorizontal: Spacing.two },
  card: { borderRadius: Radius.medium, overflow: 'hidden' },
  hintRow: { flexDirection: 'row', gap: Spacing.two, padding: Spacing.three },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.three,
    minHeight: 56,
  },
  progressWrap: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.three },
  progressTrack: { height: 6, borderRadius: 3, overflow: 'hidden' },
  progressFill: { height: '100%', borderRadius: 3 },
  actions: { gap: Spacing.two },
});
