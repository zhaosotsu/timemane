# 打包成 EXE（单文件双击即用） / 为什么没有 APK

## 一、一句话结论

| 你想要 | 现在的情况 |
| --- | --- |
| Windows 上一个 **exe**，双击就能打铃 | ✅ 支持。`dist\TimeMane.exe`（约 41 MB，内置 Node.js 运行时，**不用装 Node**）。构建方法见本文第四节 |
| Android 上一个 **apk** | ⛔ 不做 APK。中控台本来就是网页，手机上用 PWA「添加到主屏幕」即可获得桌面图标；没有 APK 也能用，原因见第五节 |

---

## 二、EXE 怎么用（普通老师版）

1. **放对位置**：把 `TimeMane.exe` 放到桌面或一个普通文件夹（例如 `C:\Users\你\TimeMane`）。
   > 不要放到 `C:\Windows`、`Program Files` 这类需要管理员权限的目录；也不要放在被安全策略限制的目录（见第六节「双击没反应」）。
2. **双击运行**：第一次会先显示「正在准备运行文件」（约 10~30 秒），把程序解压到
   `%LOCALAPPDATA%\TimeMane\app`，然后自动：
   - 在后台启动中控服务器（**没有黑窗口**）；
   - 用默认浏览器打开中控台 <http://127.0.0.1/>（或 8787 端口）。
3. **之后每次双击**：程序已经解压过，1~2 秒就直接打开中控台；服务器已经在跑时只打开网页，不会重复启动。
4. **关掉浏览器不影响打铃**，服务器在后台继续跑；要停就双击同目录的 `TimeMane.exe --stop`（见下表）。

### 常用参数

在 exe 所在文件夹「按住 Shift → 右键 → 在此处打开 PowerShell 窗口」后执行：

| 命令 | 作用 |
| --- | --- |
| `.\TimeMane.exe` | 启动（已启动则只打开浏览器） |
| `.\TimeMane.exe --silent` | 只后台启动，不打开浏览器（开机自启就用这个） |
| `.\TimeMane.exe --stop` | 停止后台服务器 |
| `.\TimeMane.exe --status` | 查看服务器与开机自启状态 |
| `.\TimeMane.exe --doctor` | 一键体检：睡眠、声卡、自启、配置、日志（等价于 `tools\doctor.bat`） |
| `.\TimeMane.exe --autostart` | 安装开机自启（登录时静默启动） |
| `.\TimeMane.exe --autostart-off` | 卸载开机自启 |
| `.\TimeMane.exe --import-data "原项目\data"` | **首次启动时**导入原来的配置（作息表、铃声库、上传的音频、证书） |
| `.\TimeMane.exe --help` | 参数说明 |

> 第一次双击时如果没有配置，程序会问你要不要导入原有配置：选择原项目的 `data` 文件夹即可；点取消则使用默认配置。

### 数据在哪、怎么备份

- 配置、日志、上传的铃声都在：`%LOCALAPPDATA%\TimeMane\app\data\`
  - `state.json`：作息表 / 铃声库 / 设置 / 日志
  - `bells\uploads\`：自己上传的铃声
  - `certs\`：手机喊话用的 HTTPS 证书（如果生成过）
- 备份：停服后把整个 `data` 文件夹拷走即可；换电脑时把 `data` 放到新机器的同一位置，或用 `--import-data`。
- 启动器自己的日志：`%LOCALAPPDATA%\TimeMane\launcher.log`（排查「双击没反应」先看它）。

### 更新、卸载

- **更新**：用新版本 `TimeMane.exe` 覆盖旧文件，双击一次即可；程序自动解压新版本，**原来的 `data` 不会被删**。
- **卸载**：`.\TimeMane.exe --stop` → 删除 `%LOCALAPPDATA%\TimeMane` 文件夹 → 删除快捷方式 / 自启（先 `--autostart-off`）。

---

## 三、EXE 与项目文件夹版的关系

| | 项目文件夹 + `start-windows.bat` | `TimeMane.exe` 单文件 |
| --- | --- | --- |
| 需要装 Node.js | 需要（20+） | **不需要**（内置运行时） |
| 界面 | 有黑窗口，关窗口=停服 | 无黑窗口，后台运行 |
| 数据位置 | 项目目录 `data/` | `%LOCALAPPDATA%\TimeMane\app\data` |
| 适合 | 维护者改代码、排查 | 只负责打铃的老师、换电脑部署 |

两者**不要同时当正式服务器用**：数据是分开的两份，同时跑还会抢 8787 端口。切换时：
1. 旧版 `--stop`（或关掉 `start-windows.bat` 窗口）；
2. 卸载旧版自启（`tools\autostart-remove.bat`）；
3. 双击新 exe，首次启动选择旧 `data` 导入；
4. `.\TimeMane.exe --autostart` 重新装自启。

---

## 四、自己构建（维护者）

前置：Windows 10/11、装有 Node.js 20+（用于把运行时打进 exe）、Windows 自带 .NET Framework 4.x 的 `csc.exe`。**不需要 npm / 不需要联网 / 不需要 Android SDK**。

```powershell
# 在项目根目录执行；默认输出 dist\TimeMane.exe
powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-exe.ps1

# 输出到指定目录（例如桌面、用户目录）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-exe.ps1 -OutDir "C:\Users\你\TimeMane"
```

构建过程：
1. 把 `src / public / assets / docs / tools` + `package.json` + 内置 `node.exe` 打成 zip；
2. 用 csc 编译 `tools\launcher\TimeMane.cs`（WinForms 启动器：自解压 + 健康检查 + 打开浏览器 + 转发维护命令），把 zip 作为内嵌资源；
3. 生成多尺寸图标（`public\icons\icon-512.png` → 16/24/32/48/64/128/256）；
4. 输出 `TimeMane.exe` + `使用说明.txt`，打印 SHA256。

产物约 41 MB（其中 Node.js 运行时压缩后约占 97%）。源码在 `tools\launcher\TimeMane.cs`，构建脚本是 `tools\build-exe.ps1`。

---

## 五、为什么没有 APK

中控台是「服务器 + 浏览器」的局域网网页应用，**手机端只是遥控器**：

- 手机连同一 WiFi，浏览器打开 `http://timemane.local`（或 `http://电脑IP:8787`）就是完整界面；
- 浏览器菜单 →「添加到主屏幕 / 安装应用」，桌面上会有图标、全屏打开，体验接近 App（PWA，项目已内置 manifest 和图标）；
- 升级时手机不用重装，刷新网页即可。

做真正的 APK 只有两种方式，都不划算：

1. **WebView 壳**：APK 里只放一个浏览器控件，本质还是打开同一个网址，效果和「添加到主屏幕」一样，但多出签名、渠道、更新、安装授权等维护成本；
2. **手机本地跑服务器**（Termux）：打铃需要手机 24 小时亮屏/常驻，还会和电脑抢数据，不如让电脑当服务器。

如果以后确实需要 APK（例如要后台常驻通知、开机自启），需要在一台装了 Android SDK / JDK 的机器上用 Gradle 构建一个 WebView 壳，并且它仍然要求电脑上的服务器开着——属于可选扩展，不在本版本范围内。

---

## 六、常见问题

**Q1：双击没反应 / 一闪而过？**
- 先看 `%LOCALAPPDATA%\TimeMane\launcher.log` 最后几行，里面有具体原因；
- 关闭杀毒软件的「阻止未知程序」再试（自解压程序偶尔会被误报，本项目不联网、只解压自己的文件）；
- 确认 exe 放在普通目录。如果放在被系统或安全软件标记为「低完整性」的受管目录，
  程序会没有写权限、启动即失败——复制到桌面/文档即可。

**Q2：第一次启动很慢？**
首次要把内置 Node 运行时解压出来（约 100 MB），10~30 秒属正常；之后启动 1~2 秒。

**Q3：任务管理器里有一堆 node.exe 正常吗？**
正常。`TimeMane.exe` 只是个启动器，真正干活的是解压出来的 `node.exe`。停止请用 `--stop`，不要乱杀进程。

**Q4：exe 版怎么改端口？**
先设置环境变量再运行（和项目版一致）：
```powershell
$env:PORT = '8899'; .\TimeMane.exe
```

**Q5：能不能放到 U 盘随身带？**
可以，但数据默认在 `%LOCALAPPDATA%`；想连数据一起带，设置环境变量 `TIMEMANE_HOME` 指向 U 盘目录
（`$env:TIMEMANE_HOME = 'E:\TimeMane'; .\TimeMane.exe`），这样程序和数据都在 U 盘里。

---

## 七、相关文档

- [pc-only.md](pc-only.md)：只用电脑打铃（接线、防睡眠、自启、失效排查）
- [windows-deploy.md](windows-deploy.md)：Windows 部署细节（防火墙、固定 IP、端口、自启方式）
- [android.md](android.md)：手机访问与 PWA
- [faq.md](faq.md)：常见问题
