# HTTP 接口简表

> 本文是 [CONTRACT.md](../CONTRACT.md) §7 的**精简速查版**，供二次开发、联调和排错使用。项目简介、快速开始与部署文档见 [README.md](../README.md)。
> 接口、字段与行为**以 `CONTRACT.md` 为准**；若两者不一致，以契约为准并反馈维护者。
>
> 基地址：`http://<服务器IP>:8787`（本机 `http://127.0.0.1:8787`）。全部为 JSON、UTF-8。

---

## 一、鉴权

| 情况 | 规则 |
| --- | --- |
| **未设置 PIN** | 所有接口开放，不需要任何请求头 |
| **已设置 PIN** | 除 `GET /api/health`、`GET /api/auth`、`POST /api/login` 和静态文件外，所有 `/api/*` 需要鉴权 |
| 普通请求 | 请求头 `X-Token: <token>`；GET 请求也可用查询参数 `?token=<token>` |
| SSE | 必须用查询参数：`GET /api/events?token=<token>&clientId=<id>` |
| 登录 | `POST /api/login` 请求体 `{ "pin": "1234" }`，成功返回 `{ token, pinEnabled: true }` |
| 错误 PIN | `401 { "error": { "code": "BAD_PIN", "message": "PIN 错误" } }`；失败按 **IP 限速**：60 秒内最多 5 次失败，连续失败 10 次封禁该 IP 10 分钟（保留全局限速） |

- Token 由服务端用 `data/secret.txt` 中的随机密钥 + PIN 哈希派生，**不是明文 PIN**，可放在 `localStorage`。
- 客户端拿到的状态里**没有** `settings.pinHash`，只有 `settings.pinEnabled: boolean`。

---

## 二、通用约定

**成功响应**：

- 读接口：`{ "state": {...}, "runtime": {...} }`（`runtime` 是服务端实时计算，不落盘）。
- `runtime.server` 字段：`version / node / platform / port / lanIp / lanIps / extraPorts / mdnsHost / startedAt / uptimeMs`。其中 `extraPorts` 是实际监听成功的额外端口（默认 `[80]`），`mdnsHost` 是本地域名（如 `"timemane.local"`，mDNS 未启用时为空串）。
- 写接口：返回**最新快照** `{ "state": {...}, "runtime": {...} }`（创建类可能为 `201`，并附带 `bell`/`created`/`affected` 等字段）。
- 登录：`{ "token", "pinEnabled" }`。
- 健康检查：`{ ok, name, version, uptimeMs, time, httpsReady, httpsPort }`；`httpsReady/httpsPort` 供手机摄像头直播页（`/camera.html`）拼接 HTTPS 地址。

**失败响应**：HTTP 4xx/5xx + 统一格式：

```json
{ "error": { "code": "SNAKE_CASE", "message": "中文说明" } }
```

**错误码**统一为 `SNAKE_CASE`，契约明确的有：`BAD_PIN`（PIN 错误，401）、`BELL_IN_USE`（铃声被日程引用，409）；其余如 `UNAUTHORIZED`、`NOT_FOUND`、`BAD_REQUEST` 等按实际返回为准，`message` 为中文说明。

---

## 三、接口清单

> 「鉴权」列：**免** = 始终开放；**需** = 设置了 PIN 后需要 `X-Token` 或 `?token=`（未设 PIN 时同样开放）。
> 带 `:id` 的为路径参数。

### 健康与登录

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/health` | 健康检查，返回版本/运行时长/服务器时间/HTTPS 状态 | 免 |
| GET | `/api/auth` | 查询是否启用 PIN | 免 |
| POST | `/api/login` | `{ pin }` → `{ token, pinEnabled }` | 免 |

### 状态与实时

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/state` | 全量快照 `{ state, runtime }` | 需 |
| GET | `/api/events?token=&clientId=` | SSE 实时推送（见第五节） | 需（必须 `?token=`） |
| POST | `/api/presence` | 在线设备心跳：`{ clientId, platform, name? }`，前端每 15 秒一次 | 需 |
| POST | `/api/presence/leave` | 设备离线：`{ clientId }` | 需 |

### 设置与 PIN

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| PATCH | `/api/settings` | 部分更新 `settings`（不允许写 `pinHash`；含可选的 `xiaomiTts`、`formalBell`、`ai` 对象） | 需 |
| POST | `/api/settings/pin` | `{ pin, currentPin? }`；`pin: ""` 表示取消 PIN；设置时须 4–8 位数字 | 需 |

### 小爱云端语音播报（可选）

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/xiaomi/status` | 配置状态与音箱列表：`{ configured, attached, devices:[{did,name,model,online}], importedAt, lastAt, lastError, settings }` | 需 |
| POST | `/api/xiaomi/test` | 发送一次测试播报：`{ text?, dids? }`（`dids` 可只发指定音箱，用于逐台排查）；需先运行 `node tools/xiaomi-auth.js` 生成 `data/xiaomi-tts.json` | 需 |

### 实时喊话与摄像头直播

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/talk/status` | 喊话 / 摄像头直播状态与统计，字段见下方；前端每 3 秒轮询 | 需 |
| WS | `/ws/talk?role=talk\|play\|camera\|view&name=&clientId=&token=` | 实时喊话与摄像头直播通道（JSON 控制消息 + 二进制帧），协议见下方 | 需（本机回环 `play`/`view` 免 token） |

`GET /api/talk/status` 响应字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `talker` | object / null | 正在占用的手机麦克风：`{ name, clientId, speaking, since }`；没人连接时为 `null` |
| `live` | object / null | 正在进行的摄像头直播：`{ name, clientId, since, mime }`（`mime` 如 `video/webm;codecs=vp8,opus`）；未开播为 `null` |
| `cameraOnline` | boolean | 是否有手机摄像头已连接（连上但未开播也为 `true`） |
| `listeners` | number | 已连接的电脑接收端音频端数量（`role=play`） |
| `listenersReady` | number | 其中已自动开启声音（上报 `audio-state.ready=true`）的数量 |
| `viewers` | number | 已连接的电脑接收端画面端数量（`role=view`） |
| `stats.framesIn` / `stats.bytesIn` | number | 累加的喊话音频帧数 / 字节数（30ms PCM） |
| `stats.framesOut` | number | 服务端转发出的二进制帧数（音频 + 视频） |
| `stats.talkTotalMs` | number | 累计说话时长（毫秒，含当前进行中的一段） |
| `stats.liveFramesIn` / `stats.liveBytesIn` | number | 摄像头 WebM 分片数 / 字节数 |
| `stats.liveTotalMs` | number | 累计直播时长（毫秒，含当前进行中的一段） |
| `httpsPort` / `httpsReady` | number / boolean | 手机麦克风、摄像头所需的 HTTPS 端口（默认 8443）与是否已就绪 |
| `lanIp` / `mdnsHost` | string | 手机访问用的局域网 IP / 好记域名（用于拼 `https://<IP>:8443/...` 地址） |
| `updatedAt` | string | 状态生成时间（ISO 8601） |

> 旧字段 `talker`、`listeners`、`stats.framesIn/bytesIn/framesOut/talkTotalMs` 均保留；`/api/talk/status` 与 WebSocket 的 `presence` 消息里的 `status` 结构相同。

### 实时喊话 / 摄像头直播 WebSocket（`/ws/talk`）

| 项 | 说明 |
| --- | --- |
| 地址 | `ws://<ip>:8787/ws/talk` 或 `wss://<ip>:8443/ws/talk`；参数 `role=talk\|play\|camera\|view&name=&clientId=&token=` |
| 鉴权 | 启用 PIN 后必须带 `token`（query 或 `X-Token`），否则握手返回 401；**例外**：本机 `127.0.0.1`/`::1` 连 `role=play` 或 `role=view` 免 token（开机自启的接收端浏览器没有登录态） |
| 角色 | `talk` 手机麦克风（同一时间 1 台）、`play` 电脑接收端音频（可多台）、`camera` 手机摄像头（同一时间 1 台）、`view` 电脑接收端画面（可多台） |
| 音频 | 单声道 16kHz / Int16 小端、30ms（960 字节）一帧，二进制帧；`talk` 的二进制**只转发给 `play`**，服务端只转发、不落盘 |
| 视频 | 手机 `MediaRecorder` 录制的 WebM（VP8 + Opus，300ms 一片），二进制帧；`camera` 的二进制**只转发给 `view`**；服务端缓存第一片（WebM 初始化段） |
| 客户端 → 服务端 | `{type:"start"}` / `{type:"stop"}`（talk 开始/结束说话、camera 开始/结束直播）；`{type:"audio-state", ready:true\|false}`（play 上报声音是否已开启）；`{type:"name", name}`；`{type:"ping"}` |
| 服务端 → 客户端 | `{type:"welcome", role, clientId, name, status}`（连接建立）；`{type:"presence", status}`（状态变化，`status` 同 `/api/talk/status`）；`{type:"error", code, message}`（如 `TALKER_BUSY` / `LIVE_BUSY`）；`{type:"live-init", mime, data}`（直播中途才连上的 `view` 补发 WebM 初始化段，base64）；`{type:"pong", at}` |
| 规则 | 同一时间仅一个 `talk`、一个 `camera`，其余设备会被 `error` + 关闭；同 `clientId` 重连会替换旧连接；`play` / `view` 可多个 |
| 心跳 | 服务端每 25s 发 ping，60s 无响应断开；发送缓冲超过 2MB 时丢弃音视频帧、保留控制消息；客户端也可发 `{type:"ping"}` 得 `pong` |
| HTTPS | 证书放 `data/certs/server.pfx`（或 `server.key`+`server.crt`），端口 `HTTPS_PORT` 默认 8443；由 `tools/make-cert.ps1` 生成；无证书时 `httpsReady=false`，手机页面会提示改用 HTTPS |

### 作息表

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| POST | `/api/schedules` | 新增：`{ name, time, days, bellId, type?, enabled?, targets?, volume?, remark? }` | 需 |
| PATCH | `/api/schedules/:id` | 部分更新（同上字段） | 需 |
| DELETE | `/api/schedules/:id` | 删除 | 需 |
| POST | `/api/schedules/bulk` | 批量：`{ action: "enable"\|"disable"\|"delete"\|"shift"\|"bell"\|"volume", ids?, minutes?, bellId?, volume? }`；`shift` 平移时间（可为负）；`bell` 统一换铃声；`volume` 统一音量（0–100，`null` = 跟随全局） | 需 |
| POST | `/api/schedules/template` | 从内置模板生成：`{ template: "primary"\|"middle"\|"high", replace? }` | 需 |
| POST | `/api/timetable/preview` | 按节次计算整份作息（不落库）：`{ config }`；字段见 `src/core/timetable.js` 的 `TIMETABLE_DEFAULTS` | 需 |
| POST | `/api/timetable/apply` | 生成并写入：`{ config, mode: "replace"\|"append" }`；同时记录 `settings.timetable` | 需 |
| GET | `/api/audit` | 作息表体检：重复时间 / 铃声缺失 / 正式铃冲突 / 越界等 | 需 |

> 说明：
> - `/api/timetable/preview` 返回 `{ config, rows, warnings, summary:{periods,firstTime,lastTime}, existing, lastAppliedAt }`；`mode:"replace"` 会清空全部日程，`append` 保留现有日程。
> - `/api/audit` 返回 `{ ok, level:"ok"\|"warn"\|"error", counts:{error,warn,info}, issues:[{level,code,message,scheduleId?,time?}] }`，检查项包括 `duplicate-time`、`missing-bell`、`disabled-summary`、`formal-duplicate`、`formal-collision`、`formal-overflow`、`formal-summary`。
> - 正式铃由调度器派生，不是独立日程：`settings.formalBell = { enabled, offsetMinutes:1–15, bellId, volume:null\|0–100 }`；`runtime.today.formal = { enabled, offsetMinutes, bellId, count, skipped:[{scheduleId,name,time?,reason}] }`。

### AI 调整课表（可选）

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/ai/status` | AI 状态：`{ enabled, configured, hasKey, baseUrl, model, filePath }`（永远不返回 Key） | 需 |
| PATCH | `/api/ai/settings` | `{ enabled?, baseUrl?, model?, apiKey? }`；`apiKey: ""` 清除；Key 存 `data/ai.json` | 需 |
| POST | `/api/ai/test` | 测试大模型连通性；可选 body `{ baseUrl?, model?, apiKey? }` 覆盖本次测试值（**不落盘**，方便未保存先试） | 需 |
| POST | `/api/ai/parse` | `{ instruction }`（≤500 字）→ `{ source: "llm"\|"local", ok, summary, operations, warnings }` | 需 |
| POST | `/api/ai/apply` | `{ operations }` 应用变更（先预览再应用，可撤销） | 需 |
| POST | `/api/ai/undo` | 撤销最近一次 AI 变更 | 需 |

> 说明：`settings.ai.enabled / baseUrl / model` 存在状态里（会进入备份），**API Key 只存 `data/ai.json`**（不进入状态与导出的备份）；未启用、无 Key 或大模型调用失败时，`/api/ai/parse` 自动回退本地规则并返回 `source:"local"`（模型输出未通过校验时会把错误回灌重试一次，仍失败才回退）；`/api/ai/apply` 为整体校验，任一操作非法则整体不应用（返回 `errors`）；`/api/ai/undo` 只保留最近一次快照，服务重启后失效。
>
> 操作 schema 以 `src/ai/operations.js` 的 `OPERATIONS_DOC` 为准：`shift` / `setTime` / `setBell` / `setVolume` / `enable` / `disable` / `delete` / `addSchedule`（`days` 省略默认每天）/ `setDays`（改执行星期，`[]` 或 `[1..7]` = 每天）/ `muteDay`（停铃日）/ `unmuteDay`（取消停铃）/ `formalBell` / `regenerateTimetable`（生成日程默认每天）。旧操作 `calendar`（`kind=holiday` 等同 `muteDay`、`kind=workday` 等同取消停铃）与 `calendarRemove`（等同 `unmuteDay`）保留兼容，旧 `kind=custom` 不再支持。

### 远程访问（Cloudflare Tunnel，可选）

内置 cloudflared 管理，把本机中控台映射为 HTTPS 地址；**必须先启用 PIN**，默认关闭、手动启动、不随服务器自动开启。配置存 `data/tunnel.json`（0600，含 token，不进入 state / 导出备份；接口只返回 `hasToken`）。

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| GET | `/api/tunnel` | 远程访问状态：`{ supported, binaryInstalled, binaryPath, pinRequired, state, running, mode, url, startedAt, lastError, logTail, config:{mode,hostname,hasToken,autoStart} }`；`state` 为 `idle\|starting\|running\|stopping\|error`；`logTail` 中 token 已打码为 `***` | 需 |
| PATCH | `/api/tunnel/settings` | `{ mode?, hostname?, token?, autoStart? }`：`mode` 为 `"named"\|"quick"`；`hostname` 仅字母数字点横线（如 `bell.example.com`）；`token` 空字符串=不修改，长度 ≤512；`autoStart` 为布尔值（服务器重启后自动拉起隧道，仍需已启用 PIN）；返回 `{ ok:true, ...状态字段 }` | 需 |
| POST | `/api/tunnel/start` | 启动隧道（固定域名需已保存 hostname+token）；返回状态结构；未启用 PIN → `409 PIN_REQUIRED`；未安装 cloudflared → `409 CLOUDFLARED_MISSING`；缺 token/hostname → `400`；30 秒未就绪 → `504 TUNNEL_START_TIMEOUT` | 需 |
| POST | `/api/tunnel/stop` | 停止隧道，返回状态结构 | 需 |
| POST | `/api/tunnel/install` | 下载 cloudflared 到 `data/bin/`，返回 `{ ok, path, bytes }`；平台不支持 → `409 TUNNEL_UNSUPPORTED`；下载失败 → `502 TUNNEL_DOWNLOAD_FAILED` | 需 |

> 说明：cloudflared 优先使用 `data/bin/cloudflared.exe`，其次 `tools/bin/cloudflared.exe`，再其次系统 PATH；回源地址固定为 `http://127.0.0.1:<服务器端口>`（默认 8787）。未启用 PIN 时 start 一律拒绝，且隧道不会随服务器自动启动。用户文档见 [remote-access.md](remote-access.md)。

### 铃声

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| POST | `/api/bells/upload?name=xxx.mp3` | 上传铃声（原始二进制 body，`Content-Type: audio/mpeg` 等；≤ 20 MB；支持 mp3/wav/m4a/ogg/flac） | 需 |
| PATCH | `/api/bells/:id` | 重命名 `{ name }`（内置铃声只能改名） | 需 |
| DELETE | `/api/bells/:id` | 删除自定义铃声；内置不可删；被日程引用时 `409 BELL_IN_USE` | 需 |

### 音箱

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| POST | `/api/speakers/discover` | SSDP 扫描 `{ timeoutMs?: 2000 }`，**只返回不保存** | 需 |
| POST | `/api/speakers/probe` | 手工探测 `{ host, port? }` 是否为 DLNA 渲染器 | 需 |
| POST | `/api/speakers` | 添加：`{ id?, name, host, port?, descriptionUrl?, udn?, model?, location? }`；id 重复 → 409 | 需 |
| PATCH | `/api/speakers/:id` | 更新 `{ name, location, enabled, volume }` | 需 |
| DELETE | `/api/speakers/:id` | 删除，并从各日程 `targets` 中移除 | 需 |
| POST | `/api/speakers/:id/check` | 探测在线状态，更新 `runtime` | 需 |
| POST | `/api/speakers/:id/volume` | 直接改音箱音量 `{ volume }` | 需 |
| POST | `/api/speakers/:id/test` | 播放测试音（内置 `builtin-test`） | 需 |
| POST | `/api/play` | 手动播放：`{ bellId, targets?: ["all"]\|ids, volume?, name? }` | 需 |
| POST | `/api/stop` | 停止：`{ targets? }` | 需 |
| POST | `/api/volume` | 全局/目标音量：`{ volume, targets? }` | 需 |

### 日历、日志、备份

| 方法 | 路径 | 用途 | 鉴权 |
| --- | --- | --- | --- |
| PUT | `/api/calendar` | 整体替换 `{ termStart?, termEnd?, overrides? }`（会校验；`overrides` 用于停铃日，见下方说明） | 需 |
| GET | `/api/logs?limit=200` | 日志（倒序，最多 500 条） | 需 |
| DELETE | `/api/logs` | 清空日志 | 需 |
| GET | `/api/backup` | 导出备份 `{ exportedAt, version, state }`（不含 secret / pinHash） | 需 |
| POST | `/api/backup` | 导入 `{ state }`，normalize 后**整体替换** | 需 |

> 日历语义：系统默认**每天都响铃**（含周末），`overrides` 只用于「停铃日」。`kind:"holiday"` = 当天完全不响铃；`kind:"workday"` 仅为旧数据/旧调用兼容（每天响铃后等价于「取消停铃」）；`kind:"custom"` 旧数据仍会按 `skip`/`extra` 执行，但界面与 AI 不再生成。`termStart` / `termEnd` 字段保留用于存档，**不影响打铃**（界面已不再展示）。
>
> 状态里的 `runtime.today.dayType` 只有 `school`（正常响铃）/ `holiday`（停铃日）；`runtime.today.items` 为当天要执行的条目，`runtime.next` 会跨天给出后续铃声的 `date` / `dayType`。

---

## 四、音频与静态资源

### 音频接口（**必须支持 Range**）

小爱音箱等 DLNA 播放器会先发 `Range: bytes=0-` 请求做边下边播，所以音频接口必须支持 HTTP Range 与 `HEAD`：

| 方法 | 路径 | 实际文件 | 说明 |
| --- | --- | --- | --- |
| GET / HEAD | `/audio/builtin/<file>` | `assets/bells/<file>` | 内置铃声；`Content-Type` 按扩展名（`.mp3` → `audio/mpeg`，`.wav` → `audio/wav`），支持 `Range: bytes=` |
| GET / HEAD | `/audio/upload/<file>` | `data/bells/uploads/<file>` | 上传铃声；同样支持 Range |

- 播放 URL 一律使用服务器**局域网 IP**（如 `http://192.168.1.100:8787/audio/builtin/builtin-class.mp3`），**不能**用 `127.0.0.1`。
- 服务端优先推 mp3（`protocolInfo: http-get:*:audio/mpeg:*`），失败会尝试 wav 版本/空 metadata 重试（契约 §9.2）。

### 其他静态资源

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | `public/index.html`（不缓存） |
| GET | `/app.js`、`/style.css`、`/js/*.js` 等 | `public/` 下静态文件；带版本/hash 的可 `max-age=300` |
| GET | `/manifest.webmanifest` | PWA 清单 |
| GET | `/sw.js` | Service Worker |
| GET | `/icons/*` | PWA 图标 |
| GET | `/player.html` | 电脑接收端页面：自动连接、自动开声，喊话出声 / 直播自动全屏 |
| GET | `/camera.html` | 手机摄像头直播页：需 HTTPS 页面才能用摄像头，开了 PIN 时需先登录 |

静态资源防目录穿越（拒绝 `..`），未找到返回 404。

---

## 五、SSE 实时推送

```
GET /api/events?token=<token>&clientId=<id>
Content-Type: text/event-stream
```

| event | data | 时机 |
| --- | --- | --- |
| `hello` | `{ clientId, version, serverNow }` | 连接建立时 |
| `state` | `{ state, runtime, reason: "mutation"\|"presence"\|"tick"\|"playing" }` | 任何状态变化：增删改、设备上下线、打铃 tick、播放开始/结束 |
| `ping` | `{ t: <epochMs> }` | 每 15 秒保活 |

- 断线由浏览器 `EventSource` 自动重连；重连后前端重新拉一次 `/api/state`。
- 在线设备心跳每 15 秒；超过 60 秒没心跳会从 `runtime.clients` 移除并广播。

---

## 六、调用示例

### 1. 健康检查（无需鉴权）

```bat
curl http://127.0.0.1:8787/api/health
```

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/health
```

### 2. 登录拿 Token

```bat
curl -X POST http://127.0.0.1:8787/api/login -H "Content-Type: application/json" -d "{\"pin\":\"1234\"}"
```

### 3. 带 Token 拿全量状态

```bat
curl http://127.0.0.1:8787/api/state -H "X-Token: <token>"
```

```powershell
$t = (Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/api/login -ContentType 'application/json' -Body '{"pin":"1234"}').token
Invoke-RestMethod -Uri http://127.0.0.1:8787/api/state -Headers @{ 'X-Token' = $t }
```

### 4. 发现音箱（不保存）

```bat
curl -X POST http://127.0.0.1:8787/api/speakers/discover -H "X-Token: <token>" -H "Content-Type: application/json" -d "{\"timeoutMs\":2000}"
```

### 5. 手动播放

```bat
curl -X POST http://127.0.0.1:8787/api/play -H "X-Token: <token>" -H "Content-Type: application/json" -d "{\"bellId\":\"builtin-class\",\"targets\":[\"all\"]}"
```

### 6. 上传铃声（二进制 body）

```bat
curl -X POST "http://127.0.0.1:8787/api/bells/upload?name=school-song.mp3" -H "X-Token: <token>" -H "Content-Type: audio/mpeg" --data-binary "@D:\bells\school-song.mp3"
```

---

## 七、排错提示

| 现象 | 可能原因 |
| --- | --- |
| `401 UNAUTHORIZED` | 没带 Token / Token 过期（服务器 secret 变了）/ 用了 `?token=` 但拼错 |
| `401 BAD_PIN` | PIN 错；或同一 IP 60 秒内失败超过 5 次被限速、连续失败 10 次被封禁 10 分钟，等封禁结束再试 |
| `409 PIN_REQUIRED` | 未启用 PIN 不能开启远程访问；先到「设置 → 访问安全（PIN）」设置 PIN |
| `409 CLOUDFLARED_MISSING` | 未安装 cloudflared；先调 `/api/tunnel/install` 或手动放到 `data/bin/` |
| `504 TUNNEL_START_TIMEOUT` | 30 秒内未连接成功：检查服务器外网、token 是否完整、域名/隧道配置 |
| `404 NOT_FOUND` | id 不存在、路径拼错、静态文件不存在 |
| `409 BELL_IN_USE` | 铃声仍被日程引用，先改日程再删 |
| 上传返回 4xx | 文件超 20 MB / 格式不支持 / `name` 参数缺失（错误码以实际返回为准） |
| WebSocket 返回 `TALKER_BUSY` / `LIVE_BUSY` | 已有另一台手机在说话 / 直播；同一时间只允许 1 台，等对方停止 |
| 接收端连不上 `/ws/talk`（401） | 开了 PIN；本机接收端用 `127.0.0.1` 连 `play/view` 才免 token，用局域网 IP 连接需带登录 token |
| SSE 一直连不上 | 浏览器要求带 `?token=`；反向代理需关闭响应缓冲 |
| 播放返回 `ok` 但音箱不响 | 音箱音量/静音/被占用；或播放地址不是局域网 IP（检查服务器网卡） |

> **调试建议**：先用 `curl`/`Invoke-RestMethod` 在**服务器本机**调通接口，再排查手机到服务器的网络。本机都调不通就是服务端问题。
