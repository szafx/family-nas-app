import { getBaseUrl } from '@/api/client';
import { readJson, writeJson } from '@/session/storage';

/**
 * 上传密码会话状态：
 * 上传（写操作）前若没有密码，弹窗让用户输入；密码随 X-Upload-Pass 头发给服务端校验。
 * 下载与浏览不需要密码。输入过一次后持久化到 SecureStore（加密存储），
 * 这样相册自动备份在后台也能无交互上传；登出时清除。
 */

const SAVED_PASS_KEY = 'fb.uploadPass';

let pass: string | null = null;
let showListener: ((show: boolean) => void) | null = null;
let waiters: ((pass: string | null) => void)[] = [];

/** App 启动时恢复已保存的密码（SecureStore 同步读取，一次即可）。 */
export function restoreUploadPass() {
  if (pass) return;
  const saved = readJson<string>(SAVED_PASS_KEY);
  if (saved) pass = saved;
}

// 模块加载即恢复（后台备份任务被系统拉起时没有 UI，要求密码随模块就绪）。
restoreUploadPass();

export function getUploadPass(): string | null {
  return pass;
}

export function clearUploadPass() {
  pass = null;
  writeJson(SAVED_PASS_KEY, null);
}

export function subscribeUploadAuth(listener: (show: boolean) => void) {
  showListener = listener;
  return () => {
    if (showListener === listener) showListener = null;
  };
}

/** 确保拿到上传密码：有则直接返回，没有则弹窗等待用户输入；取消返回 null。 */
export function ensureUploadPass(): Promise<string | null> {
  if (pass) return Promise.resolve(pass);
  showListener?.(true);
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

/** 弹窗结果回填：pass 为 null 表示用户取消。密码验证通过后持久化，供后台备份使用。 */
export function resolveUploadAuth(next: string | null) {
  if (next) {
    pass = next;
    writeJson(SAVED_PASS_KEY, next);
  }
  showListener?.(false);
  const pending = waiters;
  waiters = [];
  for (const resolve of pending) resolve(next);
}

/** 用服务端的 /__upload_auth 接口校验密码是否正确。 */
export async function verifyUploadPass(candidate: string): Promise<boolean> {
  const base = getBaseUrl();
  if (!base) return false;
  try {
    const res = await fetch(`${base}/__upload_auth?pwd=${encodeURIComponent(candidate)}`, {
      cache: 'no-store',
    });
    return res.ok;
  } catch {
    return false;
  }
}
