import { File } from 'expo-file-system';
import {
  Asset,
  AssetField,
  MediaType,
  type AssetMetadata,
  Query,
  requestPermissionsAsync,
} from 'expo-media-library';
import * as Network from 'expo-network';

import { createFolder, getListing } from '@/api/resources';
import { getSources } from '@/api/users';
import { getUploadPass } from '@/lib/upload-auth';
import { getPrefs, setPrefs } from '@/session/prefs';
import { uploadFiles, type PickedFile } from '@/transfers/upload';

import { getBackupState, setBackupState, type SyncOutcome } from './store';

/** 网盘里的备份根目录：/照片备份/<设备名>/<年>/<月>/ */
export const BACKUP_ROOT = '照片备份';
/** 每次向相册查询的页大小。 */
const PAGE = 200;
/** 每批同时交给上传队列的文件数。 */
const BATCH = 8;
/** 后台任务单轮最多处理（扫描+上传）的资产数，跑不完下一轮继续。 */
const BACKGROUND_LIMIT = 40;
/** 水位线回退窗口：兜住从其他设备迟到的旧照片。 */
const WATERMARK_OVERLAP = 7 * 24 * 3600 * 1000;

let running = false;

export function isBackupRunning() {
  return running;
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

function monthOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}`;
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

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * 同步一轮相册到网盘。`background` 为 true 时按后台限额处理，且绝不请求交互
 * （缺上传密码直接放弃本轮，等前台补）。
 */
export async function syncPhotos(opts: { background?: boolean } = {}): Promise<SyncOutcome> {
  const background = opts.background === true;
  const prefs = getPrefs();
  if (!prefs.backupEnabled || !prefs.backupDeviceName) return 'disabled';
  if (running) return 'busy';
  running = true;
  setBackupState({ running: true, total: 0, uploaded: 0, skipped: 0, failed: 0, lastError: null });

  const finish = (outcome: SyncOutcome, error?: string): SyncOutcome => {
    running = false;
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

    // 每个月目录只列一次，缓存已备份文件名。
    const monthNames = new Map<string, Set<string>>();
    const namesOf = async (month: string): Promise<Set<string>> => {
      let names = monthNames.get(month);
      if (!names) {
        names = new Set();
        try {
          const listing = await getListing(source.name, `/${deviceDir}/${month}/`);
          for (const item of listing.items) names.add(item.name);
        } catch {
          // 目录还不存在。
        }
        monthNames.set(month, names);
      }
      return names;
    };

    let uploaded = 0;
    let skipped = 0;
    let failed = 0;
    let watermark = prefs.backupWatermark;

    for (const batch of chunk(assets, BATCH)) {
      const files: PickedFile[] = [];
      for (const meta of batch) {
        const ts = meta.creationTime ?? Date.now();
        const month = monthOf(ts);
        const name = meta.filename ?? `${meta.id.split('/').pop() ?? meta.id}.jpg`;
        const names = await namesOf(month);
        if (names.has(name)) {
          skipped++;
          continue;
        }
        let uri: string;
        try {
          const asset = new Asset(meta.id);
          // iCloud-only 的照片默认跳过（本地无文件，取 URI 会触发下载）。
          // getIsInCloud 仅 iOS 有实现，Android 抛异常按"本地"处理。
          let inCloud = false;
          try {
            inCloud = await asset.getIsInCloud();
          } catch {
            inCloud = false;
          }
          if (!prefs.backupIncludeICloud && inCloud) {
            skipped++;
            continue;
          }
          uri = await asset.getUri();
        } catch {
          failed++;
          continue;
        }
        await ensureDir(source.name, `${deviceDir}/${month}`);
        files.push({
          uri,
          name,
          size: new File(uri).size ?? 0,
          mimeType: null,
          relDir: month,
        });
        names.add(name);
      }

      if (files.length > 0) {
        await new Promise<void>((resolve) => {
          let pending = files.length;
          uploadFiles(
            files,
            { source: source.name, dir: `/${deviceDir}/`, overwrite: false, chunkSizeMb: 10 },
            (ok) => {
              if (ok) uploaded++;
              else failed++;
              setBackupState({ uploaded, skipped, failed });
              if (--pending === 0) resolve();
            },
          );
        });
      }

      const maxTs = Math.max(...batch.map((m) => m.creationTime ?? 0));
      if (maxTs > watermark) {
        watermark = maxTs;
        setPrefs({ backupWatermark: watermark });
      }
      setBackupState({ uploaded, skipped, failed });
      if (background && uploaded + failed >= BACKGROUND_LIMIT) break;
    }

    return finish(failed > 0 && uploaded === 0 ? 'error' : 'done');
  } catch (e) {
    return finish('error', e instanceof Error ? e.message : String(e));
  }
}

/** 备份目录的展示路径（设置页/页面用）。 */
export function backupTargetLabel(): string {
  const name = getPrefs().backupDeviceName;
  return name ? `/${BACKUP_ROOT}/${name}/` : `/${BACKUP_ROOT}/`;
}

export { getBackupState };
