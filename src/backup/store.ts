import { useSyncExternalStore } from 'react';

/** 相册备份的运行状态（内存态，界面订阅用；持久信息在 prefs）。 */
export type SyncOutcome =
  | 'done'
  | 'disabled'
  | 'busy'
  | 'paused'
  | 'no-permission'
  | 'no-network'
  | 'need-password'
  | 'error';

export type BackupState = {
  running: boolean;
  /** 本轮待处理总数（扫描完成后才知道）。 */
  total: number;
  uploaded: number;
  skipped: number;
  failed: number;
  lastRunAt: number | null;
  lastOutcome: SyncOutcome | null;
  lastError: string | null;
};

const IDLE: BackupState = {
  running: false,
  total: 0,
  uploaded: 0,
  skipped: 0,
  failed: 0,
  lastRunAt: null,
  lastOutcome: null,
  lastError: null,
};

let state: BackupState = { ...IDLE };
const listeners = new Set<() => void>();

export function getBackupState(): BackupState {
  return state;
}

export function setBackupState(patch: Partial<BackupState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBackupState(): BackupState {
  return useSyncExternalStore(subscribe, getBackupState);
}
