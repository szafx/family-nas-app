# 相册自动备份（云空间）方案 — v1.10.0

> 目标：手机相册自动备份到家中的家庭网盘，接近厂商"云空间"的无感体验。
> 调研日期 2026-12-08，基于 Expo SDK 57（expo-media-library 57.0.6 新 API、expo-background-task 57.0.24）。

## 一、能力边界（先说清楚"无感"的极限）

| 平台    | 后台能力                                                                   | 实际体验                                                                                            |
| ------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Android | WorkManager（expo-background-task，最小间隔 15 分钟），可加 Wi-Fi/充电约束 | 接近无感：后台定期同步，新照片一般几分钟到几小时进网盘                                              |
| iOS     | BGTaskScheduler（系统调度，常在夜间/充电时跑；单次任务可跑几分钟）         | **做不到完全无感**（群晖 Photos、Google 相册也一样）：打开 App 秒同步 + 系统偶尔后台补跑。UI 需注明 |

## 二、总体设计

```
设置页 →「相册备份」
├── 总开关（启用自动备份）
├── 备份位置：默认 /照片备份/<设备名>/（按 YYYY/MM 分目录）
├── 包含视频（默认关；视频体积大）
├── 仅 Wi-Fi 上传（默认开）
├── 状态：上次备份时间 / 待备份 N 项 / 立即备份按钮
└── 同步日志（最近一次结果，失败原因）

src/backup/
├── photo-sync.ts   核心：分页取相册 → 与网盘目录比对 → 队列上传 → 记录进度
├── store.ts        运行状态（复用 transfers 的模式，外部 useSyncExternalStore）
└── background.ts   任务注册（TaskManager.defineTask + BackgroundTask.registerTaskAsync）
```

## 三、核心流程（增量同步）

1. **取相册资产**（expo-media-library 新 API）：
   - `requestPermissionsAsync()`（iOS 需"完全访问"；受限访问也能跑，只拿到授权的那部分）
   - `new Query().gte('creationTime', 水位线).sortBy('creationTime')` 分页拉取，
     `mediaType` 按设置含 ['photo'] 或 ['photo','video']
2. **与网盘对比去重**：
   - 列出备份目录（按月目录）已有文件名集合，缓存内存
   - 比对「文件名 + 大小」（文件名来自 `asset.getFilename()`，大小用 `asset.getInfo()` 的 fileSize）
   - 同名同大小 → 跳过（已备份）；同名不同大小 → 加后缀重传
3. **上传**：复用现有 `uploadFiles()`（分块上传 + 断点语义），串行 2 并发；
   目录不存在先 `createFolder()`（YYYY/MM 按月）
4. **水位线**：上传成功后更新 prefs 里的 `photoBackupWatermark = max(creationTime)`；
   已上传文件名集合持久化（防重装后重复比对全库？不需要——目录比对已足够）
5. **iCloud 照片**（iOS）：`asset.getIsInCloud()` 为 true 的先跳过（避免批量触发 iCloud 下载），
   设「包含 iCloud 照片」开关；开启时 getUri 前先 `asset.getInfo()` 触发下载（会等待）
6. **触发点**：
   - App 启动 / 回前台：节流 15 分钟自动跑一轮
   - 后台任务 `photo-backup`：minimumInterval=15（Android）/ 系统决定（iOS），
     每次限额（如最多 50 个文件或 5 分钟），跑不完下次继续
   - 手动「立即备份」：不限量，显示进度

## 四、平台细节

### iOS

- 权限：Info.plist `NSPhotoLibraryUsageDescription`（config plugin 自动加）；
  用户在设置里只能给"受限访问"时，`presentPermissionsPicker()` 提供补授权入口
- HEIC/Live Photo：`getUri()` 拿原图（HEIC 原样上传）；Live Photo 的视频轨
  `getLivePhotoVideoUri()`（可选，v1.10 先不做）
- 文件名冲突：iPhone 的 IMG_0001.HEIC 在多设备会重名 → 备份目录按设备名分（设备名用
  `expo-device` 的 deviceName 或用户自定义，存 prefs）
- 后台任务需要 app.json 的 `UIBackgroundModes` → expo-background-task 的 config plugin 已处理

### Android

- 权限：Android 13+ `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO`（config plugin 自动加）
- MediaStore 文件名稳定；`getUri()` 得到 file:// 路径直接读
- WorkManager 约束：仅 Wi-Fi（ConnectivityManager）、充电可选

## 五、网盘服务端配合

- 无需改动服务端：备份只是普通上传到 /照片备份/<设备>/YYYY/MM/
- 建议在网盘根建「照片备份」目录并用 FileBrowser 的只读/隐藏策略隔离（可选）
- HEIC 在网页端预览支持有限 → 后续可加"备份时同时存 JPEG 缩略图"（v1.11）

## 六、实现清单（v1.10.0）

1. 依赖：expo-media-library、expo-background-task、expo-task-manager（已装）、expo-network（查 Wi-Fi 状态）✔ 前两个已装
2. 权限与设置项（prefs：backupEnabled/backupDir/includeVideos/wifiOnly/includeICloud）
3. photo-sync 引擎 + 状态 store
4. 设置页「相册备份」子页面（开关、状态、立即备份）
5. 后台任务注册（app 启动时）+ 前台触发挂 AppState
6. iOS/Android 双端真机验证（Android 本机可装 APK；iOS 走 CI + TrollStore）

## 七、已验证的 API 事实（本机 node_modules 源码）

- `expo-background-task`：`registerTaskAsync(name, { minimumInterval })`（分钟，最小 15，默认 12h），
  `TaskManager.defineTask` 定义任务，iOS 任务可跑"几分钟"，有 `addExpirationListener`
- `expo-media-library` 新 API：`Asset` 实例方法 `getFilename()/getCreationTime()/getUri()/
getIsInCloud()/getInfo()/getWidth()/getHeight()`；`Query` 支持 `gte('creationTime', ts)` + SortDescriptor 分页
