// TimeMane 单文件启动器（由 tools/build-exe.ps1 编译进 dist/TimeMane.exe）
//
// 它做三件事：
//   1. 首次运行时把内嵌的程序包（src/public/assets/tools + 内置 node.exe）解压到
//      %LOCALAPPDATA%\TimeMane\app（可用环境变量 TIMEMANE_HOME 改位置）
//   2. 后台静默启动中控服务器（tools\start-hidden.vbs），等健康检查通过后打开浏览器
//   3. 把维护命令转发给原本的脚本：--stop / --status / --doctor / --autostart / --autostart-off
//
// 这样用户不需要安装 Node.js、不需要命令行，双击一个 exe 就能打铃。
// 编译要求：Windows 自带的 csc.exe（.NET Framework 4.x），见 tools/build-exe.ps1。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace TimeMane
{
    internal enum LauncherMode
    {
        Run = 0,
        Silent = 1,
        Stop = 2,
        Status = 3,
        Doctor = 4,
        Autostart = 5,
        AutostartOff = 6,
        Help = 7,
    }

    internal static class Program
    {
        private const string ProductName = "TimeMane 校园铃声中控台";
        private const string PayloadResourceName = "TimeManePayload";
        private const string AppDirName = "app";
        private const string VersionFileName = ".timemane-version";
        private const string MutexName = @"Local\TimeManeLauncher";
        private const string ShortcutName = "TimeMane 校园铃声中控台.lnk";

        [STAThread]
        private static int Main(string[] args)
        {
            Log("start args=" + string.Join(" ", args));
            AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e) { Log("UNHANDLED " + e.ExceptionObject); };
            Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e) { Log("THREAD " + e.Exception); };
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
            }
            catch
            {
                // 没有桌面会话时忽略界面初始化失败（例如服务方式运行）
            }

            LauncherMode mode;
            string importPath;
            ParseArguments(args, out mode, out importPath);

            if (mode == LauncherMode.Help)
            {
                ShowHelp();
                return 0;
            }

            string home = ResolveHome();
            string appDir = Path.Combine(home, AppDirName);
            string version = ProductVersion();
            Log("home=" + home + " version=" + version + " mode=" + mode);

            // 维护类命令：不启动服务器，直接把结果交给原来的 PowerShell 脚本
            if (mode == LauncherMode.Stop || mode == LauncherMode.Status || mode == LauncherMode.Doctor ||
                mode == LauncherMode.Autostart || mode == LauncherMode.AutostartOff)
            {
                if (!Directory.Exists(appDir))
                {
                    ShowMessage("TimeMane 还没有初始化。\n\n请先双击一次 TimeMane.exe，等浏览器打开中控台后，再使用维护功能。", MessageBoxIcon.Information);
                    return 1;
                }
                RunMaintenance(mode, appDir);
                return 0;
            }

            bool created;
            using (Mutex mutex = new Mutex(true, MutexName, out created))
            {
                if (!created)
                {
                    // 已经有一个启动器在运行，交给它处理，避免两个实例同时解压
                    return 0;
                }
                try
                {
                    Log("needsExtract=" + NeedsExtract(appDir, version));
                    if (NeedsExtract(appDir, version))
                    {
                        if (mode == LauncherMode.Silent)
                        {
                            ExtractPayload(appDir, version, null);
                        }
                        else
                        {
                            ExtractWithSplash(appDir, version);
                        }
                        Log("extracted");
                    }

                    EnsureData(importPath, appDir, mode == LauncherMode.Silent);

                    int port = EnsureServer(appDir);
                    Log("server port=" + port);
                    if (mode != LauncherMode.Silent)
                    {
                        OpenConsole(port);
                    }
                    return 0;
                }
                catch (Exception error)
                {
                    Log("ERROR " + error);
                    ShowMessage("TimeMane 启动失败：\n\n" + error.Message, MessageBoxIcon.Error);
                    return 1;
                }
                finally
                {
                    try { mutex.ReleaseMutex(); }
                    catch { }
                }
            }
        }

        // ------------------------------------------------------------------ 参数

        private static void ParseArguments(string[] args, out LauncherMode mode, out string importPath)
        {
            mode = LauncherMode.Run;
            importPath = null;
            for (int index = 0; index < args.Length; index++)
            {
                string arg = (args[index] ?? string.Empty).Trim();
                if (arg.Length == 0)
                {
                    continue;
                }
                string lower = arg.ToLowerInvariant();
                if (lower == "--silent" || lower == "/silent")
                {
                    mode = LauncherMode.Silent;
                }
                else if (lower == "--stop" || lower == "/stop")
                {
                    mode = LauncherMode.Stop;
                }
                else if (lower == "--status" || lower == "/status")
                {
                    mode = LauncherMode.Status;
                }
                else if (lower == "--doctor" || lower == "/doctor")
                {
                    mode = LauncherMode.Doctor;
                }
                else if (lower == "--autostart" || lower == "/autostart")
                {
                    mode = LauncherMode.Autostart;
                }
                else if (lower == "--autostart-off" || lower == "/autostart-off")
                {
                    mode = LauncherMode.AutostartOff;
                }
                else if (lower == "--open" || lower == "/open")
                {
                    mode = LauncherMode.Run;
                }
                else if (lower == "--help" || lower == "-h" || lower == "/?")
                {
                    mode = LauncherMode.Help;
                }
                else if (lower.StartsWith("--import-data=", StringComparison.Ordinal))
                {
                    importPath = arg.Substring("--import-data=".Length).Trim().Trim('"');
                }
                else if (lower == "--import-data" && index + 1 < args.Length)
                {
                    index++;
                    importPath = (args[index] ?? string.Empty).Trim().Trim('"');
                }
            }
        }

        // ------------------------------------------------------------------ 路径

        private static string ResolveHome()
        {
            string custom = Environment.GetEnvironmentVariable("TIMEMANE_HOME");
            if (!string.IsNullOrEmpty(custom))
            {
                return Path.GetFullPath(custom);
            }
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(local, "TimeMane");
        }

        private static string ProductVersion()
        {
            try
            {
                object[] attributes = Assembly.GetExecutingAssembly().GetCustomAttributes(typeof(AssemblyInformationalVersionAttribute), false);
                if (attributes.Length > 0)
                {
                    return ((AssemblyInformationalVersionAttribute)attributes[0]).InformationalVersion;
                }
            }
            catch
            {
                // 忽略，回退版本号
            }
            return "0.0.0";
        }

        private static bool NeedsExtract(string appDir, string version)
        {
            if (!File.Exists(Path.Combine(appDir, "src", "server.js")))
            {
                return true;
            }
            string marker = Path.Combine(appDir, VersionFileName);
            if (!File.Exists(marker))
            {
                return true;
            }
            try
            {
                return File.ReadAllText(marker, Encoding.UTF8).Trim() != version;
            }
            catch
            {
                return true;
            }
        }

        // ------------------------------------------------------------------ 解压

        private static void ExtractPayload(string appDir, string version, Action<string> progress)
        {
            Directory.CreateDirectory(appDir);
            Assembly self = Assembly.GetExecutingAssembly();
            using (Stream stream = self.GetManifestResourceStream(PayloadResourceName))
            {
                if (stream == null)
                {
                    throw new ApplicationException("程序包不完整：找不到内嵌运行文件。请重新下载 TimeMane.exe。");
                }
                using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    string root = Path.GetFullPath(appDir + Path.DirectorySeparatorChar);
                    int total = archive.Entries.Count;
                    int index = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        index++;
                        string relative = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (relative.Length == 0)
                        {
                            continue;
                        }
                        string target = Path.GetFullPath(Path.Combine(appDir, relative));
                        if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }
                        if (entry.Name.Length == 0)
                        {
                            Directory.CreateDirectory(target);
                            continue;
                        }
                        string parent = Path.GetDirectoryName(target);
                        if (!string.IsNullOrEmpty(parent))
                        {
                            Directory.CreateDirectory(parent);
                        }
                        entry.ExtractToFile(target, true);
                        if (progress != null && total > 0 && index % 40 == 0)
                        {
                            progress("正在解压运行文件… " + index + "/" + total);
                        }
                    }
                }
            }
            Directory.CreateDirectory(Path.Combine(appDir, "data"));
            Directory.CreateDirectory(Path.Combine(appDir, "data", "bells", "uploads"));
            File.WriteAllText(Path.Combine(appDir, VersionFileName), version, Encoding.UTF8);
        }

        private static void ExtractWithSplash(string appDir, string version)
        {
            Exception failure = null;
            Form form = BuildSplashForm();
            Thread worker = new Thread(delegate()
            {
                try
                {
                    ExtractPayload(appDir, version, delegate(string message) { UpdateSplash(form, message); });
                }
                catch (Exception error)
                {
                    failure = error;
                }
                finally
                {
                    CloseSplash(form);
                }
            });
            worker.IsBackground = true;
            worker.Start();
            Application.Run(form);
            if (failure != null)
            {
                throw new ApplicationException("解压运行文件失败：" + failure.Message, failure);
            }
        }

        private static Form BuildSplashForm()
        {
            Form form = new Form();
            form.Text = ProductName;
            form.FormBorderStyle = FormBorderStyle.FixedSingle;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.ControlBox = false;
            form.ShowInTaskbar = false;
            form.StartPosition = FormStartPosition.CenterScreen;
            form.ClientSize = new Size(420, 132);
            form.BackColor = Color.White;
            form.TopMost = true;

            Label title = new Label();
            title.Text = "TimeMane 校园铃声中控台";
            title.Font = new Font("Microsoft YaHei UI", 12F, FontStyle.Bold);
            title.AutoSize = false;
            title.Location = new Point(24, 20);
            title.Size = new Size(372, 26);

            Label tip = new Label();
            tip.Name = "splashTip";
            tip.Text = "正在准备运行文件（首次启动约需 10~30 秒）…";
            tip.AutoSize = false;
            tip.Location = new Point(24, 54);
            tip.Size = new Size(372, 22);

            ProgressBar bar = new ProgressBar();
            bar.Style = ProgressBarStyle.Marquee;
            bar.MarqueeAnimationSpeed = 25;
            bar.Location = new Point(24, 92);
            bar.Size = new Size(372, 12);

            form.Controls.Add(title);
            form.Controls.Add(tip);
            form.Controls.Add(bar);
            return form;
        }

        private static void UpdateSplash(Form form, string message)
        {
            try
            {
                form.BeginInvoke(new Action(delegate() { SetSplashText(form, message); }));
            }
            catch
            {
                // 窗体已关闭
            }
        }

        private static void SetSplashText(Form form, string message)
        {
            Control[] matches = form.Controls.Find("splashTip", false);
            if (matches.Length > 0)
            {
                matches[0].Text = message;
            }
        }

        private static void CloseSplash(Form form)
        {
            try
            {
                form.BeginInvoke(new Action(delegate() { form.Close(); }));
            }
            catch
            {
                // 窗体已关闭
            }
        }

        // ------------------------------------------------------------------ 数据

        private static void EnsureData(string importPath, string appDir, bool quiet)
        {
            string dataDir = Path.Combine(appDir, "data");
            Directory.CreateDirectory(dataDir);
            string statePath = Path.Combine(dataDir, "state.json");
            if (File.Exists(statePath))
            {
                if (!string.IsNullOrEmpty(importPath))
                {
                    throw new ApplicationException("已经导入过配置了（" + statePath + " 已存在），为避免覆盖，本次没有导入。");
                }
                return;
            }

            string source = null;
            if (!string.IsNullOrEmpty(importPath))
            {
                source = Path.GetFullPath(importPath);
                if (!File.Exists(Path.Combine(source, "state.json")))
                {
                    throw new ApplicationException("指定的配置目录里没有 state.json：\n" + source);
                }
            }
            else
            {
                // 首次启动：如果 exe 放在原来的项目文件夹里（旁边或上一级有 data\state.json），自动接管配置
                string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
                string[] candidates = new string[]
                {
                    Path.Combine(exeDir, "data"),
                    Path.GetFullPath(Path.Combine(exeDir, "..", "data")),
                };
                foreach (string candidate in candidates)
                {
                    if (File.Exists(Path.Combine(candidate, "state.json")))
                    {
                        source = candidate;
                        break;
                    }
                }
            }

            if (source == null)
            {
                if (quiet)
                {
                    return;
                }
                source = PromptImportSource();
            }
            if (source == null)
            {
                return;
            }
            CopyDirectory(source, dataDir);
        }

        /// <summary>
        /// 首次启动时询问是否导入原有配置（选原来的 data 文件夹）。
        /// 选取消则使用默认配置；不联网、不做任何猜测。
        /// </summary>
        private static string PromptImportSource()
        {
            ShowMessage(
                "这是 TimeMane 第一次在这台电脑上启动。\n\n" +
                "如果原来已经用过 TimeMane（比如原来的项目文件夹里有一个 data 文件夹），下一步可以选择它，把作息表、铃声库、设置一起导入。\n\n" +
                "点「取消」则使用默认配置。",
                MessageBoxIcon.Information);
            using (FolderBrowserDialog dialog = new FolderBrowserDialog())
            {
                dialog.Description = "选择原来 TimeMane 的 data 文件夹（里面有 state.json）";
                dialog.ShowNewFolderButton = false;
                if (dialog.ShowDialog() != DialogResult.OK)
                {
                    return null;
                }
                string candidate = dialog.SelectedPath;
                if (File.Exists(Path.Combine(candidate, "state.json")))
                {
                    return candidate;
                }
                string nested = Path.Combine(candidate, "data");
                if (File.Exists(Path.Combine(nested, "state.json")))
                {
                    return nested;
                }
                ShowMessage("这个文件夹里没有 state.json，先不导入：\n" + candidate, MessageBoxIcon.Warning);
                return null;
            }
        }

        private static void CopyDirectory(string source, string target)
        {
            Directory.CreateDirectory(target);
            foreach (string file in Directory.GetFiles(source))
            {
                File.Copy(file, Path.Combine(target, Path.GetFileName(file)), true);
            }
            foreach (string dir in Directory.GetDirectories(source))
            {
                CopyDirectory(dir, Path.Combine(target, Path.GetFileName(dir)));
            }
        }

        // ------------------------------------------------------------------ 服务器

        private static int EnsureServer(string appDir)
        {
            int port = ProbeServer();
            if (port > 0)
            {
                return port;
            }
            string launcher = Path.Combine(appDir, "tools", "start-hidden.vbs");
            if (!File.Exists(launcher))
            {
                throw new ApplicationException("缺少启动脚本：" + launcher);
            }
            ProcessStartInfo startInfo = new ProcessStartInfo("wscript.exe", "\"" + launcher + "\"");
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.WorkingDirectory = appDir;
            Process.Start(startInfo);

            DateTime deadline = DateTime.UtcNow.AddSeconds(45);
            while (DateTime.UtcNow < deadline)
            {
                Thread.Sleep(400);
                port = ProbeServer();
                if (port > 0)
                {
                    return port;
                }
            }
            throw new ApplicationException("服务在 45 秒内没有启动成功。\n\n请查看日志：\n" + Path.Combine(appDir, "data", "server.log"));
        }

        private static int ProbeServer()
        {
            // 显式设置了 PORT 就只认这个端口（便于一台电脑跑多个实例/换端口排查），
            // 否则按顺序探测常用端口：80（好记地址）、8787（默认端口）。
            string envPort = Environment.GetEnvironmentVariable("PORT");
            List<string> ports = new List<string>();
            if (!string.IsNullOrEmpty(envPort))
            {
                ports.Add(envPort.Trim());
            }
            else
            {
                ports.Add("80");
                ports.Add("8787");
            }

            List<string> seen = new List<string>();
            foreach (string port in ports)
            {
                if (string.IsNullOrEmpty(port) || seen.Contains(port))
                {
                    continue;
                }
                seen.Add(port);
                string body = HttpGet("http://127.0.0.1:" + port + "/api/health", 1200);
                if (body != null && body.IndexOf("\"timemane\"", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    int value;
                    if (int.TryParse(port, out value))
                    {
                        return value;
                    }
                }
            }
            return 0;
        }

        private static string HttpGet(string url, int timeoutMs)
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.Proxy = null;
                request.KeepAlive = false;
                using (WebResponse response = request.GetResponse())
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch
            {
                return null;
            }
        }

        private static void OpenConsole(int port)
        {
            string url = port == 80 ? "http://127.0.0.1/" : "http://127.0.0.1:" + port + "/";
            ProcessStartInfo startInfo = new ProcessStartInfo(url);
            startInfo.UseShellExecute = true;
            try
            {
                Process.Start(startInfo);
            }
            catch (Exception error)
            {
                ShowMessage("服务器已经启动，但没能自动打开浏览器。\n\n请手动访问：" + url + "\n\n" + error.Message, MessageBoxIcon.Warning);
            }
        }

        // ------------------------------------------------------------------ 维护

        private static void RunMaintenance(LauncherMode mode, string appDir)
        {
            string tools = Path.Combine(appDir, "tools");
            string script;
            string extra = string.Empty;
            switch (mode)
            {
                case LauncherMode.Stop:
                    script = "autostart.ps1";
                    extra = "-Stop";
                    break;
                case LauncherMode.Status:
                    script = "autostart.ps1";
                    extra = "-Status";
                    break;
                case LauncherMode.Doctor:
                    script = "doctor.ps1";
                    break;
                case LauncherMode.Autostart:
                    script = "autostart.ps1";
                    break;
                default:
                    script = "autostart.ps1";
                    extra = "-Remove";
                    break;
            }
            string path = Path.Combine(tools, script);
            if (!File.Exists(path))
            {
                ShowMessage("找不到脚本：" + path, MessageBoxIcon.Warning);
                return;
            }
            ProcessStartInfo startInfo = new ProcessStartInfo("powershell.exe");
            startInfo.UseShellExecute = true;
            startInfo.WorkingDirectory = tools;
            startInfo.Arguments = "-NoExit -NoProfile -ExecutionPolicy Bypass -File \"" + path + "\" " + extra;
            try
            {
                Process.Start(startInfo);
            }
            catch (Exception error)
            {
                ShowMessage("无法打开 PowerShell：" + error.Message, MessageBoxIcon.Warning);
            }
        }

        // ------------------------------------------------------------------ 提示

        private static void Log(string message)
        {
            try
            {
                Console.Error.WriteLine(message);
            }
            catch
            {
                // 没有控制台时忽略
            }
            try
            {
                string home = ResolveHome();
                Directory.CreateDirectory(home);
                string path = Path.Combine(home, "launcher.log");
                File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch
            {
                try
                {
                    File.AppendAllText(Path.Combine(Path.GetTempPath(), "TimeMane-launcher.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message + Environment.NewLine, Encoding.UTF8);
                }
                catch
                {
                    // 日志写不了也不能影响启动
                }
            }
        }

        private static void ShowMessage(string text, MessageBoxIcon icon)
        {
            try
            {
                MessageBox.Show(text, ProductName, MessageBoxButtons.OK, icon);
            }
            catch
            {
                // 没有桌面会话时无处提示，只能静默失败
            }
        }

        private static void ShowHelp()
        {
            StringBuilder builder = new StringBuilder();
            builder.AppendLine("用法：TimeMane.exe [参数]");
            builder.AppendLine();
            builder.AppendLine("  不带参数        启动中控服务器（已启动则直接打开浏览器）");
            builder.AppendLine("  --silent        只在后台启动，不打开浏览器（开机自启用）");
            builder.AppendLine("  --stop          停止后台服务器");
            builder.AppendLine("  --status        查看服务器与开机自启状态");
            builder.AppendLine("  --doctor        一键体检（睡眠/声卡/自启/配置/日志）");
            builder.AppendLine("  --autostart     安装开机自启");
            builder.AppendLine("  --autostart-off 卸载开机自启");
            builder.AppendLine("  --import-data <目录>  首次启动时导入原项目的 data 配置");
            builder.AppendLine();
            builder.AppendLine("配置与日志保存在：%LOCALAPPDATA%\\TimeMane\\app\\data");
            ShowMessage(builder.ToString(), MessageBoxIcon.Information);
        }
    }
}
