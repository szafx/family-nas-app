import * as Device from 'expo-device';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import {
  Album,
  Asset,
  AssetField,
  MediaType,
  type AssetMetadata,
  Query,
  requestPermissionsAsync,
} from 'expo-media-library';
import { getAssetInfoAsync } from 'expo-media-library/legacy';
import * as Network from 'expo-network';

import { createFolder, getListing } from '@/api/resources';
import { getSources } from '@/api/users';
import { getUploadPass } from '@/lib/upload-auth';
import { getPrefs, setPrefs } from '@/session/prefs';
import { cancelTransfer } from '@/transfers/store';
import { uploadFiles, type PickedFile } from '@/transfers/upload';

import { getBackupState, setBackupState, type SyncOutcome } from './store';

/** 网盘里的备份根目录：/照片备份/<设备名>/<相簿名>/ */
export const BACKUP_ROOT = '照片备份';
/** 不属于任何相簿的照片放到这个文件夹。 */
export const CAMERA_ROLL = '相机胶卷';
/** 每次向相册查询的页大小。 */
const PAGE = 200;
/** 每批同时交给上传队列的文件数。 */
const BATCH = 8;
/** 后台任务单轮最多处理（扫描+上传）的资产数，跑不完下一轮继续。 */
const BACKGROUND_LIMIT = 40;
/** 水位线回退窗口：兜住从其他设备迟到的旧照片。 */
const WATERMARK_OVERLAP = 7 * 24 * 3600 * 1000;
/** 超过该大小的文件走分块上传（可直接读相册文件路径）；更小的先复制进沙盒。 */
const CHUNK_MB = 10;

let running = false;
let runningSince = 0;
/** 超过该时长视为僵死（App 后台被系统冻结导致 Promise 挂起），允许开新一轮。 */
const STALE_RUN_MS = 30 * 60 * 1000;
/** 本轮正在上传的 transfer id，用于「停止」时取消。 */
const activeIds = new Set<string>();
/** 本轮复制到沙盒缓存的文件，传完/停止后删除。 */
const tempFiles = new Set<File>();

export function isBackupRunning() {
  return running;
}

/** 停止本轮备份：立刻取消正在上传的文件，并暂停后续轮次直到用户恢复。 */
export function stopBackup() {
  setPrefs({ backupPaused: true });
  for (const id of activeIds) cancelTransfer(id);
  activeIds.clear();
  cleanupTemp();
}

function cleanupTemp() {
  for (const f of tempFiles) {
    try {
      f.delete();
    } catch {
      // 已删或不存在。
    }
  }
  tempFiles.clear();
}

/** 相簿名 → 文件夹名：去掉文件系统不认的字符。 */
function sanitizeDirName(raw: string): string {
  return raw.replace(/[\\/:*?"<>|]/g, '').trim() || '未命名相簿';
}

/**
 * 确保已有设备名（手动备份不依赖自动备份开关）：没有就用本机名称初始化。
 * 返回设备目录名。
 */
export function ensureBackupDeviceName(): string {
  const prefs = getPrefs();
  if (prefs.backupDeviceName) return prefs.backupDeviceName;
  const fallback = Platform.OS === 'ios' ? 'iPhone' : Device.modelName || 'Android';
  const raw = Device.deviceName || fallback;
  const name = raw.replace(/[\/:*?"<>|]/g, '').trim() || '设备';
  setPrefs({ backupDeviceName: name });
  return name;
}

async function ensureDir(source: string, path: string) {
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const name = path.slice(path.lastIndexOf('/') + 1);
  try {
    await createFolder(source, parent ? `/${parent}/` : '/', name);
  } catch {
    // 已存在（409）也继续。
  }
}

/** 扫描相册中水位线之后的照片/视频（按创建时间升序）。 */
async function scanAssets(
  since: number,
  includeVideos: boolean,
  limit: number,
): Promise<AssetMetadata[]> {
  const types = includeVideos ? [MediaType.IMAGE, MediaType.VIDEO] : [MediaType.IMAGE];
  const out: AssetMetadata[] = [];
  let offset = 0;
  for (;;) {
    const page = await new Query()
      .within(AssetField.MEDIA_TYPE, types)
      .gte(AssetField.CREATION_TIME, since)
      .orderBy({ key: AssetField.CREATION_TIME, ascending: true })
      .limit(PAGE)
      .offset(offset)
      .exeForMetadata();
    out.push(...page);
    if (page.length < PAGE || out.length >= limit) break;
    offset += page.length;
  }
  return out.slice(0, limit);
}

/** 资产所属的相簿名（清洗后去重）；空数组表示不属于任何相簿。 */
async function albumDirNamesOf(assetId: string): Promise<string[]> {
  try {
    const albums = await new Asset(assetId).getAlbums();
    const names: string[] = [];
    for (const album of albums) {
      try {
        const title = sanitizeDirName(await album.getTitle());
        if (!names.includes(title)) names.push(title);
      } catch {
        // 拿不到名字就跳过。
      }
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * 取资产的可上传文件。相册文件（/var/mobile/Media/…）对分块上传可直接读取；
 * 但小文件走的原生普通上传任务对相册路径会发出空 body（实测 0 字节），
 * 所以小文件先复制进 App 沙盒缓存再传，传完删除。
 * 返回 null 表示内容不可读（iCloud-only 等），跳过不上传。
 */
async function prepareFile(id: string, name: string): Promise<Omit<PickedFile, 'relDir'> | null> {
  let uri: string | null = null;
  try {
    uri = await new Asset(id).getUri();
  } catch {
    uri = null;
  }
  // legacy 导出的 localUri 作为兜底（新 API 拿不到时）。
  if (!uri) {
    try {
      const info = await getAssetInfoAsync(id, { shouldDownloadFromNetwork: false });
      uri = info?.localUri ?? null;
    } catch {
      uri = null;
    }
  }
  if (!uri) return null;

  const src = new File(uri);
  const size = src.size ?? 0;
  if (size <= 0) return null;

  let uploadUri = uri;
  let uploadSize = size;
  if (size <= CHUNK_MB * 1024 * 1024) {
    // 小文件：复制进沙盒，普通上传任务才能读到内容。
    try {
      const safe = name.replace(/[^\w.\-]/g, '_');
      const dest = new File(Paths.cache, `photo-backup-${id.slice(-8)}-${safe}`);
      if (dest.exists) dest.delete();
      src.copy(dest);
      const copied = dest.size ?? 0;
      if (copied <= 0) throw new Error('empty copy');
      tempFiles.add(dest);
      uploadUri = dest.uri;
      uploadSize = copied;
    } catch {
      return null;
    }
  }
  return { uri: uploadUri, name, size: uploadSize, mimeType: null };
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** 列目录已有文件（名 → 大小）；0 字节的视为未备份。 */
async function listExisting(source: string, dir: string): Promise<Map<string, number>> {
  const names = new Map<string, number>();
  try {
    const listing = await getListing(source, `/${dir}/`);
    for (const item of listing.items) {
      if (!item.isDir && item.size > 0) names.set(item.name, item.size);
    }
  } catch {
    // 目录还不存在。
  }
  return names;
}

/** 把一批文件交给上传队列并等全部结束；返回 [成功数, 失败数]。 */
async function uploadBatch(
  source: string,
  deviceDir: string,
  files: PickedFile[],
  onProgress: () => void,
): Promise<[number, number]> {
  if (files.length === 0) return [0, 0];
  let uploaded = 0;
  let failed = 0;
  let remaining = files.length;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const ids = uploadFiles(
    files,
    { source, dir: `/${deviceDir}/`, overwrite: false, chunkSizeMb: CHUNK_MB },
    (ok) => {
      if (ok) uploaded++;
      else failed++;
      onProgress();
      if (--remaining === 0) resolveDone();
    },
  );
  for (const id of ids) activeIds.add(id);
  await done;
  activeIds.clear();
  cleanupTemp();
  return [uploaded, failed];
}

function finishManual(outcome: SyncOutcome, error?: string): SyncOutcome {
  running = false;
  cleanupTemp();
  setBackupState({
    running: false,
    lastRunAt: Date.now(),
    lastOutcome: outcome,
    lastError: error ?? null,
  });
  return outcome;
}

/**
 * 同步一轮相册到网盘。照片按所属相簿归到各自文件夹（不属于任何相簿的进「相机胶卷」），
 * 同一张照片属于多个相簿时各文件夹各存一份。
 * `background` 为 true 时按后台限额处理，且绝不请求交互（缺上传密码放弃本轮）；
 * 用户暂停（backupPaused）时同样跳过。
 */
export async function syncPhotos(opts: { background?: boolean } = {}): Promise<SyncOutcome> {
  const background = opts.background === true;
  const prefs = getPrefs();
  if (!prefs.backupEnabled) return 'disabled';
  ensureBackupDeviceName();
  if (prefs.backupPaused) return 'paused';
  if (running && Date.now() - runningSince < STALE_RUN_MS) return 'busy';
  running = true;
  runningSince = Date.now();
  setBackupState({ running: true, total: 0, uploaded: 0, skipped: 0, failed: 0, lastError: null });

  const finish = (outcome: SyncOutcome, error?: string): SyncOutcome => {
    running = false;
    cleanupTemp();
    setBackupState({
      running: false,
      lastRunAt: Date.now(),
      lastOutcome: outcome,
      lastError: error ?? null,
    });
    return outcome;
  };

  try {
    const perm = await requestPermissionsAsync();
    if (!perm.granted) return finish('no-permission');

    if (prefs.backupWifiOnly) {
      const net = await Network.getNetworkStateAsync();
      if (net.type !== Network.NetworkStateType.WIFI) return finish('no-network');
    }

    // 后台没有 UI 可弹密码框：没密码就放弃本轮，等用户在前台输入一次后自动记住。
    if (!getUploadPass()) return finish('need-password');

    const sources = await getSources();
    const source = sources.find((s) => !s.readOnly) ?? sources[0];
    if (!source) return finish('error', '没有可写的存储源');

    const deviceDir = `${BACKUP_ROOT}/${prefs.backupDeviceName}`;
    await ensureDir(source.name, BACKUP_ROOT);
    await ensureDir(source.name, deviceDir);

    const since = Math.max(0, prefs.backupWatermark - WATERMARK_OVERLAP);
    const limit = background ? BACKGROUND_LIMIT : Number.MAX_SAFE_INTEGER;
    const assets = await scanAssets(since, prefs.backupIncludeVideos, limit);
    setBackupState({ total: assets.length });

    // 每个相簿文件夹只列一次已有文件。
    const dirExisting = new Map<string, Map<string, number>>();
    const existingOf = async (dir: string): Promise<Map<string, number>> => {
      let names = dirExisting.get(dir);
      if (!names) {
        names = await listExisting(source.name, `${deviceDir}/${dir}`);
        dirExisting.set(dir, names);
      }
      return names;
    };

    let uploaded = 0;
    let skipped = 0;
    let failed = 0;
    let watermark = prefs.backupWatermark;
    const report = () => setBackupState({ uploaded, skipped, failed });

    for (const batch of chunk(assets, BATCH)) {
      if (getPrefs().backupPaused) return finish('paused');
      const files: PickedFile[] = [];
      for (const meta of batch) {
        const name = meta.filename ?? `${meta.id.split('/').pop() ?? meta.id}.jpg`;

        // iCloud-only 的照片默认跳过（本地无文件，取 URI 会触发下载）。
        // getIsInCloud 仅 iOS 有实现，Android 抛异常按「本地」处理。
        let inCloud = false;
        try {
          inCloud = await new Asset(meta.id).getIsInCloud();
        } catch {
          inCloud = false;
        }
        if (!prefs.backupIncludeICloud && inCloud) {
          skipped++;
          continue;
        }

        const albumDirs = await albumDirNamesOf(meta.id);
        const dirs = albumDirs.length > 0 ? albumDirs : [CAMERA_ROLL];

        // 该文件在哪些相簿文件夹里还缺。
        const missing: string[] = [];
        for (const dir of dirs) {
          const existing = await existingOf(dir);
          if (!existing.has(name)) missing.push(dir);
        }
        if (missing.length === 0) {
          skipped++;
          continue;
        }

        const picked = await prepareFile(meta.id, name);
        if (!picked) {
          failed++;
          continue;
        }
        for (const dir of missing) {
          await ensureDir(source.name, `${deviceDir}/${dir}`);
          files.push({ ...picked, relDir: dir });
          dirExisting.get(dir)!.set(name, picked.size);
        }
      }

      if (files.length > 0) {
        const [ok, bad] = await uploadBatch(source.name, deviceDir, files, report);
        uploaded += ok;
        failed += bad;
        report();
      }

      const maxTs = Math.max(...batch.map((m) => m.creationTime ?? 0));
      if (maxTs > watermark) {
        watermark = maxTs;
        setPrefs({ backupWatermark: watermark });
      }
      if (background && uploaded + failed >= BACKGROUND_LIMIT) break;
    }

    return finish(failed > 0 && uploaded === 0 ? 'error' : 'done');
  } catch (e) {
    return finish('error', e instanceof Error ? e.message : String(e));
  }
}

/** 上传一批用户手选的文件（选择照片备份）：按归属相簿分目录，查不到归属的进相机胶卷。 */
export async function backupPickedFiles(picked: PickedFile[]): Promise<SyncOutcome> {
  const prefs = getPrefs();
  ensureBackupDeviceName();
  if (running && Date.now() - runningSince < STALE_RUN_MS) return 'busy';
  running = true;
  runningSince = Date.now();
  setBackupState({ running: true, total: picked.length, uploaded: 0, skipped: 0, failed: 0 });
  try {
    if (!getUploadPass()) {
      running = false;
      return 'need-password';
    }
    const sources = await getSources();
    const source = sources.find((s) => !s.readOnly) ?? sources[0];
    if (!source) return finishManual('error');
    const deviceDir = `${BACKUP_ROOT}/${prefs.backupDeviceName}`;
    await ensureDir(source.name, BACKUP_ROOT);
    await ensureDir(source.name, deviceDir);

    const files: PickedFile[] = [];
    for (const f of picked) {
      const dirs = f.assetId ? await albumDirNamesOf(f.assetId) : [];
      const dir = dirs.length > 0 ? dirs[0] : CAMERA_ROLL;
      await ensureDir(source.name, `${deviceDir}/${dir}`);
      files.push({ ...f, relDir: dir });
    }
    const [ok, bad] = await uploadBatch(source.name, deviceDir, files, () => {});
    running = false;
    setBackupState({
      running: false,
      uploaded: ok,
      failed: bad,
      lastRunAt: Date.now(),
      lastOutcome: bad > 0 && ok === 0 ? 'error' : 'done',
    });
    return bad > 0 && ok === 0 ? 'error' : 'done';
  } catch (e) {
    return finishManual('error', e instanceof Error ? e.message : String(e));
  }
}

/** 备份整个指定相簿到它的同名文件夹（相簿页用）。不动自动备份的水位线。 */
export async function backupAlbumById(albumId: string): Promise<SyncOutcome> {
  const prefs = getPrefs();
  ensureBackupDeviceName();
  if (running && Date.now() - runningSince < STALE_RUN_MS) return 'busy';
  if (prefs.backupPaused) return 'paused';
  running = true;
  runningSince = Date.now();
  setBackupState({ running: true, total: 0, uploaded: 0, skipped: 0, failed: 0, lastError: null });
  try {
    if (!getUploadPass()) {
      running = false;
      return 'need-password';
    }
    const sources = await getSources();
    const source = sources.find((s) => !s.readOnly) ?? sources[0];
    if (!source) return finishManual('error');
    const deviceDir = `${BACKUP_ROOT}/${prefs.backupDeviceName}`;
    await ensureDir(source.name, BACKUP_ROOT);
    await ensureDir(source.name, deviceDir);

    const album = new Album(albumId);
    let title: string;
    try {
      title = sanitizeDirName(await album.getTitle());
    } catch {
      title = '未命名相簿';
    }
    const dir = `${deviceDir}/${title}`;
    await ensureDir(source.name, dir);
    const existing = await listExisting(source.name, dir);

    let uploaded = 0;
    let skipped = 0;
    let failed = 0;
    let scanned = 0;
    let offset = 0;
    const report = () => setBackupState({ total: scanned, uploaded, skipped, failed });

    for (;;) {
      if (getPrefs().backupPaused) return finishManual('paused');
      const page = await new Query()
        .album(album)
        .orderBy({ key: AssetField.CREATION_TIME, ascending: true })
        .limit(PAGE)
        .offset(offset)
        .exeForMetadata();
      if (page.length === 0) break;
      scanned += page.length;
      offset += page.length;
      report();

      for (const batch of chunk(page, BATCH)) {
        const files: PickedFile[] = [];
        for (const meta of batch) {
          const name = meta.filename ?? `${meta.id.split('/').pop() ?? meta.id}.jpg`;
          if (existing.has(name)) {
            skipped++;
            continue;
          }
          const picked = await prepareFile(meta.id, name);
          if (!picked) {
            failed++;
            continue;
          }
          files.push({ ...picked, relDir: title });
          existing.set(name, picked.size);
        }
        const [ok, bad] = await uploadBatch(source.name, deviceDir, files, report);
        uploaded += ok;
        failed += bad;
        report();
      }
      if (page.length < PAGE) break;
    }
    return finishManual(failed > 0 && uploaded === 0 ? 'error' : 'done');
  } catch (e) {
    return finishManual('error', e instanceof Error ? e.message : String(e));
  }
}

/** 网盘侧的备份统计（直接数网盘目录里的实际文件，不依赖本地记录）。 */
export async function statBackupDir(): Promise<{ files: number; bytes: number }> {
  const prefs = getPrefs();
  if (!prefs.backupDeviceName) return { files: 0, bytes: 0 };
  try {
    const sources = await getSources();
    const source = sources.find((s) => !s.readOnly) ?? sources[0];
    if (!source) return { files: 0, bytes: 0 };
    const deviceDir = `${BACKUP_ROOT}/${prefs.backupDeviceName}`;
    let files = 0;
    let bytes = 0;
    const dirs = await getListing(source.name, `/${deviceDir}/`);
    for (const d of dirs.items) {
      if (!d.isDir) continue;
      try {
        const list = await getListing(source.name, `/${deviceDir}/${d.name}/`);
        for (const f of list.items) {
          if (!f.isDir && f.size > 0) {
            files++;
            bytes += f.size;
          }
        }
      } catch {
        // 目录列不出来就跳过。
      }
    }
    return { files, bytes };
  } catch {
    return { files: 0, bytes: 0 };
  }
}

/** 备份目录的展示路径（设置页/页面用）。 */
export function backupTargetLabel(): string {
  const name = getPrefs().backupDeviceName;
  return name ? `/${BACKUP_ROOT}/${name}/` : `/${BACKUP_ROOT}/`;
}

export { getBackupState };
