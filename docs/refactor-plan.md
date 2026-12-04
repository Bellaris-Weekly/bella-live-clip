# 代码精简与去重三批改造计划

2026-12-04 制定。本文是消除仓内“新旧机制并存、同构逻辑多处重抄、命令式与声明式半截混拼”的执行依据。

> **原则约定**：全部改动遵循“只对后续生效、不保留历史兼容与迁移垫片”原则。

---

## 0. 边界与不改动范围

1. **跨插件截图快捷键协议保持不动**：`src/ui/screenshot-shortcut.js` 中的 `localStorage` 与 `<html data-bella-screenshot-shortcut-v1>` 协同协议需与 `bella-gif-helper` 保持一致（见 `docs/screenshot-shortcut-protocol.md`），不破坏双插件防重复截图约定。
2. **线上远端黑名单数组格式保持不动**：`src/danmaku/blacklist.js` 保留对线上 `daily-danmaku/danmaku-blacklist.json` 纯 UID JSON 数组的解析。
3. **批次独立可验收**：每一批完成后都必须独立通过 `npm run format && npm run verify`（ESLint、Prettier、正式版与 Preview 双构建、版本校验与全量单元测试）。

---

## 第一批：修真 Bug + 砍死路径与历史兼容垫片

### 1.1 修复双轨实现已引发的线上缺陷

1. **消除 `export.js` 双层分片缓存与 `savingApi` 包装（修复网络指标 200% 虚高 Bug）**
   - 涉及文件：`src/media/export.js`、`src/media/recording-download.js`、`src/media/recording.js`
   - 改造内容：删除 `export.js` 内手写的 `cache`、`read(segment)` 与 `savingApi` 拦截器；由 `recording-download.js` 统一承担边界探测预读与顺序消费移交，确保全链路只在唯一入口安装 `measureMediaRequest` 与累加 `downloadedBytes`。

2. **合并 `recording.js` 重复的 60 行 MP4 写盘事务并收拢存储异常转换**
   - 涉及文件：`src/media/file-output.js`、`src/media/recording.js`、`src/media/temporary-media.js`、`src/app/export-actions.js`
   - 改造内容：为 `createMediaOutput` 增加可选参数 `fragmented = false` 与 `onWrite`，统一在内部调用 `mediaStorageError` 转换目标写盘错误；删除 `recording.js` 中逐字重抄的 `WritableStream` / `StreamTarget` / `finalize` / `cleanUp` 代码，以及 `export-actions.js` 外层 `.catch` 补丁。

3. **修复竖屏投稿缩略图拉伸、64 位 MP4 Box 偏移、全屏丢失外层控件与编辑器截图按钮被覆写问题**
   - 涉及文件：`src/media/submission-thumbnail.js`、`src/media/fragment-still.js`、`src/media/replay-clock.js`、`src/media/playback.js`、`src/media/submission-player.js`、`src/media/preview-player.js`、`src/app/application.js`、`src/ui/editor.jsx`、`src/ui/live-screenshot.js`
   - 改造内容：
     - 导出并复用 `replay-clock.js` 带 64 位 Box 头（`size === 1`）长度校验的 `boxes()` 生成器，删除 `fragment-still.js` 中硬编码 `+ 8` 的重复 `boxes()`；
     - 合并单帧解码缩略图绘制辅助函数并统一通过 `drawFitted` 输出 `160×90` 缩略图，修复投稿无雪碧图回退时竖屏画面被压扁的问题，删除 23 行碎文件 `submission-thumbnail.js`；
     - 抽离纯 `captureVideoPng` 函数，`editor.jsx` 的 `#previewScreenshot` 直接通过 Preact `onClick` 触发并用 `toast` 报错，移除 `application.js` 对宿主网页举报按钮劫持器 `createScreenshotControls` 的调用，保留统一的 `<Icon name="camera" />`；
     - 统一直播 `<video>` 与投稿 `<canvas>` 播放器的播放/拖拽控制接口，共用 `playback.js` 的选区终点停止器与 `#playerWrap` 全屏目标，修复投稿双击全屏丢失退出按钮与截图浮层的问题。

4. **补登静默丢失的监控指标、移除多余的成员头像请求、消除双重黑名单扫描**
   - 涉及文件：`src/shared/performance-log.js`、`src/media/export-metrics.js`、`src/services/schedule.js`、`src/danmaku/streaming-compositor.js`、`src/preview/marks-session.js`
   - 改造内容：
     - 在 `performance-log.js` 补齐并与采集端共享 `avatarFetch`、`avatarFailures`、`droppedSuperChats` 白名单；
     - 删除 `ScheduleService.avatar()` 与 `this.avatars` 缓存，日程参与者头像直接取 `src/domain/records.js` 中 `MEMBERS` 的 `member.face`；
     - 在 `streaming-compositor.js` 窗口入队处一次性执行可见弹幕过滤，消除 `supplyWindow` 与 `DanmakuLayout` 对同一批事件的二次黑名单扫描；
     - 移除 `marks-session.js` 中硬编码禁止绑定 `DEFAULT_SHORTCUT` 的冲突判断缺陷。

### 1.2 砍除生产死路径与全部历史兼容垫片

1. **删除旧版全量弹幕死管线**：删除 `src/danmaku/compositor.js` 的 `createDanmakuCompositor` 与 `src/danmaku/archive.js` 的 `loadComments`；将 `src/danmaku/emotes.js` 的 `loadEmotes` 收敛为直接接收缺失表情名集合与已加载目录的纯同步惰性资产工厂（移除非 `lazy` 分支、重复目录重试循环、空转 `mapConcurrent` 及 `missing.map(text => ({text}))` 伪对象包装）；同步迁移测试与基准脚本至流式读取接口。
2. **清理旧配置与旧数据兼容垫片**：
   - 删除 `src/app/application.js` 中 `danmaku.enabled` 旧布尔开关自动迁移代码；
   - 删除 `src/preview/templates.js` 中为早期格式剥前缀的 `sameLive` 函数及 `row.type_id ?? row.type` 旧字段兜底；
   - 删除 `src/preview/marks.js` 中永久保留无 `owner` 旧版记轴死数据的分支，不合法残留键直接清理；
   - 删除 `src/danmaku/blacklist.js` 中无引用的 `EMPTY_DANMAKU_BLACKLIST` 与 `include_defaults` 双键名兼容（注：`parquet.js` 中 `snapshotCoverage` 对未声明 `complete_through_ms` 快照读取行组最大 `t` 属于通用 Parquet 统计语义，予以保留）；
   - 清理 `src/services/diagnostics.js` 中旧式 `op:seq` 任务日志编号拼接与 `src/server/logs-page.js` 中“旧版记录，无任务编号”文案。

### 1.3 第一批验收标准

- 执行 `npm run format && npm run verify` 全部通过；
- `src/` 内不再残留零生产调用的 `createDanmakuCompositor` / `loadComments` 及上述历史兼容分支。

---

## 第二批：统一底层原语与跨模块重复管线

### 2.1 收拢媒体裁剪、选段导出编排与回放时钟缓存

1. **统一无损与精确裁剪引擎（移除 `mediabunny` `Conversion` 平行引擎）**
   - 涉及文件：`src/media/smart-trim.js`、`src/media/export.js`、`src/media/avc-packets.js`、`src/media/avc-parameter-sets.js`
   - 改造内容：在 `smart-trim.js` 提取共享的轨道封装会话与前后 IDR 关键帧查找函数（消除内部 3 处轨道组装复制与 2 处 IDR 循环复制），扩展 `trimCopyTracks` 覆盖直播无损裁剪；彻底删除 `export.js` 的 `convertInput` 及其死参数与 `Conversion` 依赖；合并 `avc-packets.js` 与 `avc-parameter-sets.js` 重复的 RBSP 反转义、`ue(v)` 哥伦布解码与字节比对。

2. **合并本地导出与创作台投稿导出的选段编排**
   - 涉及文件：`src/app/export-actions.js`、`src/preview/compose.js`、`src/app/application.js`、`src/ui/editor.jsx`、`src/server/logs-page.js`
   - 改造内容：抽离统一的录像选段导出执行函数，集中处理 `metrics`、`playlistLoad` 计时、按目标类型计算 `ensureTemporarySpace`、单实例注入 `blacklistCache`（移除恒为 `0` 的 `adjustment` 死参数）及出口单一 `limitProgress` 节流（移除内层重复的 `createProgressGate`）；共享导出模式常量与投稿按码率体积估算公式。

3. **统一 `RecordingPlan` 时钟探测缓存与 `recordingStreams` 0 时长分段处理**
   - 涉及文件：`src/media/recording-streams.js`、`src/media/recording-plan.js`、`src/media/replay-clock.js`、`src/media/replay-probe.js`、`src/danmaku/preview.js`、`src/preview/replay.js`、`src/media/playlist.js`、`src/media/thumbnails.js`
   - 改造内容：
     - 在 `recordingStreams` 中直接完成内部 `start_time === end_time` 分段的测量与无效空段剔除，删除跨 5 个文件传染的 `playlistTimed` 标记、`previous` 参数及下游全部 0 时长特判；
     - 将首分片媒体时钟探测与按分段 Promise 缓存统一收归 `RecordingPlan`，供弹幕预览、记轴与弹幕导出直接共享，删除 18 行碎文件 `replay-probe.js`、`preview/replay.js` 的 `createReplayClock`、`danmaku/preview.js` 的独立 `clockFor` 缓存，以及 `export.js` 内手抄的 14 行 MP4 探测代码；
     - 统一 `group` 时间偏移语义与“录制相对秒转所属分段”的查找函数。

### 2.2 统一网络传输、并发信号、LRU 缓存、URL 校验与东八区时间原语

1. **网络请求与 B 站接口解包合一**
   - 涉及文件：`src/services/bilibili.js`、`src/services/submission.js`、`src/services/submission-storyboard.js`、`src/services/diagnostics.js`、`src/preview/studio.js`、`src/preview/upload.js`、`src/preview/upload-route.js`、`src/main.js`
   - 改造内容：抽离唯一底层 `gmFetch` 原语（统一处理幂等结算、硬超时定时器、`AbortSignal` 监听与 `handle.abort()`），将 `bilibili.js`、`studio.js`、`upload.js`、`diagnostics.js` 四套手写状态机收敛为薄封装；删除 `upload-route.js` 外层 33 行多余 Promise 包装（改用 `AbortSignal.any`）；抽出共享 `parseBiliJson` 补齐视频接口缺失的 `error.code` 与 `annotate` 诊断信息；通过 `main.js` 统一注入请求能力与 `biliClip.*` 存储访问器。

2. **并发控制、可取消等待与 LRU 缓存合一**
   - 涉及文件：`src/shared/abortable-wait.js`、`src/shared/concurrent.js`、`src/shared/lru-cache.js`（新增）、`src/danmaku/preview-emotes.js`、`src/danmaku/avatars.js`、`src/danmaku/archive.js`、`src/services/shared-playlists.js`、`src/services/submission-storyboard.js`、`src/services/thumbnail-source.js`、`src/media/thumbnails.js`、`src/services/retry-request.js`
   - 改造内容：在 `src/shared/` 统一提供 `sleep(ms, signal)`（合并 `waitForRetry` 与 `upload.js:delay`）、`raceAbort(promise, signal)`（替换各处手写 `Promise.race` 并修复 `thumbnails.js` 首帧前取消永久挂起隐患）、`createLimiter(concurrency)`（动态信号量，消除 `preview-emotes.js` 静态三车道队头阻塞）与 `createLruCache`（收编各模块重复手写的 `Map` `delete + set` 与条数/字节双预算淘汰循环）。

3. **CDN URL 安全校验、东八区时间工具、日程去重与日志脱敏合一**
   - 涉及文件：`src/shared/url.js`（新增）、`src/shared/format.js`、`src/shared/log-redaction.js`、`src/services/media-request.js`、`src/domain/submission.js`、`src/domain/records.js`、`src/preview/templates.js`、`src/preview/schedule.js`、`src/preview/compose.js`、`src/preview/marks.js`、`src/ui/timeline.js`、`src/ui/page-progress.js`、`src/server/logs-worker.js`、`src/server/logs-query.js`
   - 改造内容：收敛 6 处不一致的 `bilivideo` / `hdslb` URL 归一化规则；在 `format.js` 统一提供东八区时间格式化原语，清理 8 处 `+ 8 * 3600` 手算及局部重复的时间格式化/解析函数；为 `ScheduleService.calendar()` 增加 in-flight Promise 去重并收编 `submissionSchedule`；为 `redactText` 增加单次 URL 去查询串选项，消除 `diagnostics.js` 二次 `new URL` 解析，并统一日志服务端错误类型与终态常量。

### 2.3 第二批验收标准

- 执行 `npm run format && npm run verify` 全部通过；
- 新增共享原语均有单测覆盖边界（取消、超时、预算淘汰、并发限流、URL 边界）。

---

## 第三批：UI 架构去混血化

### 3.1 将投稿命令式 `innerHTML` 表单体系全面迁入 Preact + Signals

- 涉及文件：`src/ui/compose.jsx`、`src/preview/template-form.js`、`src/preview/schedule-picker.js`、`src/preview/tag-input.js`、`src/preview/template-text.js`、`src/ui/icon.jsx`、`src/preview/compose.js`、`src/app/application.js`
- 改造内容：
  1. 将投稿表单状态抽为基于 `@preact/signals` 的纯状态模型，把 `template-form`、`schedule-picker`（直接使用现代浏览器原生 `popover` API，彻底移除 `hasPopover` 双轨 DOM 搬运逻辑）、`tag-input` 以及 `bindTemplateField` 改写为标准声明式 Preact 组件（共用 `templates.js` 的 `PLACEHOLDER` 正则与 `shared/math.js` 的 `clamp`）；
  2. 删除 `compose.jsx` 中阻止协调的 `<Host shouldComponentUpdate={() => false}>` 冻结壳、删除 `schedule-picker` 隐藏 `<input>` 假冒泡通信、删除 `application.js` 中为等空壳渲染而分两次赋值 `store.extras.value` 的脆弱挂载胶水，并删除 `icon.jsx` 中专为 `innerHTML` 维护的 `iconMarkup()`。

### 3.2 收敛 `application.js` 双写状态、恢复异步批处理与统一浮窗管理

- 涉及文件：`src/app/application.js`、`src/app/store.js`、`src/ui/app.jsx`、`src/ui/editor.jsx`、`src/app/editor-input.js`、`src/ui/timeline.js`、`src/ui/settings.jsx`、`src/app/shortcut-field.js`、`src/app/panel-window.js`、`src/app/floating-window.js`、`src/ui/panel-geometry.js`
- 改造内容：
  1. 以 `store` Signals + `computed` 作为唯一状态源，删除 `application.js` 内平行维护的镜像 `let` 变量及 `controls()` / `showRecord()` / `renderSegments()` 手工搬运函数；
  2. 消除 `#selectionStart` / `#selectionEnd` 借道 `.split(' — ')` 和缩放倍率借道 `dataset.zoom` 的 DOM 属性中转；将焦点切换与滚动位置恢复放入组件 `useEffect`，移除 `app.jsx` 对全局 `options.debounceRendering` 的同步强制覆写；
  3. 将面板与记轴快捷键输入框收敛为 `settings.jsx` 内的声明式组件（移除 `shortcut-field.js` 的 DOM 反查）；
  4. 扩展 `createFloatingWindow` 支持固定尺寸与点击/拖拽阈值判定，将启动球 `#launcher` 并入统一浮窗定位、视口夹紧与销毁清理流程。

### 3.3 第三批验收标准

- 执行 `npm run format && npm run verify`，确认代码规范、正式版与 Preview 双版本构建、版本检查及全量单元测试全部通过（如在具备 Chromium 的环境下同步验证 `npm run test:e2e`）。

