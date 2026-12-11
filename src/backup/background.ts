import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';

import { syncPhotos } from './photo-sync';

export const BACKUP_TASK = 'photo-backup';

// 必须在模块加载时定义（后台被系统拉起时也走这条路径）。
TaskManager.defineTask(BACKUP_TASK, async () => {
  const outcome = await syncPhotos({ background: true });
  return outcome === 'done' ||
    outcome === 'disabled' ||
    outcome === 'paused' ||
    outcome === 'busy' ||
    outcome === 'no-permission' ||
    outcome === 'no-network' ||
    outcome === 'need-password'
    ? BackgroundTask.BackgroundTaskResult.Success
    : BackgroundTask.BackgroundTaskResult.Failed;
});

/** 开关变化/启动时调用：确保后台任务注册状态与开关一致。 */
export async function setBackupTaskEnabled(enabled: boolean) {
  try {
    const registered = await TaskManager.isTaskRegisteredAsync(BACKUP_TASK);
    if (enabled && !registered) {
      await BackgroundTask.registerTaskAsync(BACKUP_TASK, { minimumInterval: 15 });
    } else if (!enabled && registered) {
      await BackgroundTask.unregisterTaskAsync(BACKUP_TASK);
    }
  } catch {
    // 后台任务不可用（模拟器/受限）时静默——前台同步仍然可用。
  }
}
