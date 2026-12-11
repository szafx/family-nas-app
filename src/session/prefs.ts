import { useSyncExternalStore } from 'react';

import { readJson, StorageKeys, writeJson } from '@/session/storage';

export type SortBy = 'name' | 'size' | 'modified';

export type Prefs = {
  viewMode: 'list' | 'grid';
  sortBy: SortBy;
  sortAsc: boolean;
  /** SAF tree URI granted for downloads. */
  downloadDirUri: string | null;
  lockEnabled: boolean;
  /** Seconds in background before the screen lock re-engages. */
  lockGraceSeconds: number;
  /** 相册自动备份：总开关。 */
  backupEnabled: boolean;
  /** 备份设备名（备份目录 = /照片备份/<名字>/）；null = 首次启用时用设备名。 */
  backupDeviceName: string | null;
  backupIncludeVideos: boolean;
  backupWifiOnly: boolean;
  /** iOS：备份存在 iCloud、本地没有的照片（会触发下载）。 */
  backupIncludeICloud: boolean;
  /** 已备份到的最新 creationTime（ms）；下次从这里回退几天增量扫描。 */
  backupWatermark: number;
  /** 用户手动暂停了备份（停止按钮）；恢复前不再自动触发。 */
  backupPaused: boolean;
};

const DEFAULT_PREFS: Prefs = {
  viewMode: 'list',
  sortBy: 'name',
  sortAsc: true,
  downloadDirUri: null,
  lockEnabled: false,
  lockGraceSeconds: 60,
  backupEnabled: false,
  backupDeviceName: null,
  backupIncludeVideos: false,
  backupWifiOnly: true,
  backupIncludeICloud: false,
  backupWatermark: 0,
  backupPaused: false,
};

let prefs: Prefs = { ...DEFAULT_PREFS, ...readJson<Partial<Prefs>>(StorageKeys.prefs) };
const listeners = new Set<() => void>();

export function getPrefs(): Prefs {
  return prefs;
}

export function setPrefs(patch: Partial<Prefs>) {
  prefs = { ...prefs, ...patch };
  writeJson(StorageKeys.prefs, prefs);
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs);
}
