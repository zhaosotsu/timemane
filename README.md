# TimeMane 校园铃声中控台

**让学校用一套中控台管理全楼打铃。**

TimeMane 部署在学校的 Windows 电脑上，把作息表、铃声、音箱、停铃日历和日志集中管理；到点后由服务器通过局域网 DLNA 把铃声推送到各楼层的小爱音箱。电脑和 Android 手机在同一个 WiFi 下打开网页就能操作，两端实时同步，不需要装 App、不需要数据库；默认在校园局域网内使用，不依赖互联网，需要时可选开启「远程访问」，用手机流量也能打开中控台。另外还支持**手机实时喊话**和**手机摄像头直播**：手机当话筒/摄像头，电脑上的常驻接收端自动出声、自动全屏。

> **一句话理解**：一台 Windows 电脑当「大脑」，手机当「遥控器」，小爱音箱当「喇叭」，路由器把它们连在一起。

---

## 一、核心功能

| 功能 | 说明 |
| --- | --- |
| 📅 作息表 | 按星期设置每天的打铃时间（默认每天，含周末），支持「小学 / 初中 / 高中」模板一键生成；行内快速改时间 / 换铃声 / 调音量，勾选后可批量启停、批量换铃声、批量设音量、整体平移 |
| 🧩 按节次生成整份作息 | 按起床、早读、上午/下午节数、每节时长、课间、大课间、午休、课外活动、放学、晚自习、熄灯等参数，一键生成一整天的完整作息；实时预览 + 警告提示，可「追加」或「替换」，参数会记住供下次使用。默认参数生成 29 个时间点、0 条提示（即本校现行作息），见 [docs/timetable.md](docs/timetable.md) |
| 🕑 正式铃 | 每条「上课」日程响后，自动再响一次独立音效的「正式铃」（默认 2 分钟后，可设 1–15 分钟）；可换铃声、设音量，作息表无需手动添加，也可**按日程单独开关/换铃/改延后**（如只有上午几节课响）；与其它日程撞时间/超出当天会自动跳过并提示，见 [docs/timetable.md](docs/timetable.md) |
| 🎚️ 快捷调节 | 顶栏常驻音量面板（全局音量 + 快捷档位 + 全局静音 + 各音箱音量），任何页面随手可调；试听按该日程/全局音量播放 |
| 🎙️ 实时喊话 | 手机当麦克风、电脑当喇叭：同一 WiFi 内实时传声（延迟约 0.1–0.4 秒），适合临时通知、广播找人；走服务器电脑声卡，不经过小爱音箱。电脑上装一次「接收端」开机自启后自动出声，**不用每次点开小窗**；需要 HTTPS（自动生成证书），见 [docs/phone-talk.md](docs/phone-talk.md) |
| 📹 摄像头直播 | 手机当摄像头 + 话筒，实时画面和声音传到接音箱的电脑：手机打开 `/camera.html` 开播，电脑接收端**自动全屏播放**、停止后自动收起；可切前后摄像头（直播中也能切）、选画质（流畅 360p / 标准 480p / 高清 720p）、开关声音；预览可点全屏、手机旋转自动适配；电脑接收端掉线 15 秒会自动停止直播；不录像、不落盘，延迟约 0.5–2 秒，同一时间 1 台手机直播，见 [docs/live.md](docs/live.md) |
| 🔔 铃声库 | 自带内置铃声（上课铃、下课铃、预备铃等），也可上传自己的 mp3 / wav / m4a / ogg / flac（≤ 20 MB）；每张卡片有「**适用于**」——勾选哪些日程用这个铃声，一次批量换好，不用逐条改 |
| 📢 多音箱管理 | 自动发现局域网内支持 DLNA 的小爱音箱，手动填 IP 也能添加；每个音箱可单独启用、调音量、测试播放 |
| 🗓️ 停铃日（日历） | **默认每天都会响铃（含周末）**；把节假日、考试占用等日期设为「停铃日」，那天完全不响，第二天自动恢复。日历页支持一键停今天/明天、月历点选、停铃日列表逐个恢复 |
| 🔄 实时同步 | Windows 和 Android 通过 SSE 长连接实时联动，改一处全部端立即刷新，倒计时以服务器时间为准 |
| 🔇 全局静音 / 模拟 | 静音：到点记录日志但不发声；模拟模式：完全不发包，只走流程，适合演示和排错 |
| 🖥️ 本机声卡打铃 | 没有可用音箱时，到点直接用服务器电脑的声卡出声（`localFallback`）——只用一台电脑也能可靠打铃；配套 `tools\autostart.bat` 开机自启、`tools\doctor.bat` 一键体检、`tools\fix-sleep.bat` 关闭自动睡眠、`tools\night-mode.bat` 夜间自动休眠/早晨唤醒，见 [docs/pc-only.md](docs/pc-only.md) |
| 📦 单文件 EXE | 不想装 Node、不想看黑窗口？可构建成 **41 MB 的 `TimeMane.exe`**（内置 Node.js 运行时）：双击启动、自动解压、首次可导入原配置，维护命令 `--stop / --status / --doctor / --autostart` 全在 exe 里，见 [docs/exe.md](docs/exe.md) |
| 🌐 好记地址 | 内置 mDNS 广播，同一 WiFi 下用 **<http://timemane.local>** 打开（Windows 与 Android 12+ 原生支持，免记 IP、免改 hosts/DNS；也可回到 IP 地址） |
| 🛰️ 远程访问（可选） | 内置 Cloudflare Tunnel 管理：老师不在学校时，手机用移动流量也能打开中控台（**必须先启用 PIN**，默认关闭、手动开启、用完可停）；支持固定域名（`https://bell.example.com`）与快速隧道两种模式，见 [docs/remote-access.md](docs/remote-access.md) |
| 🎨 外观主题 | 默认浅色，可一键切换深色或跟随系统（顶栏太阳/月亮按钮、设置 → 外观），切换带平滑动效；手机、电脑可各自设置 |
| 🗣️ 小爱语音播报（可选） | 不支持 DLNA 的小爱音箱，可通过小米云端在打铃时**朗读日程名**（需联网，默认关闭），见 [docs/xiaomi-tts.md](docs/xiaomi-tts.md) |
| 🤖 AI 调整课表 | 用一句中文改作息（顺延、改成每天/工作日响铃、停铃与恢复、换铃、改时长、开关正式铃等）：可接 DeepSeek 等 OpenAI 兼容接口，也可零配置用**本地规则**（不联网、免费）；解析后先看变更预览再应用，可撤销一次，见 [docs/ai.md](docs/ai.md) |
| 🔐 PIN 保护 | 可选设置 4–8 位数字 PIN，防止学生误改作息表；开启后打开中控台就需要输入 PIN（查看与修改都受保护）；未设置时全部开放 |
| 💾 备份恢复 | 设置页一键导出 / 导入 JSON，数据全部在本机 `data/` 目录，可整体拷贝迁移 |

> **提示**：打铃、作息表、音箱等核心功能全部在局域网内运行，**不依赖互联网**；标注「需联网」的附加功能（小爱语音播报、AI 大模型解析）在断网时自动降级或不可用，不影响打铃。AI 不启用大模型时用本地规则，同样不联网。「远程访问」是可选的外网通道（需 Cloudflare 账号/域名），默认关闭，不开启时完全局域网运行。

---

## 界面预览

> 默认是明亮的**浅色主题**；顶栏太阳/月亮按钮或「设置 → 外观」可切换深色 / 跟随系统。以下截图为深色主题。

总览页：服务器时间、下一条铃声倒计时、今日时间轴、快捷打铃与音箱状态一目了然。

![总览页](docs/images/dashboard.png)

| 作息表 | 音箱管理 |
| --- | --- |
| ![作息表](docs/images/schedules.png) | ![音箱管理](docs/images/speakers.png) |

| 铃声库 | 停铃日历 |
| --- | --- |
| ![铃声库](docs/images/bells.png) | ![停铃日历](docs/images/calendar.png) |

快捷调节：顶栏常驻音量面板（任何页面可调全局音量、静音、各音箱音量）；作息表点铃声即可换铃并试听。

| 顶栏音量面板 | 作息表快速换铃声 |
| --- | --- |
| ![顶栏音量面板](docs/images/volume-panel.png) | ![作息表快速换铃声](docs/images/schedules-quick.png) |

反方向改更快：在铃声库点「适用于」，勾选要用这个铃声的日程，一次应用即可批量换铃（按类型筛选 + 搜索，已在用的日程自动锁定）。

![铃声库「适用于」](docs/images/bells-apply.png)

实时喊话与摄像头直播：手机当话筒 / 摄像头，电脑上的**接收端常驻**——喊话自动出声、直播自动全屏，不用每次点开小窗。

| 喊话页 | 电脑接收端 | 手机摄像头直播 |
| --- | --- | --- |
| ![喊话页](docs/images/talk.png) | ![电脑接收端](docs/images/player.png) | ![手机摄像头直播](docs/images/camera.png) |

手机端（Android 浏览器，可添加到主屏幕）：

<p align="center"><img src="docs/images/mobile.png" width="300" alt="手机端总览"></p>

---

## 二、整体架构

```
路由器 / 同一 WiFi（默认纯局域网，不依赖互联网）
│
├─ Windows 电脑（服务器，常开）
│    node src/server.js         → 监听 0.0.0.0:8787
│    data/state.json            → 唯一数据源（作息表/铃声/音箱/日志）
│    assets/bells/              → 内置铃声
│    data/bells/uploads/        → 上传的铃声
│
├─ Android 手机（随身中控台）
│    浏览器打开 http://192.168.1.100:8787
│    「添加到主屏幕」后可当 App 用
│    ⇅ HTTP + SSE 实时同步（服务器为唯一权威）
│
└─ 小爱音箱（教学楼 A、B……）
     服务器通过 DLNA/UPnP 把「音频 URL」推给音箱，
     音箱自己来服务器拉流播放（不是服务器把声音推过去）
```

**关键点**：

- 服务器绑定的端口默认是 **8787**，可通过环境变量 `PORT` 修改。
- 手机访问必须用**服务器的局域网 IP**（不是 `127.0.0.1`），启动脚本会直接打印出来。
- 服务器只负责「告诉音箱播哪个地址」，音频流由音箱从服务器拉取，因此音箱必须能访问到服务器的 8787 端口。
- 小爱音箱需要先在小爱音箱 App 里打开 **DLNA 音乐播放**，详见 [docs/xiaoai-dlna.md](docs/xiaoai-dlna.md)。
- **可选外网访问**：在「设置 → 远程访问（外网控制）」手动开启 Cloudflare 隧道后，手机用流量访问 `https://bell.example.com`；默认关闭，需先启用 PIN，用完停止，详见 [docs/remote-access.md](docs/remote-access.md)。

---

## 三、30 秒快速开始（Windows）

> 前置条件：Windows 10/11 电脑一台（建议常开、接网线或稳定 WiFi）、Node.js 20 或更高版本、支持 DLNA 的小爱音箱。详细步骤见 [docs/windows-deploy.md](docs/windows-deploy.md)。

> ✨ **不想装 Node.js？** 可以直接用单文件版 **`TimeMane.exe`**（内置 Node.js 运行时，双击就能用，不需要命令行），见 [docs/exe.md](docs/exe.md)。下面 7 步是「项目文件夹版」的流程。

1. **装 Node.js（只需一次）**：打开 <https://nodejs.org/zh-cn> 下载 LTS 版本，一路「下一步」安装完即可。
2. **启动服务器**：双击项目目录里的 **`start-windows.bat`**。窗口会显示本机地址、局域网（手机）访问地址和音箱数量，**不要关掉这个黑窗口**。
3. **电脑打开中控台**：浏览器访问 <http://127.0.0.1:8787>。
4. **手机打开中控台**：手机连**同一个 WiFi**，浏览器访问批处理窗口里打印的「手机访问」地址，例如 `http://192.168.1.100:8787`。
5. **开启音箱 DLNA**：手机打开「小爱音箱」App → **我的** → **DLNA 音乐播放**，打开开关（App 版本不同，菜单位置可能略有差异，以 App 实际为准）。
6. **发现音箱**：中控台「音箱」页 →「发现音箱」→ 添加；点「测试播放」听到声音即成功。
7. **建第一条日程**：中控台「作息表」→「新增日程」→ 打铃时间填 `08:00`、选星期、选铃声，保存。到点自动打铃，日志页可查结果。

> **完整操作手册**：从学校信息、PIN、音箱、作息表模板到停铃日的逐步操作，见 [docs/usage.md](docs/usage.md)，第一次使用建议对照操作。

> **提示**：如果第一次只想确认流程，可在「设置」里打开 **模拟模式**（`dryRun`），这样到点只记日志、不真正发声，适合先跑一遍验证作息表。

> **想用手机喊话 / 摄像头直播？** 先在电脑上双击 **`tools\receiver-autostart.bat`** 装一次「电脑接收端」开机自启（Chrome/Edge 全屏窗口，启动后自动最小化），之后手机用 `https://<电脑IP>:8443` 打开喊话页或直播页：喊话自动出声，直播自动全屏。详见 [docs/phone-talk.md](docs/phone-talk.md)、[docs/live.md](docs/live.md)。

---

## 四、Windows 与 Android 使用入口

### Windows（服务器 + 主中控台）

- **启动**：双击 `start-windows.bat`（等价于命令行 `node src/server.js`）；或双击 `TimeMane.exe`（单文件版，内置运行时，见 [docs/exe.md](docs/exe.md)）。
- **访问**：<http://127.0.0.1:8787>；同一 WiFi 的其他电脑/手机用 **<http://timemane.local>**（默认同时监听 80 端口，免写端口号）。
- **保持运行**：电脑不能休眠 / 关机；建议设置开机自启，见 [docs/windows-deploy.md](docs/windows-deploy.md)。
- **手机喊话 / 摄像头直播（可选）**：双击 `tools\receiver-autostart.bat` 装一次「电脑接收端」开机自启；手机用 `https://<电脑IP>:8443` 打开「喊话」页或直播页（`/camera.html`）。接收端常驻后台，喊话自动出声、直播自动全屏，见 [docs/phone-talk.md](docs/phone-talk.md)、[docs/live.md](docs/live.md)。
- **防火墙**：首次启动时允许 Node.js 通过防火墙；否则手机和小爱音箱都连不上，见 [docs/windows-deploy.md](docs/windows-deploy.md) 的防火墙章节。

### Android（随身中控台 / PWA）

- 手机连**同一个 WiFi**，浏览器打开 `http://timemane.local`（Android 12+；打不开就用 `http://<电脑局域网IP>:8787`）。
- 浏览器菜单 →「添加到主屏幕 / 安装应用」，即可像 App 一样从桌面打开。
- 详细步骤（Chrome / Edge / 小米浏览器）、PWA 能力边界、Termux 运行服务器见 [docs/android.md](docs/android.md)。

> **注意**：手机端只是「遥控器」，**服务器电脑必须开着**才能打铃、才能同步数据；手机不能脱离服务器单独工作。

---

## 五、目录结构

```
timemane/
├─ README.md                  ← 本文件
├─ CONTRACT.md                开发契约（接口/数据模型，维护者看）
├─ package.json               项目配置（零第三方运行时依赖）
├─ start-windows.bat          Windows 一键启动
├─ start.sh                   macOS / Linux / Termux 启动
├─ dist/                      打包产物：TimeMane.exe（构建后生成，不入库）
├─ assets/bells/              内置铃声（.wav + .mp3）与 manifest.json
├─ data/                      运行期数据（自动生成，需备份）
│  ├─ state.json              全部状态：作息表/铃声/音箱/停铃日历/日志
│  ├─ secret.txt              鉴权用的随机密钥（不要外泄）
│  └─ bells/uploads/          上传的铃声文件
├─ examples/state.sample.json 状态样例（开发/测试用）
├─ public/                    中控台网页（HTML/CSS/JS、PWA 图标）；含电脑接收端 player.html、手机摄像头直播 camera.html
├─ src/
│  ├─ server.js               服务器入口
│  ├─ api.js                  全部 HTTP 接口与打铃调度循环
│  ├─ store.js                状态读写（原子写入）
│  ├─ auth.js / sse.js / presence.js / net.js
│  ├─ mdns.js                 内置 mDNS：把 timemane.local 指向本机（可选，默认开启）
│  ├─ ws.js / talk.js         实时喊话与摄像头直播：零依赖 WebSocket 服务端 + 音视频中继（4 种角色）
│  ├─ tunnel.js               可选：远程访问（Cloudflare Tunnel 进程与配置管理，配置存 data/tunnel.json）
│  ├─ core/                   纯逻辑：状态模型、日程计算、铃声目录、作息生成与校验（timetable.js）
│  ├─ ai/                     可选：AI 调整课表（service.js 编排 / operations.js 操作与预览 / local-parser.js 本地规则）
│  ├─ player/                 播放编排、SSDP 发现、DLNA、本机播放
│  └─ xiaomi/                 可选：小爱云端语音播报（云接口签名、TTS 编排）
├─ test/                      node:test 单元/集成测试
├─ tools/                     构建/运维工具：铃声/图标构建、冒烟测试、截图、小米账号导入、HTTPS 证书、开机自启（autostart.bat）、电脑接收端（receiver-autostart/start/stop/autostart-remove.bat + receiver.ps1）、电脑体检（doctor.bat）、关睡眠（fix-sleep.bat）、夜间免打扰（night-mode.bat：晚上休眠/早晨唤醒）、单文件 EXE 打包（build-exe.ps1 + launcher/）
└─ docs/                      细分文档
   ├─ usage.md                使用手册：首次配置、日常操作、场景速查
   ├─ timetable.md            作息表进阶：正式铃、按节次生成整份作息、校验
   ├─ ai.md                   AI 调整课表：大模型/本地规则、配置、示例、隐私与撤销
   ├─ remote-access.md        远程访问（外网控制）：Cloudflare Tunnel 配置、安全前提、排查与隐私
   ├─ pc-only.md              只用电脑打铃：接线、防睡眠、开机自启、体检与失效排查
   ├─ exe.md                  单文件 EXE：使用、参数、数据位置、构建；为什么没有 APK（PWA 说明）
   ├─ xiaoai-dlna.md          小爱音箱 DLNA 原理、型号、排查
   ├─ xiaomi-tts.md           不支持 DLNA 时的云端语音播报（可选）
   ├─ phone-talk.md           手机实时喊话：HTTPS 证书、常驻接收端、使用与排错
   ├─ live.md                 摄像头直播 + 电脑常驻接收端：原理、开机自启、开播、画质/流量、排错
   ├─ android.md              Android / PWA / Termux
   ├─ windows-deploy.md       Windows 安装、防火墙、自启、改端口
   ├─ faq.md                  常见问题
   ├─ api.md                  HTTP 接口简表
   └─ images/                 界面截图（README 引用）
```

---

## 六、安全与备份

### 安全（默认局域网，可选远程访问）

- **默认不要做端口映射 / 公网暴露**：TimeMane 设计为局域网工具，没有为公网访问做完整防护。确需外网访问时，用内置的「**远程访问（外网控制）**」（Cloudflare Tunnel），**必须先启用 PIN**、只开子域名、用完立即停止，详见 [docs/remote-access.md](docs/remote-access.md)。
- **建议设置 PIN**：中控台「设置」→「访问安全（PIN）」设置 4–8 位数字。设置后打开中控台就要输入 PIN，手机重开也需要重新输入；忘记 PIN 的处理见 [faq.md 第 8 节](docs/faq.md)。
- **数据只在本机**：没有云端、没有第三方依赖；`data/secret.txt` 是鉴权密钥，**不要发给别人**，也不要提交到代码仓库（`.gitignore` 已忽略 `data/`）。
- **日志不含 PIN**：日志用于排错，不会打印 PIN 或密钥。
- **喊话与直播不保存**：手机麦克风/摄像头的音视频只在内存里转发到电脑接收端，不落盘、不写文件；日志只记录「开始/结束喊话（直播）」。同一时间只允许 1 台手机说话、1 台手机直播。

### 备份与恢复

- **日常备份**：中控台「设置」→「导出备份」，下载一个 JSON 文件，放到网盘/U 盘即可。
- **完整备份**：停止服务器后，把整个 `data/` 文件夹拷走（`state.json` + 上传的铃声 + `secret.txt`）。
- **恢复**：中控台「设置」→「导入备份」选择 JSON；或停服后把备份的 `data/` 覆盖回项目目录，再启动。
- **换电脑迁移**：项目版拷 `data/` 到新电脑项目目录 → 装 Node → 双击 `start-windows.bat`；exe 版把 `data/` 放到 `%LOCALAPPDATA%\TimeMane\app\data` 或首次启动用 `--import-data` 导入。若只想带作息表，用「导出备份 / 导入备份」更干净。

> **提示**：请在**全校正式使用前**做一次备份演练：导出一份、清空一条无关日程、再导入，确认恢复流程可用。

---

## 七、文档索引

| 文档 | 适合谁 | 内容 |
| --- | --- | --- |
| [docs/usage.md](docs/usage.md) | 第一次使用的老师 | 10 分钟上线、首次配置逐步操作、日常使用、按场景查操作、定期检查清单 |
| [docs/timetable.md](docs/timetable.md) | 想快速排整份作息 / 用正式铃的老师 | 正式铃规则与设置、按节次生成整份作息（参数表 + 默认 29 条对照）、校验作息表 |
| [docs/ai.md](docs/ai.md) | 想用一句话改课表的老师 | AI 与本地规则的区别、DeepSeek 等接口配置、示例指令、隐私说明、撤销与排错 |
| [docs/remote-access.md](docs/remote-access.md) | 不在学校也想用手机打铃的老师 | 远程访问是什么、必须先设 PIN、固定域名/快速隧道、Cloudflare 配置步骤、手机使用、停止与删除、故障排查、安全清单与隐私 |
| [docs/pc-only.md](docs/pc-only.md) | 小爱不能联动 / 只用电脑打铃 | 方案对比、音箱接线、防睡眠、开机自启与自动登录、夜间免打扰（自动休眠+唤醒）、`tools\doctor.bat` 体检、失效排查 |
| [docs/exe.md](docs/exe.md) | 不想装 Node / 想给别的电脑部署 | 单文件 `TimeMane.exe`：双击即用、`--stop/--status/--doctor/--autostart` 命令、首次导入配置、数据位置、自己构建；为什么没有 APK、手机用 PWA |
| [docs/xiaomi-tts.md](docs/xiaomi-tts.md) | 小爱不支持 DLNA 的老师 | 云端语音播报的账号准备、启用步骤、限制与排错 |
| [docs/phone-talk.md](docs/phone-talk.md) | 想用手机喊话的老师 | 实时喊话原理、HTTPS 证书生成、常驻接收端（开机自启/停止/卸载）、使用步骤与排错 |
| [docs/live.md](docs/live.md) | 想用手机当摄像头 / 装电脑接收端的老师 | 摄像头直播原理、电脑接收端开机自启、手机开播、画质/流量/延迟、全屏与停止、常见问题 |
| [docs/windows-deploy.md](docs/windows-deploy.md) | 电教/总务老师 | Node 安装、双击启动、防火墙（TCP 8787 / 8443、SSDP UDP 1900）、固定 IP、开机自启、数据目录、改端口 |
| [docs/android.md](docs/android.md) | 手机使用者 | 浏览器访问、添加到主屏幕、PWA 能力边界、Termux 运行服务器、常见问题 |
| [docs/xiaoai-dlna.md](docs/xiaoai-dlna.md) | 管音箱的老师 | DLNA 原理、开启步骤、支持型号表、发现失败排查、不支持 DLNA 的替代方案 |
| [docs/faq.md](docs/faq.md) | 所有人 | 无声音、找不到音箱、倒计时不动、补播、静音/模拟、上传格式、备份、忘记 PIN、日志解读、端口占用 |
| [docs/api.md](docs/api.md) | 二次开发/排错 | HTTP 接口简表、鉴权方式、音频 Range 支持、SSE 事件 |

---

## 八、常见问题速查

| 现象 | 先看这里 |
| --- | --- |
| 到点了但音箱没声音 | [faq.md 第 1 节 · 无声音](docs/faq.md) |
| 「发现音箱」找不到设备 | [faq.md 第 2 节](docs/faq.md) 和 [xiaoai-dlna.md 排查章节](docs/xiaoai-dlna.md) |
| 小爱不支持 DLNA，想让它到点出声 | [xiaoai-dlna.md · 方案 F](docs/xiaoai-dlna.md) 或 [xiaomi-tts.md](docs/xiaomi-tts.md)（语音播报，非铃声） |
| 干脆只用电脑打铃 / 到点不响、重启后不响 | [pc-only.md](docs/pc-only.md)：先跑 `tools\doctor.bat` 体检，再 `tools\autostart.bat` + `tools\fix-sleep.bat` |
| 想要一个 exe 双击就用 / 有没有 APK | [exe.md](docs/exe.md)：单文件 `TimeMane.exe`（内置 Node）、以及手机为什么用 PWA 不用 APK |
| 倒计时不动 / 手机和电脑不同步 | [faq.md 第 3 节](docs/faq.md) |
| 服务器重启后错过的铃声补播了 | [faq.md 第 4 节 · 补播](docs/faq.md)（正常行为） |
| 想只看日志不发声（演示/排错） | 设置里打开「全局静音」或「模拟模式」，见 [faq.md 第 5 节](docs/faq.md) |
| 上传音频失败 | 支持 mp3 / wav / m4a / ogg / flac，≤ 20 MB，见 [faq.md 第 6 节](docs/faq.md) |
| 正式铃和上课铃重复了 / 不想用正式铃 | [faq.md 第 17 节](docs/faq.md) 和 [timetable.md](docs/timetable.md) |
| 按节次生成后原来的自定义铃声/音量没了 | [faq.md 第 18 节](docs/faq.md) |
| AI 改作息要联网吗 / 要不要花钱 / 改了没效果 | [faq.md 第 19、20 节](docs/faq.md) 和 [ai.md](docs/ai.md) |
| 不在学校，想用手机流量打开中控台 | 设置 →「远程访问（外网控制）」，需先启用 PIN；详见 [remote-access.md](docs/remote-access.md) |
| 正式铃没响 / 个别节次没有正式铃 | [faq.md 第 21 节](docs/faq.md) |
| 想把一个铃声快速用到很多日程 | 铃声库点卡片上的「适用于」勾选日程，见 [faq.md 第 6 节](docs/faq.md) |
| 忘记 PIN 了 | [faq.md 第 8 节](docs/faq.md) |
| 启动报「端口被占用」 | [faq.md 第 10 节](docs/faq.md) |
| 换端口 / 改了端口后手机打不开 | [windows-deploy.md · 修改端口](docs/windows-deploy.md) |
| 想用 timemane.local 这种好记地址 / 打不开 | [faq.md 第 13 节](docs/faq.md) |
| 想用手机喊话（电脑出声） | 先运行 `tools\make-cert.bat` 生成 HTTPS 证书并重启，再双击 `tools\receiver-autostart.bat` 装电脑接收端自启，详见 [phone-talk.md](docs/phone-talk.md) |
| 想用手机摄像头看现场 / 电脑接收端没声音 | 见 [live.md](docs/live.md) 和 [faq.md 第 22 节](docs/faq.md)；喊话没声音看 [faq.md 第 14 节](docs/faq.md) |

---

## 九、维护者信息

- **版本**：**v1.12.2**；运行时：Node.js ≥ 20（零第三方运行时依赖，不需要 `npm install`）。
- 启动：`node src/server.js`（默认 `0.0.0.0:8787`，`DATA_DIR=./data`）。
- 实时喊话 / 摄像头直播：内置零依赖 WebSocket（`src/ws.js` + `src/talk.js`），4 种角色 `talk/play/camera/view`；手机走 HTTPS `8443`（证书用 `tools/make-cert.bat` 生成到 `data/certs/`）；`HTTPS_PORT=0` 可关闭 HTTPS 监听；电脑接收端由 `tools/receiver-autostart.bat` 装成开机自启（`receiver.ps1` 负责启动与守护，`receiver-window.ps1` 负责直播时恢复/最小化窗口）。
- 好记地址：启动时内置 mDNS 广播 `timemane.local`，并额外尝试监听 80 端口；`MDNS=0` 关闭广播，`MDNS_NAME=bell` 改名，`EXTRA_PORTS=0` 关闭 80 别名。
- 测试：`npm test`（即 `node --test`）**182 项全部通过**（自动发现 `test/` 下的测试文件）。
- 健康检查：`http://127.0.0.1:8787/api/health`。
- 接口与数据模型以 [CONTRACT.md](CONTRACT.md) 为准；接口简表见 [docs/api.md](docs/api.md)。
- 开发/调试：`npm run dev`（`node --watch src/server.js`，改代码自动重启）。

---

> **最后提醒**：打铃是学校的刚性需求。正式启用前请至少提前一天设置好作息表和停铃日，做一次「测试播放 + 到点演练」，并保留一份 `data/` 备份。遇到问题先看 [docs/faq.md](docs/faq.md)，多数问题能在 1 分钟内定位。
