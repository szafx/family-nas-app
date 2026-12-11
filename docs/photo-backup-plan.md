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
- **Album API（v1.11 相簿功能的基础，已确认存在）**：
  - 读：`Album.getAll()` 全部相簿、`album.getTitle()` 名字、`album.getAssets()` 内含资产
  - 写：`Asset.create(filePath, album?)` 把照片写入系统相册（还原用）、`Album.create(name, assets, moveAssets?)`
    新建相簿、`album.add(assets)` 追加
  - 已知限制：iOS 智能相簿（最近项目/收藏/截图）不参与备份；iOS 一图可属多相簿，
    Android 一图仅属一相簿（MediaStore 约束）

## 八、v1.11.0 设计定稿：相簿备份与还原 + 手动选择备份（2026-12-09 与用户确认）

### 备份布局改为「一个相簿 = 一个文件夹」

```
/照片备份/<设备名>/
├── 相机胶卷/YYYY/MM/…      ← 不属于任何用户相簿的照片（iOS 大部分照片在这）
├── <相簿名>/…              ← 每个用户相簿一个文件夹（名字非法字符清洗，重名加 (2)）
└── .albums.json            ← 还原权威清单：相簿 → 文件名列表（含 iOS 多重归属）
```

- Android 的 MediaStore 本来就把照片按 bucket（DCIM/Camera、Pictures/微信…）归类，
  "相簿=文件夹"与系统模型天然一致；iOS 用户相簿是虚拟集合，按文件夹导出只是便于人类浏览。
- **iOS 多重归属**：同一张图属于多个相簿时，在各相簿文件夹各存一份（网盘空间换直观，
  家里 500GB 空闲可承受）；`.albums.json` 仍记录完整归属，还原以清单为准。
- v1.10.0 的年月目录布局作废（尚未有真实数据积累）：升级到 v1.11 时若检测到旧布局，
  自动把旧文件归入「相机胶卷/YYYY/MM/」下（服务端 move API），避免重复上传。

### 还原（手机重置/换机后）

1. 选设备备份 → 读 `.albums.json`（缺失时退化为按文件夹结构推断）
2. 下载照片到本地缓存 → `Asset.create(filePath)` 写入系统相册
3. 按清单 `Album.create(名字, 照片)` 自动新建相簿并归类（同名相簿已存在则追加）
4. 相册里没有的相簿 → 空相簿也按清单建出来（相簿名本身也是用户数据）
5. 可选按相簿/整机还原；还原前显示将导入 N 张、M 个相簿，提示去重（按文件名跳过已存在）

### 手动选择备份

- 备份页新增「选择备份」：列出相簿（名称+照片数+大小）→ 勾选整个相簿，
  或进入相簿网格多选单张照片 → 立即上传到对应相簿文件夹/年月子目录
- 与自动备份共用同一套去重（文件名比对）和上传队列；不会重复上传
- 用于：只备份重要相簿（如"家人"）、排除隐私相簿（自动备份开关之外的选择性备份）

### 实施顺序

v1.10.0 在 iPhone 实测通过后开工；先改布局+清单，再做还原页，最后做选择备份页。

### 进度与通知（2026-12-09 用户需求，已确认现状）

- **应用内进度条**：已有——传输列表每文件进度条（百分比/速度/剩余时间）+ 批量总进度；
  v1.11 把备份页进度从"按张数"升级为"按字节百分比+速度"（接 batchProgress）。
- **Android 后台通知进度**：已有——`src/transfers/background.ts` 订阅传输队列驱动
  `modules/transfer-service` 前台服务（常驻通知带 progress，秒级刷新，后台保活上传）。
  备份/手动备份走同一 uploadFiles 队列，自动生效，无需新开发。
- **iOS 通知**：无法实时进度（系统挂起 JS，无前台服务/通知扩展），能做到：
  后台任务结束发一条结果通知（"备份完成 X 张，失败 Y 张"）；前台进度条正常，
  切后台暂停、回前台断点续传。
- v1.11 可优化：通知标题区分备份语境（"正在备份照片"）——可选。

## 九、v1.10.0 遗留

- iPhone 午夜离线，v1.10.0（code 20）尚未真机验证：备份页 UI、权限、首轮上传、
  进度显示、回前台自动同步。手机上线后 trollstorehelper 安装 Gitee IPA 验证。
