import { useQueryClient } from '@tanstack/react-query';
import { File, Paths } from 'expo-file-system';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { getSources } from '@/api/users';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Icon } from '@/components/ui/icon';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { formatSize } from '@/lib/files';
import { toast } from '@/lib/notify';
import { ensureUploadPass, getUploadPass } from '@/lib/upload-auth';
import { uploadFiles } from '@/transfers/upload';

/**
 * 「用家庭网盘打开」送进来的文件：直接上传到网盘根目录，完成后跳到文件列表。
 * 入口 URL 由 +native-intent.ts 重定向成 /share-upload?url=<file URL>。
 */
export default function ShareUploadScreen() {
  const params = useLocalSearchParams<{ url?: string; n?: string }>();
  const theme = useTheme();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState('正在准备上传…');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const rawParam = typeof params.url === 'string' ? params.url : '';
    if (!rawParam) return;
    let cancelled = false;

    void (async () => {
      setFailed(false);
      setMessage('正在准备上传…');
      let cacheCopy: File | null = null;
      let uri = '';
      try {
        // expo-router 把 query 参数解码成了 unicode；而 expo File 的原生上传要求合法的
        // percent-encoded URL（用未编码的中文路径上传会读出 0 字节），逐段编码回去。
        let decodedParam = rawParam;
        try {
          decodedParam = decodeURIComponent(rawParam);
        } catch {
          // 已解码的字符串原样使用。
        }
        const schemeMatch = /^(file:\/\/)(.*)$/i.exec(decodedParam);
        if (!schemeMatch) throw new Error('没有收到要上传的文件');
        uri = schemeMatch[1] + schemeMatch[2].split('/').map(encodeURIComponent).join('/');
        const name = decodeURIComponent(uri.split('/').pop() || '共享文件');

        // iOS 对 Documents/Inbox 里的文件做原生上传会发出空 body（实测 0 字节；同一个
        // 文件放 Library/Caches 或 Documents 根都正常）→ 先复制进缓存目录再上传。
        let uploadUri = uri;
        try {
          const src = new File(uri);
          const dest = new File(
            Paths.cache,
            `share-upload-${Date.now()}-${name.replace(/[^\w.\-]/g, '_')}`,
          );
          if (dest.exists) dest.delete();
          src.copy(dest);
          cacheCopy = dest;
          uploadUri = dest.uri;
        } catch {
          // 复制失败就按原路径试一次。
        }

        let size = 0;
        try {
          size = new File(uploadUri).size ?? 0;
        } catch {
          // 拿不到大小就按 0 交给上传。
        }
        if (!cancelled) {
          setMessage(`${name}\n${size > 0 ? `${formatSize(size)} · ` : ''}正在上传到网盘…`);
        }

        // 上传需要密码：没存过就走全局密码弹窗（输一次后持久保存）。
        const pass = getUploadPass() ?? (await ensureUploadPass());
        if (!pass) {
          setFailed(true);
          setMessage('未输入上传密码，已取消');
          return;
        }

        const sources = await getSources();
        const source = sources.find((s) => !s.readOnly) ?? sources[0];
        if (!source) throw new Error('没有可写入的存储源');

        const ok = await new Promise<boolean>((resolve) => {
          uploadFiles(
            [{ uri: uploadUri, name, size, mimeType: null }],
            { source: source.name, dir: '/', overwrite: false, chunkSizeMb: 10 },
            (succeeded) => resolve(succeeded),
          );
        });
        if (!ok) throw new Error('上传失败，请到传输列表查看详情');

        // 传完删掉系统放进 Documents/Inbox 的副本和缓存副本。开了
        // LSSupportsOpeningDocumentsInPlace 后来源可能是原位 URL（指向用户自己的原文件：
        // 文件 App、iCloud 等），那不是系统副本，删了等于删用户的数据——只有 Inbox 里的才删。
        // 注意 iOS 的 /var 与 /private/var 是同一目录（symlink），Paths.document.uri 不带
        // /private 而系统传的 file URL 常带 → 比较前先归一化，否则永远匹配不上。
        const normPath = (p: string) =>
          decodeURIComponent(p)
            .replace(/^file:\/\//i, '')
            .replace(/^\/private(?=\/)/, '');
        const inboxDir = normPath(Paths.document.uri).replace(/\/?$/, '/') + 'Inbox/';
        if (normPath(uri).startsWith(inboxDir)) {
          try {
            new File(uri).delete();
          } catch {
            // 删不掉不影响上传结果。
          }
        }
        try {
          cacheCopy?.delete();
        } catch {
          // 同上。
        }
        void queryClient.invalidateQueries({ queryKey: ['listing'] });
        toast(`已上传到网盘：${name}`);
        router.replace({ pathname: '/files/[source]', params: { source: source.name } });
      } catch (e) {
        try {
          cacheCopy?.delete();
        } catch {
          // ignore
        }
        if (!cancelled) {
          setFailed(true);
          setMessage(e instanceof Error ? e.message : String(e));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // 每次新的分享链接（url 参数 + 时间戳 n 变化）重新跑一遍上传。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.url, params.n]);

  return (
    <ThemedView style={styles.flex}>
      <Stack.Screen options={{ title: '上传到网盘' }} />
      <View style={styles.center}>
        {failed ? (
          <Icon name="error" size={48} color={theme.danger} />
        ) : (
          <ActivityIndicator color={theme.primary} size="large" />
        )}
        <ThemedText themeColor="textSecondary" style={styles.message}>
          {message}
        </ThemedText>
      </View>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.three,
    padding: Spacing.four,
  },
  message: { textAlign: 'center', lineHeight: 22 },
});
