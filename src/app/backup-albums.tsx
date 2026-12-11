import { Album } from 'expo-media-library';
import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from 'react-native';

import { backupAlbumById, backupTargetLabel } from '@/backup/photo-sync';
import { useBackupState } from '@/backup/store';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Banner } from '@/components/ui/banner';
import { Icon } from '@/components/ui/icon';
import { ToastHost } from '@/components/ui/toast-host';
import { Radius, Spacing } from '@/constants/theme';
import { useTabBarPadding } from '@/hooks/use-tab-bar-padding';
import { useTheme } from '@/hooks/use-theme';
import { toast } from '@/lib/notify';
import { ensureUploadPass, getUploadPass } from '@/lib/upload-auth';

type AlbumRow = { id: string; title: string };

/** 列出系统相簿，点一个就开始整簿备份（按月份目录归档到当前设备的备份目录）。 */
export default function BackupAlbumsScreen() {
  const theme = useTheme();
  const state = useBackupState();
  const tabPadBottom = useTabBarPadding();
  const [albums, setAlbums] = useState<AlbumRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeAlbum, setActiveAlbum] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const all = await Album.getAll();
        const rows: AlbumRow[] = [];
        for (const a of all) {
          try {
            rows.push({ id: a.id, title: await a.getTitle() });
          } catch {
            // 拿不到名字的相簿跳过。
          }
        }
        rows.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
        if (!cancelled) setAlbums(rows);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function backupAlbum(row: AlbumRow) {
    if (state.running) {
      toast('已有备份在进行，请等当前任务完成');
      return;
    }
    const pass = getUploadPass() ?? (await ensureUploadPass());
    if (!pass) return;
    setActiveAlbum(row.id);
    try {
      const outcome = await backupAlbumById(row.id);
      if (outcome === 'done') toast(`「${row.title}」备份完成`);
      else if (outcome === 'paused') toast('备份已暂停');
      else if (outcome === 'error') toast(`「${row.title}」备份出错`);
    } finally {
      setActiveAlbum(null);
    }
  }

  const subtitle = backupTargetLabel();

  return (
    <ThemedView style={[styles.flex, { paddingBottom: tabPadBottom }]}>
      <Stack.Screen options={{ title: '备份指定相簿', headerBackTitle: '备份' }} />
      {state.running ? (
        <View style={styles.bannerWrap}>
          <Banner
            kind="info"
            message={`${activeAlbum ? '正在备份所选相簿' : '正在备份'}：已处理 ${state.uploaded + state.skipped + state.failed}/${state.total || '…'}，失败 ${state.failed}`}
          />
        </View>
      ) : null}
      {error ? (
        <View style={styles.bannerWrap}>
          <Banner kind="error" message={error} />
        </View>
      ) : null}
      {albums === null && !error ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.primary} />
          <ThemedText themeColor="textSecondary" style={styles.pad}>
            正在读取相簿…
          </ThemedText>
        </View>
      ) : (
        <FlatList
          data={albums ?? []}
          keyExtractor={(a) => a.id}
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            <ThemedText type="caption" themeColor="textSecondary" style={styles.hint}>
              选一个相簿，把里面的照片和视频备份到 {subtitle}（已在网盘的同名文件自动跳过）。
            </ThemedText>
          }
          ListEmptyComponent={
            <View style={styles.center}>
              <Icon name="photo_library" size={48} color={theme.textSecondary} />
              <ThemedText themeColor="textSecondary" style={styles.pad}>
                相册里还没有相簿
              </ThemedText>
            </View>
          }
          renderItem={({ item }) => {
            const busy = activeAlbum === item.id;
            return (
              <Pressable
                onPress={() => void backupAlbum(item)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.row,
                  { backgroundColor: pressed ? theme.surfaceSecondary : theme.surfacePrimary },
                ]}>
                <Icon name="photo_library" color={theme.primary} />
                <ThemedText style={styles.flex} numberOfLines={1}>
                  {item.title}
                </ThemedText>
                {busy ? (
                  <ActivityIndicator color={theme.primary} />
                ) : (
                  <Icon name="backup" color={theme.textSecondary} />
                )}
              </Pressable>
            );
          }}
        />
      )}
      <ToastHost />
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { paddingTop: Spacing.two },
  bannerWrap: { padding: Spacing.three, paddingBottom: 0 },
  center: { alignItems: 'center', paddingTop: Spacing.six },
  list: { padding: Spacing.three, gap: Spacing.two },
  hint: { paddingBottom: Spacing.two },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.three,
    borderRadius: Radius.medium,
    minHeight: 56,
  },
});
