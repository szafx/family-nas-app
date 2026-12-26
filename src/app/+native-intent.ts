/**
 * expo-router 的「系统意图」入口：iOS 上从「用家庭网盘打开 / 拷贝到家庭网盘」
 * 送进来的文件是 file:// URL，重定向到上传页（share-upload）处理。
 */
export function redirectSystemPath({ path }: { path: string | null; initial: boolean }) {
  if (path && /^file:\/\//i.test(path)) {
    return `/share-upload?url=${encodeURIComponent(path)}`;
  }
  return path;
}
