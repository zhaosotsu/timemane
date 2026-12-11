# TimeMane 校园铃声中控台 — 开发契约 v1

> 所有参与开发的 Agent 必须先完整阅读本文件。本文件是唯一的接口与数据模型来源；实现与本文件冲突时，以本文件为准；若确实需要偏离，先在报告中说明。

## 1. 项目定位

TimeMane 是部署在学校局域网内的「打铃中控台」：

- **中控台 Web 应用**：电脑（Windows，作为服务器）打开 `http://127.0.0.1:8787`；手机（Android）在同一 WiFi 打开 `http://<电脑局域网IP>:8787`，可「添加到主屏幕」当原生 App 用。
- **远程访问（可选）**：内置 Cloudflare Tunnel 管理。老师不在学校时可手动开启隧道，手机用移动流量通过 HTTPS 域名打开中控台；**必须先启用 PIN**、默认关闭、不随服务器自动启动，配置存 `data/tunnel.json`。
- **统一管理**：一套数据（作息表 / 铃声 / 音箱 / 停铃日历 / 日志）存在服务器上，Windows 与 Android 通过 SSE 实时联动同步，改一处全部端立即刷新。
- **定时打铃**：默认**每天**（含周末）按日程的执行星期在固定时间点，把铃声推送到局域网内的小爱同学（DLNA/UPnP 音箱）；唯一的例外是「停铃日」，那天完全不响铃。
- **发声渠道**：主通道 = 局域网 DLNA 音箱（小爱音箱需在「小爱音箱 App → 我的 → DLNA 音乐播放」中开启）。备用通道 = 服务器本机音频输出；「模拟模式」= 只记日志不出声，用于演示与排错。

目标用户：学校电教/总务老师。要求「打开就能用、断网也能用（纯局域网）、不懂技术也能上手」。

## 2. 硬性技术约束

| 项 | 要求 |
| --- | --- |
| 运行时 | Node.js >= 20（当前环境 v24）。**零第三方运行时依赖**，只用 `node:*` 内置模块。不执行 `npm install` 安装依赖。 |
| 模块 | ESM（`package.json` 已设 `"type":"module"`），用 `import ... from 'node:fs'` |
| 前端 | 原生 HTML/CSS/JS（ES Module），**无构建步骤、无 CDN、无外部字体/图标库**。所有资源本地化，离线可用。 |
| 图标 | 内联 SVG 或本地文件；PWA 图标由 lead 生成到 `public/icons/` |
| 语言 | 所有界面文案、日志、文档使用简体中文（代码标识符用英文） |
| 时间 | 服务器本地时区（Asia/Shanghai）为唯一权威时间；客户端用服务器时间偏移校准倒计时 |
| 安全 | 默认仅局域网使用；可选「远程访问」（Cloudflare Tunnel，必须先启用 PIN、手动开启、不随服务器自动启动）；PIN 保护写操作；静态文件与音频接口防目录穿越；日志不打印 PIN/密钥/隧道 token |
| 实时喊话 / 摄像头直播 | WebSocket 同样零依赖（`src/ws.js` 自行实现 RFC6455 握手/帧/心跳，不允许引第三方库）；手机麦克风与摄像头要求安全上下文，故可选启用 HTTPS（自签名证书放 `data/certs/`，默认端口 8443），HTTP 端口保持兼容；同一时间仅 1 台设备说话、1 台设备直播 |
| 远程访问（可选） | 内置 cloudflared 管理：仅手动启动、不随机启动；配置存 `data/tunnel.json`（0600，含 token，不进入 state/备份，接口只返回 `hasToken`）；`logTail` 中 token 打码为 `***`；回源固定 `127.0.0.1:<服务器端口>`；无 PIN 时拒绝启动（`PIN_REQUIRED`） |
| 数据 | 全部状态持久化到 `data/state.json`（原子写入：临时文件 + rename），上传音频存 `data/bells/uploads/` |

## 3. 目录结构与文件所有权

```
timemane/
├─ package.json              [lead]  ESM、脚本、版本
├─ CONTRACT.md               [lead]  本文件
├─ README.md                 [docs]  用户文档（中文，含小爱 DLNA 教程）
├─ start-windows.bat         [docs]  Windows 一键启动
├─ start.sh                  [docs]  Linux/macOS/Termux 启动
├─ dist/                     [build] 打包产物 TimeMane.exe（不入库）
├─ assets/bells/             [lead]  内置铃声（.wav + .mp3）与 manifest.json
├─ data/                     [runtime] 运行期状态、上传文件、secret、隧道配置 data/tunnel.json（不入库）
├─ examples/state.sample.json[lead]  状态样例（文档/测试用）
├─ src/
│  ├─ core/                  [lead]  纯逻辑：状态模型/调度/内置铃声目录
│  │  ├─ state.js            默认状态、normalize、模板、ID 生成
│  │  ├─ scheduler.js        日历/课表/下次打铃/到点判定/正式铃派生（纯函数、可单测）
│  │  ├─ timetable.js        按节次生成整份作息 + 作息表体检（纯函数）
│  │  └─ catalog.js          读取 assets/bells/manifest.json
│  ├─ server.js              [backend] 入口：HTTP/静态/路由/启动横幅/优雅退出
│  ├─ api.js                 [backend] 全部 REST 接口 + 日程 tick 调度循环
│  ├─ store.js               [backend] 状态加载/原子保存/版本号/订阅广播
│  ├─ auth.js                [backend] PIN 哈希、Token、鉴权中间件
│  ├─ sse.js                 [backend] SSE 广播中心
│  ├─ presence.js            [backend] 在线中控台设备（Windows/Android）presence
│  ├─ net.js                 [backend] 局域网 IP、HTTP 请求工具、内网判断
│  ├─ mdns.js                [backend] 内置 mDNS 本地域名广播（timemane.local，UDP 5353）
│  ├─ tunnel.js              [backend] 可选：远程访问（Cloudflare Tunnel 进程/配置/状态管理，配置 data/tunnel.json）
│  ├─ ws.js                  [backend] 零依赖 WebSocket 服务端（RFC6455 握手/帧/心跳）
│  ├─ talk.js                [backend] 实时喊话与摄像头直播中继：4 角色 talk/play/camera/view、状态统计、live-init 补发
│  ├─ player/
│  │  ├─ index.js            [backend] 播放编排：目标解析/并发/兜底/日志/playing 状态
│  │  ├─ ssdp.js             [backend] SSDP 发现 DLNA MediaRenderer
│  │  ├─ upnp.js             [backend] 设备描述 XML 解析、SOAP、DIDL
│  │  ├─ dlna.js             [backend] DLNA 适配器：SetAVTransportURI/Play/Stop/SetVolume/GetTransportInfo
│  │  └─ local.js            [backend] 本机播放兜底（Windows PowerShell）
│  ├─ xiaomi/                [backend] 可选：小爱云端语音播报（云接口签名 / TTS 编排）
│  ├─ ai/                    [backend] 可选：AI 自然语言调整课表（本地规则 + OpenAI 兼容接口）
│  │  ├─ service.js          配置/解析/预览/应用/撤销（API Key 存 data/ai.json）
│  │  ├─ operations.js       操作 schema 校验、预览 diff、应用到状态
│  │  └─ local-parser.js     无 Key 时的中文规则解析
│  └─ web/                   [backend] 可选：静态文件服务工具（也可并入 server.js）
├─ public/                   [frontend] 中控台 SPA（index.html/app.js/...）；电脑接收端 player.html + js/player-page.js + js/receiver.js；手机摄像头直播 camera.html + js/camera-page.js
├─ test/                     [按任务] node:test 单测与集成测试
├─ tools/                    [lead] build-bells.js / gen-icons.py / smoke.js / xiaomi-auth.js / build-exe.ps1（单文件 exe 打包）/ launcher/TimeMane.cs（启动器源码）/ autostart.bat / doctor.bat / fix-sleep.bat / receiver.ps1（接收端启动/守护/自启安装）/ receiver-window.ps1（直播开始/结束时恢复/最小化接收端窗口）/ receiver-autostart.bat / receiver-start.bat / receiver-stop.bat / receiver-autostart-remove.bat
└─ docs/                     [docs] 细分文档（使用手册、小爱 DLNA、小爱语音播报、Android、Windows 部署、远程访问、FAQ）
```

**写入边界（硬性）**：每个 Agent 只写自己名下的文件；禁止修改别人文件、禁止 `git checkout`/`reset`。需要别人改时写进报告由 lead 协调。

## 4. 运行方式

```bash
node src/server.js                 # 默认 0.0.0.0:8787，DATA_DIR=./data；额外尝试监听 80（EXTRA_PORTS=0 关闭）
PORT=8899 DATA_DIR=... node src/server.js   # 测试用
MDNS=0 node src/server.js          # 关闭本地域名广播
MDNS_NAME=bell node src/server.js  # 用 bell.local 代替 timemane.local
```

启动后控制台打印：版本、本机地址 `http://127.0.0.1:8787`、局域网地址（供手机访问）、**好记地址**（`http://timemane.local`，mDNS 可用且 80 端口监听成功时省略端口；不可用时打印「未启用」）、音箱数量、当前模式（模拟/真实）。

- mDNS 广播为纯进程内实现，不修改系统 hosts/DNS；服务停止即失效，`MDNS=0` 可关闭。
- 端口 80 与 8787 是同一套接口的两个入口，主端口保持不变；80 被占用时静默跳过，仅记录在 `serverInfo.extraPorts`。
- `runtime.server` 增加 `extraPorts: number[]`（实际监听成功的额外端口，如 `[80]`）与 `mdnsHost: string`（如 `"timemane.local"`，未启用为空串），前端据此展示「好记地址」。

## 5. 状态模型（`data/state.json`）

```jsonc
{
  "schemaVersion": 1,
  "version": 42,                    // 每次写入 +1，用于前端判断刷新
  "updatedAt": "2026-12-10T09:20:00.000Z",

  "settings": {
    "schoolName": "示范学校",
    "consoleName": "总控台",
    "timezone": "Asia/Shanghai",    // 仅展示用，实际按服务器本地时间
    "pinHash": "",                  // 服务端保存；绝不下发给客户端
    "defaultVolume": 60,            // 0-100
    "muteAll": false,               // 静音：到点不播，但仍记日志
    "dryRun": false,                // 模拟模式：不真正发声
    "localFallback": false,         // 音箱不可达时是否用服务器本机声卡播放
    "autoDiscover": true,           // 启动后自动发现一次音箱
    "preferMp3": true,              // DLNA 优先推 mp3（兼容性最好）
    "theme": "dark",
    "xiaomiTts": {                  // 可选：小爱云端语音播报（账号令牌单独存 data/xiaomi-tts.json）
      "enabled": false,
      "dids": [],                   // 目标音箱 did；空数组=全部已配置音箱
      "prefix": "",                 // 播报前缀，≤20 字
      "suffix": ""                  // 播报后缀，≤20 字
    },
    "formalBell": {                 // 正式铃：每条「上课」日程响后 offsetMinutes 分钟自动再响一次
      "enabled": true,
      "offsetMinutes": 2,           // 1–15
      "bellId": "builtin-formal",   // 正式铃用的铃声
      "volume": null                // null=跟随所属日程音量
    },
    "ai": {                         // AI 调整课表（Key 单独存 data/ai.json，不进入状态/备份）
      "enabled": false,
      "baseUrl": "https://api.deepseek.com",   // OpenAI 兼容接口
      "model": "deepseek-chat"
    },
    "timetable": {                  // 最近一次「按节次生成整份作息」的参数（供再次生成/AI 微调）
      "config": null,
      "appliedAt": ""
    }
  },

  "bells": [                        // 铃声库：内置来自 manifest，自定义来自上传
    {
      "id": "builtin-class", "name": "上课铃", "kind": "builtin",
      "desc": "三声上行钟声", "durationMs": 4800,
      "wav": "builtin-class.wav", "mp3": "builtin-class.mp3"
    },
    {
      "id": "bell-1733812345-ab12", "name": "校歌片段", "kind": "upload",
      "desc": "上传的音频", "durationMs": 12000,
      "file": "upload-1733812345-ab12.mp3", "mime": "audio/mpeg",
      "sizeBytes": 240000, "uploadedAt": "2026-12-10T09:20:00.000Z"
    }
  ],

  "speakers": [
    {
      "id": "spk-1a2b3c4d", "name": "教学楼A-小爱", "location": "教学楼A 一楼走廊",
      "protocol": "dlna",            // 'dlna' | 'local'
      "host": "192.168.1.20", "port": 9999,
      "udn": "uuid:...", "model": "小爱音箱Pro", "friendlyName": "小爱音箱",
      "enabled": true,
      "volume": 60,                   // 单独音量（null=用全局默认）
      "lastSeenAt": "2026-12-10T09:15:00.000Z",
      "descriptionUrl": "http://192.168.1.20:9999/description.xml"
    }
  ],

  "schedules": [
    {
      "id": "sched-ab12cd34",
      "name": "第一节课", "time": "08:00", "days": [1,2,3,4,5],   // 1=周一 ... 7=周日；空数组=每天（新日程默认每天）
      "bellId": "builtin-class",
      "type": "class",               // class|break|pre|lunch|dismiss|activity|notice|emergency|custom
      "enabled": true,
      "targets": ["all"],            // ["all"] 或 具体 speaker id 数组
      "volume": null,                // null=默认音量，0-100 覆盖
      "remark": "",
      "formal": {                    // 可选：单条日程的正式铃覆盖（缺省/空=完全跟随全局）
        "enabled": false,            // false=这条日程不派生正式铃（true 视为跟随，不落库）
        "offsetMinutes": 5,          // 1-15 覆盖全局延后
        "bellId": "builtin-formal",  // 覆盖全局正式铃铃声
        "volume": 40                 // 0-100 覆盖正式铃音量
      }
    }
  ],

  "calendar": {
    "termStart": "2026-02-24", "termEnd": "2026-07-10",   // 仅存档/展示用，不影响打铃
    "overrides": [                 // 停铃日：kind="holiday" 的日期当天完全不响铃
      { "date": "2026-05-01", "kind": "holiday", "name": "劳动节", "skip": [], "extra": [] }
      // 旧数据兼容：kind="workday"（原「调休上班」）等价于取消停铃；
      // kind="custom" 仍按 skip/extra 执行，但界面与 AI 不再生成。
    ]
  },

  "logs": [                        // 最新在前，最多 500 条
    { "id": "log-...", "at": "2026-12-10T08:00:01.120Z", "level": "info",
      "type": "play",              // play|stop|volume|discover|system|error|login
      "title": "第一节课 · 上课铃", "detail": "教学楼A-小爱 播放成功",
      "result": "ok",              // ok|fail|skip|warn
      "scheduleId": "sched-ab12cd34", "bellId": "builtin-class",
      "speakerIds": ["spk-1a2b3c4d"], "source": "schedule" }
  ],

  "runtime": {                     // 持久化，但启动时会重置易失字段
    "fired": { "2026-12-10": ["schedule:sched-ab12cd34"] },   // 防重复打铃
    "playing": null,
    "speakersStatus": {},
    "lastTickAt": ""
  }
}
```

### 5.1 字段规则

- `schedule.time`：`HH:MM`（24 小时，两位）。
- `schedule.days`：ISO 星期 1..7（周一=1，周日=7）。空数组 = 每天；**新建日程、AI 新增日程、按节次生成的作息默认每天（`[1..7]`）**，内置模板（小学/初中/高中）默认周一至周五。是否执行只看当天星期是否在 `days` 中，与周末/学期起止无关。
- `schedule.formal`：可选的单条正式铃覆盖，缺省 = 完全跟随 `settings.formalBell`。子字段均可省略：`enabled:false` = 这条日程不派生正式铃（`true` 等价于跟随全局，不落库）；`offsetMinutes`(1-15) / `bellId` / `volume`(0-100) 覆盖对应全局值。只对 `type="class"` 的日程生效。
- `schedule.targets`：`["all"]` 或 speaker id 数组；引用了不存在的音箱时播放会跳过并告警。
- `bells`：内置 id 以 `builtin-` 开头且不可删除；上传的 id 以 `bell-` 开头。
- 客户端状态**必须去掉** `settings.pinHash`，改为 `settings.pinEnabled: boolean` 供前端判断是否显示登录页。
- `runtime.playing`：`null` 或 `{ "startedAt": ISO, "bellId": "...", "bellName": "...", "reason": "第一节课", "source": "schedule|manual|test", "targets": ["spk-..."], "durationMs": 5000, "endsAtMs": 1765… , "results": [...] }`。
- `runtime.speakersStatus`：`{ "spk-x": { "online": true, "checkedAt": ISO, "detail": "ok", "transport": "STOPPED" } }`。
- 服务器启动时：`playing = null`、`speakersStatus = {}`、`fired` 保留最近 7 天。
- 日志写入同时推送 SSE。
- `data/tunnel.json`（远程访问配置，独立于 state，不进入备份）：`{ "mode": "named"|"quick", "hostname": "bell.example.com", "token": "...", "autoStart": false }`；文件权限 0600，token 仅存本机、不进入 `state.json`、不进入 `/api/backup` 导出、任何接口只返回 `hasToken`（不回显明文）；未启用 PIN 时禁止启动隧道（`PIN_REQUIRED`）；`autoStart: true` 表示服务器启动时自动拉起隧道（仍需已启用 PIN，否则跳过并记日志；快速隧道地址每次启动会变）。

### 5.2 日历语义

对任意日期 `D`：

1. **默认每天都会响铃**（含周末）：不再因周末、学期起止或「假日」自动静音；某条日程是否执行只看 `days` 是否包含 `D` 的星期。
2. 找 `calendar.overrides` 中 `date === D` 的条目：
   - `kind: "holiday"` → **停铃日**：当天不执行任何常规铃声（`extra` 仍执行，仅用于旧数据兼容）。
   - 没有覆盖 → 正常响铃。
   - 旧数据兼容：`kind: "workday"`（原「调休上班」）等价于正常响铃（即取消停铃）；`kind: "custom"` 仍按 `skip` / `extra` 执行，但界面与 AI 不再生成这类记录。
3. `skip`/`extra` 仅旧数据兼容：`skip` 中的 schedule id 当天不执行；`extra` 每项形如 `{time, bellId, name, volume?, targets?}`，其 key 为 `override:<date>:<index>`。新功能一律用「停铃日」（holiday）表达整天静音，个别日程静音用停用/执行星期。
4. `holiday` 时 `runtime.today.items` 只含 extra，`dayType: "holiday"`，`notes` 含停铃名称；其余情况 `dayType` 恒为 `"school"`（不再有 `weekend` / `workday` 类型）。

## 6. 调度器行为

- 主循环每 **1000ms** tick 一次（服务器启动立即先跑一次）。
- 日程执行规则：**默认每天都会按每条日程的 `days` 执行（含周末）**；不存在「工作日/假日/学期起止」自动静音，唯一的例外是 `calendar.overrides` 中 `kind="holiday"` 的「停铃日」——当天不执行常规日程。
- 到点判定：`HH:MM` 与当前分钟相同，且该条目当天未触发（`runtime.fired[date]` 记录 key `schedule:<id>` / `override:<date>:<i>`）；允许 90 秒宽限（服务器卡顿/重启后补播，日志标「补播」）。
- 触发时：若 `settings.muteAll` → 记 `skip` 日志、标记已触发、不发声；否则调用 player。
- 音频链路与语音播报是两条独立通道：每次触发都先尝试音频（有已启用音箱走 DLNA；没有音箱但 `settings.localFallback` 为真时走服务器声卡；两者都没有时才记「无音箱」失败日志），然后按需执行语音播报。**不能因为开了语音播报就跳过本机声卡兜底**（v1.8.1 修复）。
- 可选语音播报：`settings.xiaomiTts.enabled` 且 `data/xiaomi-tts.json` 已配置时，每条触发另发一次云端 TTS（文本=前缀+日程名+后缀）；`dryRun` 下只记 skip 日志。播报前会按全局默认音量设置每台设备音量并取消静音；该通道依赖公网，默认关闭。
- 同一次 tick 可能有多条同时到点，**全部执行**（并发）。
- 每个条目触发后立即写入 `attempted` 集合，避免同一分钟重复。
- 客户端倒计时基于 `runtime.next`（服务器算好）与 `runtime.nowMs` 偏移，不在前端算日历。
- `runtime.next` 最多返回未来 20 条，跨天最多看 62 天。
- **正式铃派生**：`settings.formalBell.enabled` 为真时，每条 `enabled` 且 `type === "class"` 的日程会在 `time + offsetMinutes` 派生一条 `source: "formal"` 的条目（key `formal:<scheduleId>`、名称「…正式铃」）。延后/铃声/音量优先取该日程的 `formal` 覆盖，否则用 `settings.formalBell`（音量再回落到所属日程音量）；`formal.enabled === false` 的日程跳过并记入 `skipped`（reason「该日程已单独关闭正式铃」）。派生条目和普通日程一样参与到点触发、`runtime.fired` 去重和 `runtime.next`；若派生时刻与其它已启用日程撞在同一分钟、或超出 23:59，则跳过并记入 `runtime.today.formal.skipped`（前端展示）。日程表里不需要手动添加正式铃。

## 7. HTTP API（全部 JSON，UTF-8）

### 7.1 鉴权

- 未设置 PIN 时全部开放。
- 设置 PIN 后：除 `GET /api/health`、`GET /api/auth`、`POST /api/login`、静态文件外，所有 `/api/*` 需要请求头 `X-Token: <token>`（GET 也可用 `?token=`）。SSE 必须带 `?token=`。
- `POST /api/login { "pin": "1234" }` → `200 { "token": "...", "pinEnabled": true }`；错误 PIN → `401 { "error": { "code": "BAD_PIN", "message": "PIN 错误" } }`。失败按 **IP 限速**：同一 IP 60 秒内最多 5 次失败；连续失败 10 次封禁该 IP 10 分钟（保留原有全局限速，避免把正常用户锁死）。
- Token = HMAC-SHA256(secret, "timemane:" + sha256(pin)) 的 hex，secret 存 `data/secret.txt`（首次启动生成 32 字节随机）。PIN 存储为 `sha256("timemane-pin:" + pin)` 的 hex。

### 7.2 通用响应

- 成功的写操作统一返回最新快照 `{ "state": {...客户端状态...}, "runtime": {...} }`（201 或 200）。
- 错误统一：HTTP 4xx/5xx + `{ "error": { "code": "SNAKE_CASE", "message": "中文说明" } }`。
- 所有 `/api/state` 类响应形如 `{ "state": {...}, "runtime": {...} }`，`runtime` 为服务端实时计算，不落盘。

### 7.3 接口清单

| 方法 | 路径 | 说明 / 请求体 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/health` | 健康检查（免鉴权） | `{ ok:true, name:"timemane", version, uptimeMs, time, httpsReady, httpsPort }`（后两项供手机摄像头直播页拼 HTTPS 地址） |
| GET | `/api/auth` | 是否启用 PIN（免鉴权） | `{ pinEnabled }` |
| POST | `/api/login` | `{ pin }` | `{ token, pinEnabled }` |
| GET | `/api/state` | 全量快照 | `{ state, runtime }` |
| GET | `/api/events?token=&clientId=` | SSE 实时推送 | 见 §8 |
| POST | `/api/presence` | `{ clientId, platform, name? }` 心跳（每 15s） | `{ ok:true, clients:[...] }`；服务端广播 state |
| POST | `/api/presence/leave` | `{ clientId }` | `{ ok:true }` |
| PATCH | `/api/settings` | 部分 settings（不允许写 pinHash） | `{ state, runtime }` |
| POST | `/api/settings/pin` | `{ pin, currentPin? }`，pin 为空字符串=取消 PIN；设置时 pin 必须 4-8 位数字 | `{ state, runtime }` |
| GET | `/api/xiaomi/status` | 小爱云端语音播报状态：`{ configured, attached, devices:[{did,name,model,online}], importedAt, lastAt, lastError, settings }` | 同左 |
| POST | `/api/xiaomi/test` | `{ text?, dids? }` 发送一次测试语音播报；`dids` 可只发指定音箱（逐台试播排查） | `{ ok, text, results:[{did,name,ok,detail,tookMs}], detail }` |
| GET | `/api/talk/status` | 实时喊话 / 摄像头直播状态：`{ talker:{name,clientId,speaking,since}\|null, live:{name,clientId,since,mime}\|null, cameraOnline, listeners, listenersReady, viewers, stats:{framesIn,bytesIn,framesOut,talkTotalMs,liveFramesIn,liveBytesIn,liveTotalMs}, httpsPort, httpsReady, lanIp, mdnsHost, updatedAt }`；原 `talker/listeners/stats.framesIn/bytesIn/framesOut/talkTotalMs` 字段保留 | 同左 |
| WS | `/ws/talk?role=talk\|play\|camera\|view&name=&clientId=&token=` | 实时喊话 / 摄像头直播通道（JSON 控制消息 + 二进制帧）：`talk→play` 转发 16kHz PCM，`camera→view` 转发 WebM 分片；同一时间仅 1 个 `talk`、1 个 `camera`，`play`/`view` 可多个；本机 `127.0.0.1` 连 `play/view` 免 token | 见 §7.5 |
| POST | `/api/schedules` | 新增：`{ name, time, days, bellId, type?, enabled?, targets?, volume?, remark? }` | `201 { state, runtime }` |
| PATCH | `/api/schedules/:id` | 部分字段更新（同上字段） | `{ state, runtime }` |
| DELETE | `/api/schedules/:id` | 删除 | `{ state, runtime }` |
| POST | `/api/schedules/bulk` | `{ action:"enable"\|"disable"\|"delete"\|"shift"\|"bell"\|"volume", ids?:[], minutes?, bellId?, volume? }`；`shift` 把时间平移分钟数（可为负，越界丢弃并报告）；`bell` 统一换铃声（`bellId` 必须存在）；`volume` 统一音量（0–100，`null` = 跟随全局） | `{ state, runtime, affected }` |
| POST | `/api/schedules/template` | `{ template:"primary"\|"middle"\|"high", replace?:false }` 从内置模板批量生成 | `{ state, runtime, created }` |
| POST | `/api/timetable/preview` | `{ config }` 按节次计算整份作息（不落库）；config 字段见 `src/core/timetable.js` 的 `TIMETABLE_DEFAULTS` | `{ config, rows:[{time,name,type}], warnings, summary:{periods,firstTime,lastTime}, existing, lastAppliedAt }` |
| POST | `/api/timetable/apply` | `{ config, mode:"replace"\|"append" }` 生成并写入日程（同时记录 `settings.timetable`） | `{ state, runtime, created, removed, warnings, config }` |
| GET | `/api/audit` | 作息表体检（重复时间/铃声缺失/正式铃冲突/越界等） | `{ ok, level, counts:{error,warn,info}, issues:[{level,code,message,scheduleId?,time?}] }` |
| GET | `/api/ai/status` | AI 调整课表状态（不返回 Key） | `{ enabled, configured, hasKey, baseUrl, model, filePath }` |
| PATCH | `/api/ai/settings` | `{ enabled?, baseUrl?, model?, apiKey? }`；`apiKey` 空字符串=清除，Key 存 `data/ai.json` | `{ state, runtime, ai }` |
| POST | `/api/ai/test` | 测试大模型连通性 | `{ ok, message }` |
| POST | `/api/ai/parse` | `{ instruction }`（≤500 字）；启用且有 Key 走大模型（模型输出未通过校验会把错误回灌重试 1 次），否则/失败回退本地规则 | `{ source:"llm"\|"local", ok, summary, operations, warnings, message? }` |
| POST | `/api/ai/apply` | `{ operations }` 应用预览过的操作（支持撤销最近一次） | `{ state, runtime, ok, changed, summary, diff, warnings }` |
| POST | `/api/ai/undo` | 撤销最近一次 AI 处理 | `{ state, runtime, ok, message }` |
| GET | `/api/tunnel` | 远程访问状态（token 只返回 `hasToken`，`logTail` 已打码）：`{ supported, binaryInstalled, binaryPath, pinRequired, state, running, mode, url, startedAt, lastError, logTail, config:{mode,hostname,hasToken} }` | 同左 |
| PATCH | `/api/tunnel/settings` | `{ mode?, hostname?, token?, autoStart? }`；`mode: "named"\|"quick"`；`hostname` 仅字母数字点横线；`token` 空串=不修改（≤512）；`autoStart` 布尔（重启自动拉起） | `{ ok:true, ...状态字段（含 config） }` |
| POST | `/api/tunnel/start` | 启动隧道（固定域名需已保存 hostname+token）；必须已启用 PIN；30 秒未就绪超时；返回状态结构 | `{ ok:true, status }`；`409 PIN_REQUIRED` / `409 CLOUDFLARED_MISSING` / `400 TUNNEL_TOKEN_MISSING` / `400 TUNNEL_HOSTNAME_MISSING` / `504 TUNNEL_START_TIMEOUT` |
| POST | `/api/tunnel/stop` | 停止隧道 | `{ ok:true, status }` |
| POST | `/api/tunnel/install` | 下载 cloudflared 到 `data/bin/` | `{ ok:true, path, bytes }`；`409 TUNNEL_UNSUPPORTED` / `502 TUNNEL_DOWNLOAD_FAILED` |
| POST | `/api/bells/upload?name=xxx.mp3` | 原始二进制 body（`Content-Type: audio/mpeg` 等），≤20MB，支持 mp3/wav/m4a/ogg/flac | `201 { state, runtime, bell }` |
| PATCH | `/api/bells/:id` | `{ name }`（内置铃声只允许改名） | `{ state, runtime }` |
| DELETE | `/api/bells/:id` | 删除自定义铃声（内置不可删；被日程引用时 409 `BELL_IN_USE`） | `{ state, runtime }` |
| POST | `/api/speakers/discover` | `{ timeoutMs?:2000 }` SSDP 扫描，**不自动保存** | `{ found:[{udn,friendlyName,modelName,host,port,location,descriptionUrl}], tookMs }` |
| POST | `/api/speakers/probe` | `{ host, port? }` 手工探测某 IP 是否为 DLNA 渲染器 | `{ found:{...}\|null }` |
| POST | `/api/speakers` | 添加：`{ id?, name, host, port?, descriptionUrl?, udn?, model?, location? }`；id 重复则 409 | `{ state, runtime }` |
| PATCH | `/api/speakers/:id` | 部分更新 `{ name, location, enabled, volume }` | `{ state, runtime }` |
| DELETE | `/api/speakers/:id` | 删除（同时从各日程 targets 移除） | `{ state, runtime }` |
| POST | `/api/speakers/:id/check` | 探测在线状态并更新 runtime | `{ state, runtime, status }` |
| POST | `/api/speakers/:id/volume` | `{ volume }` 直接改音箱音量 | `{ ok, volume }` |
| POST | `/api/speakers/:id/test` | 播放测试音（`builtin-test`） | `{ results:[...] }` |
| POST | `/api/play` | 手动播放：`{ bellId, targets?:["all"]\|ids, volume?, name? }` | `{ results:[{speakerId,speakerName,ok,detail}], state, runtime }` |
| POST | `/api/stop` | 停止：`{ targets? }` | `{ results, state, runtime }` |
| POST | `/api/volume` | 全局/目标音量：`{ volume, targets? }` | `{ results, state, runtime }` |
| PUT | `/api/calendar` | 整体替换 `{ termStart?, termEnd?, overrides? }`（会校验；`overrides` 仅 `kind="holiday"` 为停铃日，`workday`/`custom` 仅旧数据兼容，`termStart`/`termEnd` 不影响打铃） | `{ state, runtime }` |
| DELETE | `/api/logs` | 清空日志 | `{ state, runtime }` |
| GET | `/api/logs?limit=200` | 日志（倒序） | `{ logs }` |
| GET | `/api/backup` | 导出备份 | `{ exportedAt, version, state }`（去掉 secret/pinHash） |
| POST | `/api/backup` | 导入：`{ state }`，normalize 后整体替换 | `{ state, runtime }` |

> AI 调整操作 schema 以 `src/ai/operations.js` 的 `OPERATIONS_DOC` 为准：除平移/改时间/换铃/音量/启停/删除/新增日程（`days` 省略默认每天）/正式铃/按节次重生成外，新增 `setDays`（改执行星期，`days:[]` 或 `[1..7]` = 每天）、`muteDay`（停铃日）、`unmuteDay`（取消停铃）、`setScheduleFormal`（单条日程正式铃：`enabled:false` 关闭 / `true` 恢复跟随；`offsetMinutes`/`bellId`/`volume` 覆盖，`null` = 跟随全局）。旧 `calendar` / `calendarRemove` 保留兼容（`kind="holiday"` 等同停铃、`kind="workday"` 等同取消停铃；旧 `kind="custom"` 不再支持）。

### 7.4 音频与静态资源

- 内置铃声：`GET /audio/builtin/<file>` → `assets/bells/<file>`，`Content-Type` 按扩展名，**必须支持 Range**（DLNA 会发 `Range: bytes=0-`），支持 HEAD。
- 上传铃声：`GET /audio/upload/<file>` → `data/bells/uploads/<file>`，同样支持 Range。
- 其他静态：`GET /` → `public/index.html`；`/app.js` 等 → `public/`；防 `..` 穿越；`index.html` 不缓存，带 hash/版本的文件可 `max-age=300`。
- 播放端页面：`GET /player.html`（电脑接收端：打开即自动连接、自动开声，喊话出声 / 摄像头直播自动全屏；由 `tools/receiver.ps1` 以 kiosk 窗口常驻）。
- 手机直播页面：`GET /camera.html`（手机摄像头直播发送端；`getUserMedia`/`MediaRecorder` 要求 HTTPS 页面，开了 PIN 时需先登录中控台拿 token）。
- 页面路由均为静态资源，不需要登录即可加载；接口与 WebSocket 连接仍按 PIN 鉴权（本机回环 `play/view` 例外，见 §7.5）。
- DLNA 播放 URL 必须使用服务器**局域网 IP**（`runtime.server.lanIp`），不能用 `127.0.0.1`。

### 7.5 实时喊话 / 摄像头直播 WebSocket 协议（`/ws/talk`）

- 握手：标准 RFC6455；升级请求同样走 PIN 校验（`?token=` 或 `X-Token`），未授权返回 HTTP 401 并断开。**例外**：来源地址为本机回环（`127.0.0.1` / `::1`）且 `role=play|view` 时免 token（开机自启的接收端浏览器里没有登录态；本机接收端本来就能物理接触服务器）。
- 角色：
  - `role=talk`：手机说话端，同一时间仅一个；同 `clientId` 重连会替换旧连接，其他设备返回 `TALKER_BUSY`。
  - `role=play`：电脑接收端音频端，可多个；收到的音频直接送本机 WebAudio 播放。
  - `role=camera`：手机摄像头直播端，同一时间仅一个；其他设备返回 `LIVE_BUSY`。
  - `role=view`：电脑接收端画面端，可多个；用 `MediaSource` 边收边播。
- 音频格式：单声道 **16kHz / Int16 小端 PCM**，每帧 30ms（480 采样 = 960 字节），以二进制 WebSocket 帧传输；`talk` 的二进制**只转发给 `play`**，服务端只转发不落盘。
- 视频格式：手机 `MediaRecorder` 录制的 **WebM（VP8 + Opus，300ms 一片）**，以二进制 WebSocket 帧传输；`camera` 的二进制**只转发给 `view`**；服务端缓存第一片（WebM 初始化段，≤512KB）。
- JSON 消息（文本帧）：
  - 客户端 → 服务端：`{type:"start"}` / `{type:"stop"}`（talk 开始/结束说话、camera 开始/结束直播）、`{type:"audio-state", ready:true|false}`（play 上报本机声音是否已自动开启）、`{type:"name", name}`（改显示名，≤20 字）、`{type:"ping"}`。
  - 服务端 → 客户端：`{type:"welcome", role, clientId, name, status}`、`{type:"presence", status}`（`status` 结构同 `/api/talk/status`）、`{type:"error", code, message}`（`TALKER_BUSY` / `LIVE_BUSY` 等）、`{type:"live-init", mime, data}`（直播中途才连上的 `view` 补发 WebM 初始化段，`data` 为 base64）、`{type:"pong", at}`。
- 直播中途加入：`view` 连接时若已有直播且缓存了初始化段，服务端立即补发 `live-init`，否则画面无法解码。
- 服务端心跳：每 25s 发 ping，60s 无 pong 断开；发送缓冲超过 2MB 时丢弃音视频帧（保命控制消息）。
- 状态接口 `/api/talk/status` 返回在线数量与统计，前端 3s 轮询；`presence` 消息在连接/说话/直播/音频就绪变化时广播。
- HTTPS：若 `data/certs/` 存在证书（`server.pfx` + `pfx-pass.txt`，或 `server.key` + `server.crt`），在 `HTTPS_PORT`（默认 8443）额外监听同一套 HTTP 与 WS 服务；这用于让手机浏览器获得安全上下文以调用 `getUserMedia`（麦克风/摄像头）。

## 8. SSE 协议

`GET /api/events?token=...&clientId=...`（`Content-Type: text/event-stream`）

| event | data | 时机 |
| --- | --- | --- |
| `hello` | `{ clientId, version, serverNow: ISO }` | 连接建立 |
| `state` | `{ state, runtime, reason: "mutation"\|"presence"\|"tick"\|"playing" }` | 任何状态变更（含打铃、presence、设置） |
| `ping` | `{ t: epochMs }` | 每 15s 保活 |

- 服务端断开重连由浏览器 EventSource 自动完成；前端重连后重新拉 `/api/state`。
- presence 心跳 15s 一次；服务端超过 60s 未见心跳则从 `runtime.clients` 移除并广播。

## 9. 播放器（`src/player/`）要求

### 9.1 编排（index.js）

```js
createPlayer({ store, catalog, settings, getLanUrl, broadcast })
player.play({ bell, targets, volume, reason, source }) // → { results: [{speakerId, speakerName, ok, detail}] }
player.stop({ targets }) / player.setVolume({ volume, targets })
player.check(speaker) // → {online, detail}
player.discover({ timeoutMs }) 
```

流程：

1. 解析目标：`targets === ["all"]` 或空 → 所有 `enabled` 音箱；`protocol:"local"` 的虚拟音箱 = 服务器本机声卡。
2. 无可用目标 → 若 `settings.localFallback` 则退化为本机；否则返回 `ok:false` 结果并写日志。
3. `settings.muteAll` 由调度器处理（不调用 player）；手动播放不受静音限制（但要提示）。**决策：手动播放忽略 muteAll，音量照常。**
4. `settings.dryRun` → 不发包，结果 detail 为「模拟播放」，仍写日志、仍设置 `runtime.playing`。
5. 每个音箱独立执行、超时 8s、失败**重试 1 次**；单个失败不影响其他音箱。
6. 播放成功后设置 `runtime.playing`（含 endsAtMs = now + durationMs），到时自动置空并广播；`stop()` 立即清空。
7. 每次播放/停止/失败都写日志（含成功/失败明细）并广播。

### 9.2 DLNA/UPnP 实现要点（必须覆盖）

- **发现**：SSDP `M-SEARCH` 到 `239.255.255.250:1900`，`ST: urn:schemas-upnp-org:device:MediaRenderer:1`，`MAN: "ssdp:discover"`，`MX: 2`；同时可选发 `ssdp:all` 兜底；对每个本地网卡分别绑定 socket（多网卡/虚拟网卡环境），收响应解析 `LOCATION`，去重，3-4s 超时。没有发现时返回空数组而不是报错。
- **描述**：`GET LOCATION`（超时 3s），解析 `friendlyName`、`modelName`、`UDN`、`device/deviceList`、`serviceList`，找 `AVTransport` 与 `RenderingControl` 的 `controlURL`/`SCPDURL`（相对路径按 LOCATION 解析）。
- **SOAP**：`POST controlURL`，`Content-Type: text/xml; charset="utf-8"`，`SOAPACTION: "urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"`；body 用 `s:Envelope` 命名空间；超时 5s。
- **播放**：`SetAVTransportURI(InstanceID=0, CurrentURI=<mp3 url>, CurrentURIMetaData=<DIDL-Lite>)` → `Play(InstanceID=0, Speed=1)`。DIDL-Lite 例：
  ```xml
  <DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">
    <item id="0" parentID="-1" restricted="1">
      <dc:title>上课铃</dc:title>
      <upnp:class>object.item.audioItem.musicTrack</upnp:class>
      <res protocolInfo="http-get:*:audio/mpeg:*">http://…/audio/builtin/builtin-class.mp3</res>
    </item>
  </DIDL-Lite>
  ```
  若音箱拒绝（UPnPError 或 TransportState 未变化），**再用空 metadata 重试一次**；仍失败则尝试 `.wav` 版本一次。把最终失败原因（HTTP 状态/SOAPError code）写进 detail。
- **停止**：`Stop(InstanceID=0)`；**音量**：`RenderingControl#SetVolume(InstanceID=0, Channel=Master, DesiredVolume=0..100)`；**状态**：`GetTransportInfo`（超时 2s）。
- 设备描述必须缓存（speaker.descriptionUrl + 服务 URL），失效时重新解析。
- SSDP/SOAP 实现全部手写（正则或简单字符串解析 XML 即可，不引入依赖）；对异常输入健壮，不允许抛未捕获异常拖垮进程。
- 兼容小爱音箱：优先 mp3，`protocolInfo` 用 `http-get:*:audio/mpeg:*`；必要时再试 `audio/wav`。记录「已发现的端口/描述地址」便于手工添加。
- 手工添加音箱：`POST /api/speakers/probe` 对常见端口 `[9999, 8080, 49152, 49153, 49154, 5000, 49155]` 依次尝试 `GET http://host:port/description.xml` 与 `GET http://host:port/`，识别 MediaRenderer 后返回描述。

### 9.3 本机播放（local.js）

- Windows：PowerShell 调用 `System.Media.SoundPlayer` 播放 wav；mp3 用 `Add-Type -AssemblyName presentationCore` + `MediaPlayer`。异步启动、不阻塞事件循环，`stop` 时终止子进程。
- 非 Windows：返回不支持，detail 中文说明。
- 本机播放不需要 DLNA 发现，作为 `settings.localFallback` 兜底和演示用途。

## 10. 前端中控台（`public/`）要求

### 10.1 技术

- 单页应用：`index.html` + ES Module（`app.js` 可再拆分 `js/*.js`），无构建、无外部依赖、无 CDN。
- 视觉：浅色「控制台」为默认主题（明亮背景 + 青色强调色），可切换深色 / 跟随系统；两种主题共用一套 CSS 变量（`data-theme="light"` / `"dark"`），不允许为某个主题复制整页样式。大号数字时钟，卡片式布局，圆角、微阴影、清晰层级；支持 1440px 桌面与 360px 手机；手机底部 Tab 栏。
- 动效：统一使用 `--dur-1/2/3` 与 `--ease-out` / `--ease-spring` 变量；只对 `transform` / `opacity` / 颜色做过渡；切页时内容卡片依次浮入；主题切换优先用 View Transitions（不支持则瞬时切换）；必须尊重 `prefers-reduced-motion: reduce`（关闭入场/过渡动画）。
- 必须：`manifest.webmanifest` + `sw.js`（缓存 App Shell，离线可打开 UI，接口不缓存）+ 图标 `/icons/icon-192.png`、`/icons/icon-512.png`、`/icons/maskable-512.png`、`/icons/apple-touch-icon.png`（lead 生成）。
- 中文界面、无外部字体（用系统字体栈）。
- 交互反馈：Toast 提示、按钮 loading/禁用态、删除二次确认、空状态插画（用内联 SVG）。

### 10.2 页面/功能（全部必需）

1. **登录页**：`GET /api/auth` 若 `pinEnabled` 显示 PIN 输入（大数字键盘友好），提交 `/api/login`，token 存 `localStorage`；401 时清 token 回登录页。未设 PIN 直接进主界面。
2. **总览 Dashboard**：
   - 顶部栏：学校名（点击可改）、当前日期/星期、模式徽章（模拟模式/静音/离线）、**日期徽标（「每天响铃」或「停铃日」）**、服务器局域网地址、当前在线中控台设备（Windows/Android 小图标）、音量快捷面板（点击展开：全局音量滑杆 + 快捷档位 + 全局静音 + 各音箱音量，任何页面都能调）。
   - 大号实时时钟 + 「下一条铃声」卡片（名称、时间、倒计时 00:12:34、将由哪些音箱播放；跨天时标注「明天」或具体日期，如「12月18日」）。
   - 今日时间轴：按时序列出今天全部条目（已播/待播/已跳过；停铃日显示说明），每项可「立即播放」。
   - 快捷操作：手动播放（选铃声）、全部停止、音量滑杆（作用于所有音箱）、静音开关、试听（浏览器本地）。
   - 播放中状态条：正在播放的铃声/目标音箱/剩余时间/停止按钮。
   - 若 `runtime.speakers` 无在线音箱，显示引导卡片（去发现音箱 / 开启模拟模式）；**无音箱且 `settings.localFallback` 开启时**，改为显示「到点用本机声卡播放」提示卡：含「测试本机出声」（走 `POST /api/play`，无音箱时服务端本机兜底）、去发现音箱、去设置，并附 `tools\autostart.bat` / `tools\doctor.bat` 提示。
3. **作息表 Schedules**：列表/表格（时间、名称、星期、铃声、目标、音量、启用），支持新增/编辑（弹窗：时间选择、星期多选（**新日程默认每天**，快捷按钮「每天 / 周一至周五 / 周末」）、铃声下拉+试听、目标多选、音量滑块、类型、备注）、删除、单条启停、**行内快速调整**（点时间可输入或 ±1/±5/±10 分钟；点铃声弹出可试听的铃声选择器并即时生效；点音量弹出滑杆，可「跟随全局」或单独设置）、**批量操作**（启停/换铃声/设音量/删除/整体平移分钟，平移支持快捷档位）；「从模板生成」按钮（小学/初中/高中，模板默认周一至周五）；「按节次生成」默认每天；键盘可操作（Enter 保存、Esc 取消）。
4. **铃声库 Bells**：内置/自定义铃声卡片（名称、类型、时长、使用情况、试听、在音箱试播）；每张卡片有「**适用于**」入口（按钮显示已用于 N 条日程）与右上角 `⋯` 菜单（适用于日程 / 本机试听 / 音箱试播 / 重命名 / 删除）——「适用于…」弹窗可搜索 + 按类型筛选日程并勾选，应用即通过 `POST /api/schedules/bulk`（`action:"bell"`）批量生效；已在用该铃声的日程锁定勾选。上传自定义音频（拖拽/选择文件，显示上传进度与错误），重命名、删除（引用中给出提示）。
5. **音箱 Speakers**：`发现音箱`（SSDP，带 loading 与结果列表，一键添加）、手动添加（IP + 端口，探测成功再保存）、每个音箱卡片（在线状态、模型、地址、位置、启用开关、单独音量、测试播放、删除、重命名）；显示「如何开启小爱 DLNA」帮助入口（文案见 docs）。
6. **日历 Calendar**：默认每天响铃，页面只管理「停铃日」——顶部「响铃规则」卡片显示今天/明天是否响铃与条数，并提供一键「停铃 / 恢复响铃」；月历点日期可设为「正常响铃 / 停铃」+ 可选名称；「停铃日」列表可逐个「恢复响铃」。不再展示学期起止、调休上班、自定义覆盖（这些旧数据仍兼容执行）。
7. **日志 Logs**：按时间倒序列出（类型、结果色标、详情、来源），筛选（全部/打铃/错误），清空。
8. **设置 Settings**：学校名、默认音量、静音、模拟模式、本机兜底（含「测试本机出声」按钮，走 `POST /api/play`，无音箱时由服务端本机声卡兜底；与浏览器「本机试听」不是一回事）、自动发现、优先 mp3、外观主题（浅色/深色/跟随系统）、PIN 设置/取消、备份导出（下载 JSON）、导入（选择 JSON）、关于（版本/服务器信息）；显示服务器时间与局域网地址，方便手机输入。
9. **喊话与直播 Talk**：手机麦克风 / 摄像头 → 服务器 WebSocket 转发 → 电脑常驻接收端（`/player.html`，打开即自动连接、自动开声，直播自动全屏）。页面分三块卡片：① 电脑接收端（在线台数、`listenersReady` 自动播放状态、HTTPS 状态、「打开接收端窗口」调试入口、装自启提示）；② 手机喊话（开始/停止说话、电平条、计时、已发送帧数、被占用 / 接收端不在线 / 自动播放被拦截的提示）；③ 手机摄像头直播（复制直播地址 `https://<IP>:8443/camera.html`、直播状态、观看端数量、开播/停止步骤）。非 HTTPS 页面显示「改用 https://IP:8443」的操作提示；同一时间仅一台手机说话、一台手机直播。
10. **联动**：SSE 保持连接；断线显示「同步中…」并自动重连；收到 state 全量刷新渲染；操作后局部 loading 直至快照返回；本地时钟每秒刷新倒计时（用 `runtime.nowMs - Date.now()` 偏移）。

### 10.3 前端约定

- 所有网络请求封装在 `apiFetch`：自动带 `X-Token`，401 → 清 token 显示登录页；错误统一 Toast。
- 客户端 id：`localStorage["tm_clientId"]`（`c-` + 随机），platform 由 UA 判断（显示 Windows/Android/iOS/其他）。
- 端点与数据结构严格按 §7；不要在客户端自行计算日历/下次铃声（用 `runtime`）。
- 页面状态管理简单可靠：单一 `state` 全局对象 + 渲染函数；避免复杂框架。
- 外观主题：存储在 `localStorage["timemane-theme"]`（`light` / `dark` / `auto`，默认 `light`），仅对本设备生效；`index.html` 内联脚本需在样式表之前应用一次，避免首屏闪色；顶栏与「设置 → 外观」都能切换。
- 快捷调节：顶栏音量面板常驻（点击展开，点外部 / Esc 关闭，重渲染后保持展开）；作息表行内快捷入口复用 `openPopover` 浮层；浮层 `z-index` 必须低于模态框；试听统一走 `auditionBell(bell, { volume })`，按「日程音量 → 全局音量」播放；音量 `null` 语义 = 跟随全局。
- 实时喊话 / 直播：采集用 `getUserMedia` + AudioWorklet（回退 ScriptProcessor），发送 16kHz/16bit 单声道 30ms PCM；播放端用 WebAudio 按 120ms 抖动缓冲排程播放（`src` 端 `public/js/talk-client.js`）；离开页面（hash 变化/pagehide）必须停止麦克风、关闭 WS、释放 Wake Lock；页面重渲染不得中断正在进行的说话（状态放模块级）。接收端 `public/js/receiver.js` 同时连 `play`/`view` 两条通道，自动开声并上报 `audio-state`，直播用 `MediaSource` 播放 WebM 分片，开始自动全屏、停止自动收起；手机直播页 `public/js/camera-page.js` 用 `MediaRecorder` 300ms 分片，切到后台/离开页面必须停止直播并释放摄像头。开机自启的接收端用 `127.0.0.1` 连 `play/view` 免 token。
- 铃声库：「适用于…」弹窗只能**新增**使用该铃声的日程（已在用的锁定，取消请到作息表换铃），应用走 `POST /api/schedules/bulk` `{action:"bell", ids, bellId}`；卡片 `⋯` 菜单复用 `openPopover`。
- 只用电脑打铃：`tools\autostart.bat` 在用户「启动」文件夹写入 `TimeMane 校园铃声中控台.lnk`（目标 `wscript.exe` + `tools\start-hidden.vbs`，静默后台启动，日志写 `data\server.log`）；不得使用「不管用户是否登录」的计划任务来跑本机声卡（Session 0 无音频）。`tools\doctor.bat` 只读体检（服务器/自启/自动登录/睡眠/声卡/配置/日志），不得修改系统设置；关闭睡眠由 `tools\fix-sleep.bat` 在用户确认 UAC 后执行 `powercfg`。
- 单文件 EXE：`tools\launcher\TimeMane.cs`（WinForms，C# 5 语法、零外部依赖）首次运行把内嵌 zip（`src/public/assets/docs/tools` + 内置 `node.exe`）解压到 `%LOCALAPPDATA%\TimeMane\app`（可用 `TIMEMANE_HOME` 改位置），然后经 `tools\start-hidden.vbs` 后台启动、健康检查通过后打开浏览器，并把 `--silent/--stop/--status/--doctor/--autostart/--autostart-off/--import-data` 转发给原脚本；启动器日志写 `%LOCALAPPDATA%\TimeMane\launcher.log`。`tools\start-hidden.vbs`、`tools\autostart.ps1`、`tools\doctor.ps1` 必须优先使用 `<root>\node\node.exe` 内置运行时，没有才回退系统 `node`。打包由 `tools\build-exe.ps1` 用 Windows 自带 csc.exe（.NET Framework 4.x，`System.IO.Compression(.FileSystem)` + WinForms）完成，产物 `dist\TimeMane.exe` 不入库。手机端不提供 APK，统一走 PWA（manifest + 添加到主屏幕）。
- 代码注释用中文。

## 11. 文档（`README.md` + `docs/`）要求

必须覆盖且**内容真实可执行**：

1. **README**：项目简介、功能截图占位/ASCII 架构图、30 秒快速开始（Windows）、Windows 与 Android 使用方式、目录说明、安全与备份、常见问题索引。
2. `docs/xiaoai-dlna.md`：小爱音箱 DLNA 原理与开启步骤（小爱音箱 App → 我的 → DLNA 音乐播放）、**支持型号列表**（小米AI音箱、小爱音箱、小爱音箱Pro 老款 LX06、小爱音箱 Art、小爱音箱 HD；2025 新款 Xiaomi 智能音箱 Pro 已取消 DLNA）、不支持 DLNA 时的替代方案（换支持型号/小米妙播/蓝牙/3.5mm/云端中转类工具）、发现失败排查（同一 WiFi、AP 隔离、组播被禁、手动填 IP、端口 9999）。
3. `docs/android.md`：手机浏览器访问、添加到主屏幕（PWA）、Termux 上运行服务器（可选）、常见问题。
4. `docs/windows-deploy.md`：Node 安装、双击 `start-windows.bat`、Windows 防火墙放行 8787 与 SSDP（UDP 1900 出站）、开机自启（任务计划程序 / shell:startup 快捷方式）、局域网固定 IP 建议。
5. `docs/faq.md`：无声音、找不到音箱、倒计时不动、日志解读、数据备份恢复、修改端口（`PORT` 环境变量）。
6. `docs/api.md`：接口简表（可直接引用本契约 §7）。
7. `docs/usage.md`：老师视角使用手册：10 分钟上线、首次配置（设置/PIN/音箱/作息表模板/停铃日）、演练验收、日常操作、按场景查操作、定期检查清单与常见坑。
8. `docs/xiaomi-tts.md`：小爱云端语音播报（可选通道）：适用型号、账号凭据准备、启用步骤、限制与排错。
9. `docs/phone-talk.md`：实时喊话：原理与限制、HTTPS 证书生成（`tools/make-cert.bat`）、常驻接收端（`tools\receiver-autostart.bat` / `receiver-start.bat` / `receiver-stop.bat` / `receiver-autostart-remove.bat`）、手机访问、延迟/音质、排错表与安全说明。
10. `docs/live.md`：摄像头直播 + 电脑常驻接收端：原理（MediaRecorder → WebSocket → MediaSource）、电脑一次性安装开机自启与浏览器要求、手机开播步骤、画质/声音/流量、延迟、全屏与停止、常见问题、安全限制。
11. `docs/pc-only.md`：只用电脑打铃：方案对比（电脑声卡 / DLNA 音箱 / 小爱云端播报 / 闲置手机 / 蓝牙）、接线、防睡眠（`tools\fix-sleep.bat`）、开机自启与自动登录（`tools\autostart.bat`）、`tools\doctor.bat` 体检项目与「失效」排查表、维护命令。
12. `docs/exe.md`：单文件 EXE：使用（双击/首次导入配置/放对目录）、命令表（`--silent/--stop/--status/--doctor/--autostart/--autostart-off/--import-data`）、数据位置与备份迁移、更新卸载、自己构建（`tools\build-exe.ps1`）、为什么没有 APK（PWA 说明）、常见问题（双击没反应/首次慢/端口/换目录）。
13. `docs/remote-access.md`：远程访问（外网控制，可选）：为什么用/安全前提（必须先设 PIN、默认关闭、用完停止）、方案对比（固定域名/快速隧道/Tailscale/端口映射）、Cloudflare 固定域名完整步骤、快速隧道、手机使用、停止与彻底删除、故障排查表、安全清单、隐私说明（TLS 在 Cloudflare 边缘终结）。

文档中链接真实可信（可引用小米官方帮助页等），命令与文件名必须和仓库一致。`.bat`/`.sh` 要能用（UTF-8、检测 node、提示地址）。

## 12. 验收与自测

- `node --test`（或 `npm test`）全部通过。
- `node src/server.js` 启动无报错，`curl http://127.0.0.1:8787/api/health` 返回 ok。
- 集成测试（backend）：启动临时端口 + 临时 DATA_DIR，覆盖：health、state、CRUD 日程、bulk shift/bell/volume、模板、上传铃声、日志、备份、PIN 登录流程（错误/正确 token）、SSE 至少收到 hello 与一次 state。
- 实时喊话集成测试：Node 内置 WebSocket 客户端模拟 talk/play，覆盖二进制音频转发、presence 状态、TALKER_BUSY、同 clientId 重连替换、PIN 开启后未授权 401 / 带 token 可连。
- 摄像头直播契约：模拟 camera/view，覆盖 WebM 分片转发、LIVE_BUSY、直播中途加入补发 `live-init`、`audio-state` 上报同步到状态接口；本机回环 `play/view` 免 token（由集成测试/手工验证）。
- HTTPS：`tools/make-cert.ps1` 生成的证书（`data/certs/server.pfx`）能在 8443 端口启动 `https` 与 `wss`；无证书时服务照常启动且 `httpsReady=false`。
- 只用电脑打铃：`tools\autostart.ps1`（安装/卸载/状态/停止）在 Windows PowerShell 5.1 下可运行，快捷方式指向 `tools\start-hidden.vbs`；`tools\doctor.ps1` 只读输出体检结果且不修改系统设置；`tools\fix-sleep.bat` 通过 UAC 自提权执行 `powercfg`。
- 单文件 EXE：`tools\build-exe.ps1` 构建成功产出 `dist\TimeMane.exe`；`TimeMane.exe --silent` 能首次解压并启动（`/api/health` 返回 `name=timemane` 与当前版本）、`--stop` 能停止、`--import-data <dir>` 能导入原 `data`；内置 `node\node.exe` 被 `start-hidden.vbs` 优先使用；启动器源码在 Windows 自带 csc（.NET Framework 4.x）下编译通过。
- 远程访问：未启用 PIN 时 `POST /api/tunnel/start` 返回 `409 PIN_REQUIRED`；未安装 cloudflared 时返回 `409 CLOUDFLARED_MISSING`；`GET /api/tunnel` 不返回 token 明文且 `logTail` 中 token 为 `***`；隧道不随服务器启动自动开启。真实快速隧道需从公网访问 `/api/health` 验证（PIN 登录后），固定域名由 lead 用真实 token 验证。
- 调度器单测（lead）：停铃日、日程 `days` 匹配（含周末每天响铃）、旧 kind 兼容、`skip`/`extra`、fired 去重、宽限补播、next 跨天、时区本地时间正确。
- 前端：Chrome 无报错打开（控制台 error 为空），主要流程手工可用；`/manifest.webmanifest` 与 `/sw.js` 可访问；移动端 375px 无横向滚动。
- 所有 Agent 完成后在报告里列出：改动文件、运行过的命令与结果、未解决风险、给 lead 的集成注意事项。

## 13. 协作规则

- 只写自己名下的文件；共享的核心模块（`src/core/*`）由 lead 维护，**不要修改**，需要变更写进报告。
- 不要 `npm install`、不要改 `package.json`（lead 维护；需要脚本请报告）。
- 不需要 git commit（lead 统一提交）。
- 自测通过后再交付；交付报告要简洁、可核对（命令 + 结果摘要）。
- 发现契约矛盾或缺失：按最合理的方式实现，并在报告「偏差」一节列明，禁止静默偏离。
