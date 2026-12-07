using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Program
{
    [STAThread]
    private static void Main(string[] arguments)
    {
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var handoff = SetupHandoff.Parse(arguments);
        if (handoff == null) {
            MessageBox.Show("启动参数无效。请从 StepMark 安装向导打开管理器。", "StepMark 服务器管理");
            return;
        }
        using (var manager = new ServerManager(handoff)) Application.Run(manager);
    }
}

internal sealed class ServerManager : Form
{
    private const string Launcher = @"deploy\windows\start-site.mjs";
    private const string ProductionBuild = @"apps\web\.next\BUILD_ID";
    private const string ResourceHostBinary = "StepMark-Native-Resource-Host.exe";
    private const string ResourceHostPin = "StepMark-Native-Resource-Host.exe.sha256";
    private static readonly Uri LocalHealth = new Uri("http://127.0.0.1:8080/api/health");
    private static readonly Uri PublicHealth = new Uri("https://stepmark.xin/api/health");
    private static readonly string SettingsFile = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "StepMark", "server-manager-root.txt");

    private readonly TextBox root = new TextBox { ReadOnly = true, Dock = DockStyle.Fill };
    private readonly TextBox output = new TextBox {
        Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill
    };
    private readonly Label processStatus = StatusLabel();
    private readonly Label workerStatus = StatusLabel();
    private readonly Label localStatus = StatusLabel();
    private readonly Label publicStatus = StatusLabel();
    private readonly Button choose = ActionButton("选择项目目录");
    private readonly Button start = ActionButton("启动");
    private readonly Button stop = ActionButton("停止");
    private readonly Button restart = ActionButton("重启");
    private readonly Button probe = ActionButton("检查公网");
    private readonly Button testAi = ActionButton("测试 AI 连接");
    private readonly Timer timer = new Timer { Interval = 4000 };
    private readonly HttpClient localClient = HealthClient(false);
    private readonly HttpClient publicClient = HealthClient(true);
    private readonly OwnedServiceProcess site = new OwnedServiceProcess();
    private readonly SetupHandoff handoff;
    private System.Threading.Mutex rootLock;
    private FileStream setupLock;
    private bool busy;
    private bool workerFailed;
    private bool workerReady;
    private bool runningPublicMode;
    private string startError = "launcher-failed";
    private bool localCheck;
    private bool portOccupied;
    private bool aiCheck;

    public ServerManager(SetupHandoff handoff)
    {
        this.handoff = handoff;
        Text = "StepMark 服务器管理";
        Font = new Font("Microsoft YaHei UI", 10);
        BackColor = Color.FromArgb(247, 249, 247);
        ClientSize = new Size(850, 550);
        MinimumSize = new Size(690, 470);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;

        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill, Padding = new Padding(20),
            ColumnCount = 2, RowCount = 6
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        for (int index = 0; index < 5; index++) layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        var title = new Label {
            Text = "网站服务", Font = new Font(Font.FontFamily, 19, FontStyle.Bold),
            AutoSize = true, Margin = new Padding(0, 0, 0, 12), ForeColor = Color.FromArgb(22, 58, 43)
        };
        layout.Controls.Add(title, 0, 0);
        layout.SetColumnSpan(title, 2);
        layout.Controls.Add(root, 0, 1);
        layout.Controls.Add(choose, 1, 1);

        var status = new TableLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 4, RowCount = 1 };
        for (int index = 0; index < 4; index++) status.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 25));
        status.Controls.Add(processStatus, 0, 0);
        status.Controls.Add(workerStatus, 1, 0);
        status.Controls.Add(localStatus, 2, 0);
        status.Controls.Add(publicStatus, 3, 0);
        layout.Controls.Add(status, 0, 2);
        layout.SetColumnSpan(status, 2);

        var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = true };
        var open = ActionButton("打开本机网页");
        actions.Controls.AddRange(new Control[] { start, stop, restart, testAi, probe, open });
        layout.Controls.Add(actions, 0, 3);
        layout.SetColumnSpan(actions, 2);
        var logLabel = new Label { Text = "服务日志", AutoSize = true, Margin = new Padding(0, 10, 0, 6) };
        layout.Controls.Add(logLabel, 0, 4);
        layout.Controls.Add(output, 0, 5);
        layout.SetColumnSpan(output, 2);
        Controls.Add(layout);

        root.Text = handoff.Root ?? FindInitialRoot();
        workerStatus.Text = "后台 Worker\n未启动";
        publicStatus.Text = "公网 HTTPS\n待检查";
        choose.Click += delegate { ChooseRoot(); };
        start.Click += async delegate { await RunAction(StartSite); };
        stop.Click += async delegate { await RunAction(async () => { await StopSite(); }); };
        restart.Click += async delegate { await RunAction(RestartSite); };
        testAi.Click += async delegate { await CheckAi(); };
        probe.Click += async delegate {
            probe.Enabled = false;
            try { publicStatus.Text = "公网 HTTPS\n" + await CheckHealth(publicClient, PublicHealth); }
            finally { if (!IsDisposed) probe.Enabled = true; }
        };
        open.Click += delegate {
            try { Process.Start(new ProcessStartInfo("http://127.0.0.1:8080") { UseShellExecute = true }); }
            catch { Log("无法打开默认浏览器。"); }
        };
        timer.Tick += async delegate { await RefreshLocal(); };
        Shown += async delegate {
            timer.Start();
            if (handoff.Start) await RunAction(StartFromSetup);
            else await RefreshLocal();
        };
        FormClosing += delegate(object sender, FormClosingEventArgs args) {
            if (args.CloseReason == CloseReason.UserClosing && (busy || aiCheck || OwnsSite())) {
                args.Cancel = true;
                WindowState = FormWindowState.Minimized;
                Log("管理器已最小化。停止网站与 Worker 后可关闭窗口。");
                return;
            }
            if (!args.Cancel && OwnsSite()) {
                Log("正在回收管理器拥有的网站与 Worker。");
                if (!site.StopSynchronously(2000, 3000)) {
                    Log("服务仍在退出，暂不能安全关闭管理器。");
                    args.Cancel = true;
                }
            }
        };
        UpdateControls();
    }

    private static Label StatusLabel()
    {
        return new Label {
            AutoSize = false, Height = 70, Dock = DockStyle.Top, Padding = new Padding(10, 8, 8, 0),
            Margin = new Padding(0, 10, 7, 8), BackColor = Color.White
        };
    }

    private static Button ActionButton(string caption)
    {
        return new Button { Text = caption, AutoSize = true, MinimumSize = new Size(78, 32) };
    }

    private static HttpClient HealthClient(bool proxy)
    {
        return new HttpClient(new HttpClientHandler { UseProxy = proxy, AllowAutoRedirect = false }) {
            Timeout = TimeSpan.FromSeconds(5), MaxResponseContentBufferSize = 4096
        };
    }

    private static async Task<string> CheckHealth(HttpClient client, Uri endpoint)
    {
        try {
            using (var response = await client.GetAsync(endpoint)) {
                if (!response.IsSuccessStatusCode) return "HTTP " + (int)response.StatusCode;
                string body = await response.Content.ReadAsStringAsync();
                var health = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(body);
                string service, status;
                return health != null && health.TryGetValue("service", out service) && service == "stepmark-web"
                    && health.TryGetValue("status", out status) && status == "ok"
                    ? "StepMark 正常" : "返回内容不是健康状态";
            }
        } catch (HttpRequestException) { }
        catch (TaskCanceledException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        return "当前无法确认健康状态";
    }

    private static bool IsProject(string directory)
    {
        return !String.IsNullOrEmpty(directory) && File.Exists(Path.Combine(directory, Launcher))
            && File.Exists(Path.Combine(directory, "apps", "web", "package.json"));
    }

    private static string FindInitialRoot()
    {
        var baseDirectory = AppDomain.CurrentDomain.BaseDirectory;
        if (File.Exists(Path.Combine(baseDirectory, "stepmark-setup.json")) && IsProject(baseDirectory)) return baseDirectory;
        try {
            var saved = File.Exists(SettingsFile) ? File.ReadAllText(SettingsFile).Trim() : "";
            if (IsProject(saved)) return saved;
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
        var here = new DirectoryInfo(baseDirectory);
        while (here != null) {
            if (IsProject(here.FullName)) return here.FullName;
            here = here.Parent;
        }
        return "";
    }

    private void ChooseRoot()
    {
        using (var dialog = new FolderBrowserDialog { Description = "选择 StepMark 安装或源码目录", SelectedPath = root.Text }) {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            if (!IsProject(dialog.SelectedPath)) {
                Log("请选择包含 apps\\web 和 deploy\\windows 的 StepMark 项目根目录。");
                return;
            }
            root.Text = dialog.SelectedPath;
            try {
                Directory.CreateDirectory(Path.GetDirectoryName(SettingsFile));
                File.WriteAllText(SettingsFile, root.Text);
            } catch (IOException) { Log("已选择目录。下次启动时可能需要重新选择。"); }
            catch (UnauthorizedAccessException) { Log("已选择目录。下次启动时可能需要重新选择。"); }
        }
        UpdateControls();
    }

    private bool OwnsSite() { return site.IsRunning; }

    private void UpdateControls()
    {
        bool owned = OwnsSite();
        choose.Enabled = !busy && !aiCheck && !owned && handoff.Root == null;
        testAi.Enabled = !busy && !aiCheck && IsProject(root.Text);
        start.Enabled = !busy && !owned && !portOccupied && IsProject(root.Text);
        stop.Enabled = restart.Enabled = !busy && owned;
        processStatus.Text = "网站进程\n" + (owned ? "正在运行 · PID " + site.ProcessId : "未启动");
    }

    private async Task RefreshLocal()
    {
        if (localCheck || busy || IsDisposed) return;
        localCheck = true;
        try {
            int exitCode;
            if (site.TryTakeExitCode(out exitCode)) {
                ReleaseRootLock();
                workerReady = false;
                Log("网站 launcher 已退出，代码 " + exitCode + "；其 Job 中的 Worker 已回收。");
                workerStatus.Text = workerFailed ? "后台 Worker\n已退出 · 服务已停止" : "后台 Worker\n已停止";
            }
            portOccupied = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
                .Any(endpoint => endpoint.Port == 8080);
            var message = portOccupied ? await CheckHealth(localClient, LocalHealth) : "端口未监听";
            if (IsDisposed) return;
            if (portOccupied && !SetupHandoff.OwnsLoopbackListener(site.ProcessId, 8080)) message += " · 由其它进程管理";
            localStatus.Text = "本机回源 · 8080\n" + message;
            UpdateControls();
        } catch (NetworkInformationException) { localStatus.Text = "本机回源 · 8080\n端口状态暂不可读"; }
        finally { localCheck = false; }
    }

    private async Task RunAction(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        UpdateControls();
        try { await action(); }
        catch { Log("操作未完成。请检查 Node.js、项目目录和日志。"); }
        finally { busy = false; UpdateControls(); }
        await RefreshLocal();
    }

    private static string FindNode()
    {
        foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)) {
            string directory = entry.Trim().Trim('"');
            if (!Path.IsPathRooted(directory)) continue;
            string candidate = Path.Combine(directory, "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private string ResolveNode()
    {
        string portable = Path.Combine(root.Text, "runtime", "node", "node.exe");
        if (!File.Exists(Path.Combine(root.Text, "stepmark-setup.json"))) return handoff.Node ?? FindNode();
        if (!File.Exists(portable)) return null;
        const string nodeHash = "58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f";
        try {
            using (var stream = File.OpenRead(portable))
            using (var digest = System.Security.Cryptography.SHA256.Create()) {
                string actual = BitConverter.ToString(digest.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual == nodeHash) return portable;
            }
        } catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return null;
    }

    private void ReleaseRootLock()
    {
        if (setupLock != null) {
            setupLock.Dispose();
            setupLock = null;
        }
        if (rootLock == null) return;
        rootLock.ReleaseMutex();
        rootLock.Dispose();
        rootLock = null;
    }

    private async Task StartFromSetup()
    {
        try {
            if (!await StartSite()) {
                handoff.Complete("failed", startError);
                return;
            }
            var watch = Stopwatch.StartNew();
            while (OwnsSite() && watch.Elapsed < TimeSpan.FromSeconds(75)) {
                if (workerReady && SetupHandoff.OwnsLoopbackListener(site.ProcessId, 8080) &&
                    await CheckHealth(localClient, LocalHealth) == "StepMark 正常" && workerReady &&
                    SetupHandoff.OwnsLoopbackListener(site.ProcessId, 8080)) {
                    handoff.Complete("ready", "web-worker-ready");
                    Log("安装向导已将运行中的网站和 Worker 交接给管理器。");
                    return;
                }
                await Task.Delay(350);
            }
            handoff.Complete("failed", OwnsSite() ? "readiness-timeout" : "launcher-exited");
        } catch {
            handoff.Complete("failed", "launcher-error");
            Log("服务启动失败。请检查 Node.js、项目目录和日志。");
        }
        if (OwnsSite()) await StopSite();
    }

    private bool ConfigureAdjacentResourceHost(ProcessStartInfo startInfo)
    {
        string binary = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ResourceHostBinary);
        string pin = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ResourceHostPin);
        if (!File.Exists(binary) && !File.Exists(pin)) return true;
        try {
            string hash = File.Exists(pin) ? File.ReadAllText(pin).Trim().Trim('\uFEFF').ToLowerInvariant() : "";
            if (!File.Exists(binary) || !Regex.IsMatch(hash, "^[0-9a-f]{64}$")) {
                Log("相邻 NativeResourceHost 或 SHA256 pin 缺失/无效；为避免失去进程回收保护，本次不启动。");
                return false;
            }
            startInfo.EnvironmentVariables["STEPMARK_NATIVE_RESOURCE_HOST"] = binary;
            startInfo.EnvironmentVariables["STEPMARK_NATIVE_RESOURCE_HOST_SHA256"] = hash;
            return true;
        } catch (IOException) {
            Log("无法读取 NativeResourceHost SHA256 pin；本次不启动。");
            return false;
        } catch (UnauthorizedAccessException) {
            Log("无权读取 NativeResourceHost SHA256 pin；本次不启动。");
            return false;
        }
    }

    private async Task<string> ReadSiteMode(string node)
    {
        const string script = @"deploy\windows\site-configuration.mjs";
        if (!File.Exists(Path.Combine(root.Text, script))) return "local";
        using (var child = new Process {
            StartInfo = new ProcessStartInfo(node, script) {
                WorkingDirectory = root.Text, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true
            }
        }) {
            if (!child.Start()) return null;
            var stdout = child.StandardOutput.ReadToEndAsync();
            if (!await Task.Run(() => child.WaitForExit(5000))) {
                if (!child.HasExited) child.Kill();
                return null;
            }
            var mode = (await stdout).Trim();
            return child.ExitCode == 0 && (mode == "public" || mode == "local") ? mode : null;
        }
    }

    private async Task<bool?> SelectSiteMode(string node)
    {
        if (handoff.Start || handoff.Public) return handoff.Public;
        var configuredMode = await ReadSiteMode(node);
        if (configuredMode == "local") return false;
        if (configuredMode == null) { Log("无法识别所选目录的启动模式，请检查安装配置。"); return null; }
        if (OwnsSite() && runningPublicMode) return true;
        return MessageBox.Show(this, "所选目录已配置为 stepmark.xin 公网回源。以公网回源模式启动？",
            "启动 StepMark", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.OK
            ? true : (bool?)null;
    }

    private async Task RestartSite()
    {
        var node = ResolveNode();
        if (node == null) { Log("找不到 Node.js，请运行安装向导修复环境。"); return; }
        bool? mode = await SelectSiteMode(node);
        if (mode.HasValue && await StopSite()) await StartSite(mode);
    }

    private Task<bool> StartSite() { return StartSite(null); }

    private async Task<bool> StartSite(bool? confirmedMode)
    {
        if (OwnsSite()) return false;
        if (!IsProject(root.Text)) {
            startError = "invalid-project";
            Log("安装目录缺少 StepMark 服务入口。");
            return false;
        }
        if (IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(address => address.Port == 8080)) {
            startError = "port-in-use";
            Log("8080 已被其它进程占用。管理器只启停自己启动的网站。");
            return false;
        }
        if (!File.Exists(Path.Combine(root.Text, ProductionBuild))) {
            startError = "web-build-missing";
            Log("找不到生产构建。请在项目根目录先完成 npm ci、生成 Prisma 客户端和 npm run build。");
            return false;
        }
        string node = ResolveNode();
        if (node == null) { startError = "node-missing"; Log("找不到 Node.js，请运行安装向导修复环境。"); return false; }
        bool? publicMode = confirmedMode ?? await SelectSiteMode(node);
        if (!publicMode.HasValue) return false;
        var startInfo = new ProcessStartInfo(node, Launcher + (publicMode.Value ? " --public" : "")) {
            WorkingDirectory = root.Text, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        if (!ConfigureAdjacentResourceHost(startInfo)) { startError = "resource-host-invalid"; return false; }
        DataReceivedEventHandler outputHandler = delegate(object sender, DataReceivedEventArgs args) { QueueLog(args.Data); };
        workerFailed = false;
        workerReady = false;
        workerStatus.Text = "后台 Worker\n正在启动";
        if (rootLock == null) {
            var candidate = SetupHandoff.CreateRootLock(root.Text);
            bool acquired;
            try { acquired = candidate.WaitOne(0); }
            catch (System.Threading.AbandonedMutexException) { acquired = true; }
            if (!acquired) {
                candidate.Dispose();
                startError = "already-managed";
                workerStatus.Text = "后台 Worker\n由其它管理器管理";
                Log("另一管理器已在启动或运行此安装目录的服务。");
                return false;
            }
            rootLock = candidate;
            try {
                bool released = File.Exists(Path.Combine(root.Text, "stepmark-runtime.json"));
                string directory = released ? Path.Combine(root.Text, "config") : root.Text;
                if (released) Directory.CreateDirectory(directory);
                setupLock = new FileStream(Path.Combine(directory, ".stepmark-setup.lock"),
                    FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            } catch (IOException) {
                ReleaseRootLock();
                startError = "setup-lock-busy";
                workerStatus.Text = "后台 Worker\n安装向导正在修改或锁定目录";
                Log("安装目录已被占用。请完成安装或修复后重试。");
                return false;
            } catch (UnauthorizedAccessException) {
                ReleaseRootLock();
                startError = "setup-lock-access";
                workerStatus.Text = "后台 Worker\n安装目录不可写";
                Log("无法锁定安装目录。请检查目录权限。");
                return false;
            }
        }
        try {
            if (!site.Start(startInfo, outputHandler, outputHandler)) {
                startError = "already-managed";
                Log("网站与 Worker 已由本管理器运行，忽略重复启动。");
                return false;
            }
        } catch {
            ReleaseRootLock();
            workerStatus.Text = "后台 Worker\n未启动";
            throw;
        }
        runningPublicMode = publicMode.Value;
        Log("已请求启动统一服务；Worker 将在 Job Object 首条有效采样后启动。");
        return true;
    }

    private async Task CheckAi()
    {
        if (aiCheck) return;
        string node = ResolveNode();
        if (node == null) { Log("PATH 中没有 Node.js，请安装 Node.js 24.14 或更新版本。"); return; }
        const string script = @"apps\web\scripts\check-ai.ts";
        if (!File.Exists(Path.Combine(root.Text, script))) { Log("项目缺少 AI 诊断脚本，请更新 StepMark。"); return; }
        if (MessageBox.Show(this, "将向已配置的 AI 地址发送一次简短的测试请求，服务商可能收费。测试只使用合成内容。继续测试吗？",
            "测试 AI 连接", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2)
            != DialogResult.OK) return;
        aiCheck = true;
        UpdateControls();
        try {
            using (var child = new Process {
                StartInfo = new ProcessStartInfo(node, "--import tsx " + script + " --test --plain") {
                    WorkingDirectory = root.Text, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardOutput = true, RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
                }
            }) {
                Log("正在检查 AI 配置和连接。");
                if (!child.Start()) throw new InvalidOperationException();
                Task<string> stdout = child.StandardOutput.ReadToEndAsync();
                Task<string> stderr = child.StandardError.ReadToEndAsync();
                if (!await Task.Run(() => child.WaitForExit(35000))) {
                    if (!child.HasExited) child.Kill();
                    await Task.Run(() => child.WaitForExit(3000));
                    Log("AI 测试超时，请检查网络、代理和数据库连接。");
                    return;
                }
                await stderr;
                // Only stdout is the diagnostic protocol.
                foreach (string line in (await stdout).Split('\n')) {
                    string clean = line.Trim();
                    if (clean.StartsWith("AI ", StringComparison.Ordinal) || clean.StartsWith("诊断代码：", StringComparison.Ordinal)) Log(clean);
                }
                if (child.ExitCode != 0) Log("AI 测试未通过。");
            }
        } catch { Log("无法执行 AI 测试，请检查 Node.js、项目依赖和目录权限。"); }
        finally { aiCheck = false; if (!IsDisposed) UpdateControls(); }
    }

    private async Task<bool> StopSite()
    {
        if (!OwnsSite()) {
            int ignored;
            site.TryTakeExitCode(out ignored);
            workerReady = false;
            ReleaseRootLock();
            return true;
        }
        Log("正在停止管理器启动的网站与 Worker。");
        if (!await site.StopAsync(8000, 3000)) {
            Log("launcher 仍在退出，请稍后重试；不要启动第二个服务实例。");
            return false;
        }
        workerReady = false;
        ReleaseRootLock();
        workerStatus.Text = workerFailed ? "后台 Worker\n已退出 · 服务已停止" : "后台 Worker\n已停止";
        Log("网站与 Worker 已停止，所属进程树已交由 Job Object 回收。");
        return true;
    }

    private void QueueLog(string line)
    {
        if (String.IsNullOrEmpty(line) || IsDisposed || !IsHandleCreated) return;
        try {
            BeginInvoke((Action)(() => {
                if (!HandleWorkerState(line)) Log(line);
            }));
        } catch (InvalidOperationException) { }
    }

    private bool HandleWorkerState(string line)
    {
        if (!line.StartsWith("STEPMARK_WORKER ", StringComparison.Ordinal)) return false;
        string[] parts = line.Split(' ');
        int value;
        if (parts.Length != 3 || !Int32.TryParse(parts[2], out value)) return true;
        if (parts[1] == "running" && value > 0) {
            workerFailed = false;
            if (!workerReady) workerStatus.Text = "后台 Worker\n正在进行就绪检查";
        } else if (parts[1] == "ready" && value > 0) {
            workerReady = true;
            workerStatus.Text = "后台 Worker\n已就绪 · PID " + value;
            Log("后台 Worker 已就绪。");
        } else if (parts[1] == "exited") {
            workerReady = false;
            workerFailed = true;
            workerStatus.Text = "后台 Worker\n已退出 · 正在停止服务";
            Log("后台 Worker 异常退出，代码 " + value + "；服务不会自动无限重启。");
        } else if (parts[1] == "stopped") {
            workerReady = false;
            workerStatus.Text = workerFailed ? "后台 Worker\n已退出 · 服务已停止" : "后台 Worker\n已停止";
            if (!workerFailed) Log("后台 Worker 已停止。");
        }
        return true;
    }

    private void Log(string line)
    {
        if (IsDisposed) return;
        string safe = Regex.Replace(line, @"(?i)(postgres(?:ql)?://\S+|\bsk-[a-z0-9_-]{12,}|\bBearer\s+\S+)", "[已隐去]");
        if (output.TextLength > 32000) output.Text = output.Text.Substring(output.TextLength - 24000);
        output.AppendText(DateTime.Now.ToString("HH:mm:ss  ") + safe + Environment.NewLine);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            timer.Dispose();
            localClient.Dispose();
            publicClient.Dispose();
            site.Dispose();
            ReleaseRootLock();
        }
        base.Dispose(disposing);
    }
}
