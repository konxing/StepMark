using System.Net.NetworkInformation;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public sealed class BuildSteps(Installation installation, InstallState state, string manifestPin)
{
    private const string Habit = "packages/core/native/bin/stepmark-habit-fit-c17-v1.exe";
    private const string Research = "packages/core/native-research/target/release/stepmark-research-engine.exe";
    private const string Host = "node_modules/.cache/stepmark-server-manager/StepMark-Native-Resource-Host.exe";
    private const string Generated = "apps/web/src/generated/prisma";
    private const string Next = "apps/web/.next";
    private string PathAt(string file) => installation.At(file);
    private const string LocalOrigin = "http://127.0.0.1:8080";
    private const string OfflineDatabase = "postgresql://stepmark_build:unused@127.0.0.1:1/stepmark_build?connect_timeout=2";
    private static readonly string[] Cleared = ["NODE_OPTIONS", "NODE_PATH", "NODE_ENV", "DATABASE_URL", "DIRECT_URL",
        "CARGO_TARGET_DIR", "CARGO_BUILD_TARGET", "HABIT_FIT_NATIVE_MANIFEST", "HABIT_FIT_NATIVE_BINARY", "RESEARCH_NATIVE_BINARY",
        "STEPMARK_NATIVE_RESOURCE_HOST", "STEPMARK_NATIVE_RESOURCE_HOST_SHA256"];
    private static readonly string[] ManagerInputs = ["deploy/windows/build-manager.ps1", "deploy/windows/ServerManager.cs",
        "deploy/windows/OwnedServiceProcess.cs", "deploy/windows/SetupHandoff.cs", "deploy/windows/NativeResourceHost.cs"];
    private static Dictionary<string, string?> BuildEnvironment() => Cleared.ToDictionary(name => name, _ => (string?)null);
    public string? Node { get; private set; }
    private string? npm;
    private string? gcc;
    private string? cargo;
    private string? nodeVersion;
    private string? npmVersion;

    public static bool PortInUse() => IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(e => e.Port == 8080);
    public string? FindNode() => installation.IsRelease ? PathAt("runtime/node/node.exe") : FindTool("node.exe", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs"));

    public static string? FindTool(string executable, params string[] fallback)
    {
        var directories = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Concat(fallback);
        foreach (var entry in directories)
        {
            var directory = entry.Trim().Trim('"');
            if (!Path.IsPathFullyQualified(directory)) continue;
            var path = Path.Combine(directory, executable);
            if (Installation.NormalFile(path)) return path;
        }
        return null;
    }

    public async Task<Probe> DetectEnvironmentAsync(CancellationToken ct)
    {
        Node = FindNode();
        if (Node is null) return Probe.Blocked("NODE_MISSING", "需要 Windows x64 Node.js 24.14 或更新的 24 LTS 版本。可通过下方链接下载安装。");
        var node = await ProcessRunner.RunAsync(Node, ["-p", "process.versions.node + ' ' + process.arch"], installation.Root, ct,
            environment: BuildEnvironment(), timeout: TimeSpan.FromSeconds(10));
        var values = node.Stdout.Trim().Split(' ');
        if (node.ExitCode != 0 || values.Length != 2 || !Version.TryParse(values[0], out var version) ||
            version.Major != 24 || version.Minor < 14 || values[1] != "x64")
            return Probe.Blocked("NODE_VERSION", "需要 Windows x64 Node.js 24.14 或更新的 24 LTS 版本。");
        nodeVersion = values[0];
        if (installation.IsRelease)
            return await VerifyReleaseNativeAsync(ct)
                ? Probe.Ready($"随包 Node.js {nodeVersion} x64。已验证的发布包无需编译工具。")
                : Probe.Blocked("RELEASE_NATIVE", "随包计算引擎协议或资源宿主校验失败。请重新解压同批发布包。");

        npm = Path.Combine(Path.GetDirectoryName(Node)!, "node_modules", "npm", "bin", "npm-cli.js");
        if (!File.Exists(npm)) return Probe.Blocked("NPM_MISSING", "Node.js 安装缺少 npm，请使用官方 Windows x64 安装程序修复。");
        var npmProbe = await ProcessRunner.RunAsync(Node, [npm, "--version"], installation.Root, ct,
            environment: BuildEnvironment(), timeout: TimeSpan.FromSeconds(10));
        if (npmProbe.ExitCode != 0 || !Version.TryParse(npmProbe.Stdout.Trim(), out _))
            return Probe.Blocked("NPM_VERSION", "npm 无法运行，请修复 Node.js 安装。");
        npmVersion = npmProbe.Stdout.Trim();
        gcc = FindTool("gcc.exe");
        cargo = FindTool("cargo.exe", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cargo", "bin"));
        if (gcc is null || cargo is null) return Probe.Blocked("SOURCE_TOOLS", "源码构建需要 GCC（MSYS2 UCRT64）和 Rust/Cargo。安装后请重新打开向导，或改用完整发布包。");
        foreach (var compiler in new[] { gcc, cargo })
        {
            var result = await ProcessRunner.RunAsync(compiler, ["--version"], installation.Root, ct,
                environment: BuildEnvironment(), timeout: TimeSpan.FromSeconds(20));
            if (result.ExitCode != 0) return Probe.Blocked("COMPILER_UNAVAILABLE", "编译器已安装但无法执行。请检查 GCC、Rust 和 Windows C++ 构建工具。");
        }
        var framework = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
        if (!File.Exists(framework)) return Probe.Blocked("FRAMEWORK_REQUIRED", "缺少 Windows .NET Framework 4.x C# 编译工具，无法构建原有服务管理器。");
        var drive = new DriveInfo(Path.GetPathRoot(installation.Root)!);
        if (drive.AvailableFreeSpace < 3L * 1024 * 1024 * 1024)
            return Probe.Blocked("DISK_SPACE", "源码安装建议至少留出 3 GiB 空间。请释放空间后重新检查。");
        return Probe.Ready($"Node.js {nodeVersion} x64 · npm {npmVersion} · GCC · Cargo · .NET Framework。剩余 {drive.AvailableFreeSpace / (1024L * 1024 * 1024)} GiB。");
    }

    public IReadOnlyList<InstallStep> Steps()
    {
        var steps = new List<InstallStep> { new("package", "安装来源和文件校验", ct => installation.VerifyReleaseAsync(manifestPin, ct), _ => Task.CompletedTask),
            new("environment", "运行环境", DetectEnvironmentAsync, _ => Task.CompletedTask) };
        if (installation.IsRelease) return steps;

        steps.Add(SourceStep("dependencies", "项目依赖", _ =>
            ["package.json", "package-lock.json", "apps/web/package.json", "packages/core/package.json", "packages/contracts/package.json", ".npmrc"],
            _ => ["node_modules/.package-lock.json", "node_modules/next/package.json", "node_modules/next/dist/server/next.js", "node_modules/prisma/package.json",
                "node_modules/prisma/build/index.js", "node_modules/@prisma/client/package.json", "node_modules/tsx/package.json", "node_modules/pg/package.json"],
            ct => NodeAsync([npm!, "ci", "--no-audit", "--no-fund"], "NPM_CI", ct), CheckModules));
        steps.Add(SourceStep("prisma", "Prisma 客户端", _ =>
            ["package-lock.json", "apps/web/prisma/schema.prisma", "apps/web/prisma.config.ts"],
            ct => installation.Files(Generated, ct).Append(Generated + "/client.ts"),
            ct => NodeAsync([npm!, "run", "db:generate"], "PRISMA_GENERATE", ct), CheckPrisma));
        steps.Add(SourceStep("c17", "C17 计算引擎", ct => installation.Files("packages/core/native", ct, dir => dir == "bin")
            .Concat(["packages/core/scripts/build-habit-fit-c.mjs", "packages/core/node/runtime-paths.mjs"]), _ => [Habit, Habit + ".manifest.json"],
            ct => NodeAsync(["packages/core/scripts/build-habit-fit-c.mjs"], "C17_BUILD", ct), CheckHabit));
        steps.Add(SourceStep("research", "Rust 计算引擎", ct =>
            installation.Files("packages/core/native-research", ct, dir => dir == "target"), _ => [Research],
            BuildResearchAsync, CheckResearch));
        steps.Add(SourceStep("manager", "服务管理器和资源宿主", _ => ManagerInputs,
            _ => [Installation.CachedManager, Host, Host + ".sha256"],
            ct => RunChecked(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell/v1.0/powershell.exe"),
                ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PathAt("deploy/windows/build-manager.ps1")], "MANAGER_BUILD", ct), CheckHost));
        steps.Add(SourceStep("web", "Web 生产构建", WebInputs,
            ct => installation.Files(Next, ct, dir => dir is "cache" or "dev").Append(Next + "/BUILD_ID"),
            ct => NodeAsync([npm!, "run", "build", "--workspace", "@stepmark/web", "--", "--webpack"], "WEB_BUILD", ct),
            _ => Task.FromResult(File.Exists(PathAt(Next + "/BUILD_ID")) && File.Exists(PathAt(Next + "/build-manifest.json")) &&
                File.Exists(PathAt(Next + "/routes-manifest.json")))));
        return steps;
    }

    public async Task<string?> ResearchPinAsync(CancellationToken ct) => installation.IsRelease ? null : await Installation.DigestAsync(PathAt(Research), ct);

    private IEnumerable<string> WebInputs(CancellationToken ct) =>
        installation.Files("apps/web/src", ct).Concat(installation.Files("apps/web/public", ct))
            .Concat(installation.Files("packages/core/src", ct)).Concat(installation.Files("packages/contracts/src", ct))
            .Concat(["package-lock.json", "tsconfig.base.json", "apps/web/next.config.ts", "apps/web/tsconfig.json", "apps/web/prisma/schema.prisma"]);

    private InstallStep SourceStep(string id, string name, Func<CancellationToken, IEnumerable<string>> inputs, Func<CancellationToken, IEnumerable<string>> output,
        Func<CancellationToken, Task> build, Func<CancellationToken, Task<bool>> check)
    {
        async Task<Probe> Detect(CancellationToken ct)
        {
            if (Node is null || npmVersion is null) return Probe.Needs("WAIT_ENVIRONMENT", "环境就绪后检查构建产物。");
            var material = await Fingerprint(id, inputs(ct), output(ct), ct);
            if (material is not null && state.Get(id) is { State: StepState.Verified, Fingerprint: var saved } &&
                material == saved && await check(ct)) return Probe.Ready("输入与生成产物匹配，跳过。", material);
            return new(state.Get(id) is null ? StepState.NeedsAction : StepState.NeedsUpgrade, "BUILD_NEEDED", "将从选定的源码目录构建并重新校验。");
        }
        async Task Apply(CancellationToken ct)
        {
            if (PortInUse()) throw new SetupFailure("SITE_LISTENING", "8080 正被占用。请先通过原服务管理器停止当前部署，再重试构建。");
            foreach (var path in new[] { "node_modules", Generated, Next, "packages/core/native/bin", "packages/core/native-research/target", "node_modules/.cache/stepmark-server-manager" })
                if (!installation.NoLinks(path)) throw new SetupFailure("SOURCE_LINK", "生成产物目录含有链接。请在普通目录中重新解压后构建。");
            var before = await InputStamp(id, inputs(ct), ct);
            await build(ct);
            if (before != await InputStamp(id, inputs(ct), ct))
                throw new SetupFailure("SOURCE_CHANGED", "构建期间的源码或公开配置发生变化。请重新检查并执行这一项。");
            var material = await Fingerprint(id, inputs(ct), output(ct), ct);
            if (material is null || !await check(ct)) throw new SetupFailure("ARTIFACT_INVALID", "命令已退出，但生成产物验证失败。请检查磁盘和构建工具。");
            await state.RecordAsync(id, StepState.Verified, "OK", material);
        }
        return new(id, name, Detect, Apply);
    }

    private async Task<string?> Fingerprint(string id, IEnumerable<string> inputs, IEnumerable<string> output, CancellationToken ct)
    {
        var products = output.ToArray();
        if (products.Length == 0 || products.Any(file => !File.Exists(PathAt(file)))) return null;
        var input = await InputStamp(id, inputs, ct);
        var artifacts = await installation.FingerprintAsync(products, ct);
        return Hash(JsonSerializer.Serialize(new { input, artifacts }));
    }

    private async Task<string> InputStamp(string id, IEnumerable<string> inputs, CancellationToken ct)
    {
        var files = await installation.FingerprintAsync(inputs, ct);
        var publicValues = id == "web" ? installation.Config.Values.Where(p => p.Key.StartsWith("NEXT_PUBLIC_", StringComparison.Ordinal))
            .OrderBy(p => p.Key, StringComparer.Ordinal).Select(p => p.Key + "=" + p.Value) : [];
        return Hash(JsonSerializer.Serialize(new { files, nodeVersion, npmVersion, publicValues }));
    }

    private static string Hash(string value) => Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(value)));

    private async Task<bool> CheckModules(CancellationToken ct) => (await ProcessRunner.RunAsync(Node!,
        ["--import", "tsx", "-e", "for(const n of ['next','prisma/config','@prisma/adapter-pg','pg']) require(n); require.resolve('@prisma/client')"],
        installation.Root, ct, environment: BuildEnvironment(), timeout: TimeSpan.FromSeconds(15))).ExitCode == 0;

    private async Task<bool> CheckPrisma(CancellationToken ct) => (await ProcessRunner.RunAsync(Node!,
        ["--import", "tsx", "--input-type=module", "-e", "import { PrismaClient } from './src/generated/prisma/client.ts'; if(typeof PrismaClient!=='function') process.exit(1)"],
        installation.Web, ct, environment: BuildEnvironment(), timeout: TimeSpan.FromSeconds(25))).ExitCode == 0;

    private async Task<bool> CheckHabit(CancellationToken ct)
        => await CheckHabit(Habit + ".manifest.json", ct);

    private async Task<bool> CheckHabit(string manifestPath, CancellationToken ct)
    {
        try
        {
            using var json = JsonDocument.Parse(await File.ReadAllTextAsync(PathAt(manifestPath), ct));
            var pin = json.RootElement.GetProperty("binarySha256").GetString();
            var binaryName = json.RootElement.GetProperty("binary").GetString();
            if (binaryName is null || !Installation.RelativePath(binaryName) || binaryName.Contains('/')) return false;
            var binary = manifestPath[..(manifestPath.LastIndexOf('/') + 1)] + binaryName;
            if (!installation.NoLinks(binary) || pin != await Installation.DigestAsync(PathAt(binary), ct) ||
                json.RootElement.GetProperty("platform").GetString() != "win32" || json.RootElement.GetProperty("arch").GetString() != "x64" ||
                json.RootElement.GetProperty("protocolVersion").GetInt32() != 1 ||
                json.RootElement.GetProperty("engineVersion").GetString() != "stepmark-habit-fit-c17-v1") return false;
            return await Describe(binary, "{\"protocolVersion\":1,\"requestId\":1,\"operation\":\"describe\"}\n",
                result => result.GetProperty("engineVersion").GetString() == "stepmark-habit-fit-c17-v1", ct);
        }
        catch (Exception e) when (e is JsonException or IOException or KeyNotFoundException or InvalidOperationException) { return false; }
    }

    private Task<bool> CheckResearch(CancellationToken ct) => Describe(Research,
        "{\"protocolVersion\":1,\"requestId\":\"setup\",\"op\":\"describe\"}\n",
        result => result.GetProperty("result").GetProperty("schemaVersion").GetInt32() == 2 &&
            result.GetProperty("result").GetProperty("engineVersion").GetString() == "0.1.0", ct);

    private async Task<bool> VerifyReleaseNativeAsync(CancellationToken ct)
    {
        try
        {
            using var runtime = JsonDocument.Parse(await File.ReadAllBytesAsync(PathAt("stepmark-runtime.json"), ct));
            var layout = runtime.RootElement;
            var habit = layout.GetProperty("habitFitManifest").GetString();
            var research = layout.GetProperty("research");
            var host = layout.GetProperty("windowsResourceHost");
            var engine = research.GetProperty("binary").GetString();
            if (layout.GetProperty("version").GetInt32() != 1 || habit is null || !Installation.RelativePath(habit) || engine is null ||
                !await MatchesPin(research, engine, ct) || !await MatchesPin(host, host.GetProperty("binary").GetString(), ct) ||
                !await CheckHabit(habit, ct)) return false;
            return await Describe(engine, "{\"protocolVersion\":1,\"requestId\":\"setup\",\"op\":\"describe\"}\n", result =>
            {
                var output = result.GetProperty("result");
                return output.GetProperty("schemaVersion").GetInt32() == research.GetProperty("schemaVersion").GetInt32() &&
                    output.GetProperty("engineVersion").GetString() == research.GetProperty("engineVersion").GetString() &&
                    output.GetProperty("protocolVersion").GetInt32() == research.GetProperty("protocolVersion").GetInt32() &&
                    output.GetProperty("adoptionAllowed").GetBoolean() == false;
            }, ct);
        }
        catch (Exception e) when (e is JsonException or IOException or KeyNotFoundException or InvalidOperationException) { return false; }
    }

    private async Task<bool> MatchesPin(JsonElement component, string? path, CancellationToken ct) =>
        path is not null && Installation.RelativePath(path) && installation.NoLinks(path) &&
        component.GetProperty("binarySha256").GetString() == await Installation.DigestAsync(PathAt(path), ct);

    private async Task<bool> Describe(string path, string request, Func<JsonElement, bool> check, CancellationToken ct)
    {
        var output = await ProcessRunner.RunAsync(PathAt(path), [], installation.Root, ct, request, BuildEnvironment(), TimeSpan.FromSeconds(15));
        try
        {
            if (output.ExitCode != 0) return false;
            using var json = JsonDocument.Parse(output.Stdout);
            var root = json.RootElement;
            return root.GetProperty("ok").GetBoolean() && root.GetProperty("protocolVersion").GetInt32() == 1 && check(root);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or KeyNotFoundException) { return false; }
    }

    private async Task<bool> CheckHost(CancellationToken ct)
    {
        var pin = (await File.ReadAllTextAsync(PathAt(Host + ".sha256"), ct)).Trim();
        return pin == await Installation.DigestAsync(PathAt(Host), ct) && File.Exists(installation.Manager);
    }

    public async Task VerifySourceManagerAsync(CancellationToken ct)
    {
        var fingerprint = await Fingerprint("manager", ManagerInputs, [Installation.CachedManager, Host, Host + ".sha256"], ct);
        if (fingerprint is null || fingerprint != state.Get("manager")?.Fingerprint || !await CheckHost(ct))
            throw new SetupFailure("MANAGER_CHANGED", "服务管理器或宿主在验证后已改变。请返回执行修复。");
    }

    private Task NodeAsync(string[] args, string error, CancellationToken ct) => RunChecked(Node!, args, error, ct);

    private async Task BuildResearchAsync(CancellationToken ct)
    {
        string[] args = ["build", "--locked", "--release", "--jobs", "2", "--manifest-path", "packages/core/native-research/Cargo.toml"];
        if (installation.Root.All(char.IsAscii))
        {
            await RunChecked(cargo!, args, "RUST_BUILD", ct);
            return;
        }

        // MinGW's linker can misdecode non-ASCII output paths even though Cargo and rustc open the sources correctly.
        var cache = Path.Combine(state.DirectoryPath, "rust-target");
        var transient = !cache.All(char.IsAscii);
        if (transient) cache = CreateAsciiRustTarget();
        try
        {
            await RunChecked(cargo!, [.. args, "--target-dir", cache], "RUST_BUILD", ct);
            ct.ThrowIfCancellationRequested();
            var built = Path.Combine(cache, "release", "stepmark-research-engine.exe");
            var destination = PathAt(Research);
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            var temp = destination + ".setup-" + Guid.NewGuid().ToString("N");
            try { File.Copy(built, temp); File.Move(temp, destination, overwrite: true); }
            finally { File.Delete(temp); }
        }
        finally
        {
            if (transient)
            {
                try { Directory.Delete(cache, recursive: true); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    private static string CreateAsciiRustTarget()
    {
        var parent = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        if (!OperatingSystem.IsWindows() || !Directory.Exists(parent) || !parent.All(char.IsAscii) ||
            File.GetAttributes(parent).HasFlag(FileAttributes.ReparsePoint))
            throw new SetupFailure("RUST_STAGE_PATH", "当前 Rust 链接器需要可写的兼容构建位置。可使用同版本完整发布包。");
        using var identity = WindowsIdentity.GetCurrent();
        var owner = identity.User ?? throw new SetupFailure("RUST_STAGE_ACCESS", "无法确定 Windows 构建目录权限。");
        var acl = new DirectorySecurity();
        acl.SetOwner(owner);
        acl.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        acl.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        var path = Path.Combine(parent, "StepMark-Rust-" + Guid.NewGuid().ToString("N"));
        try { new DirectoryInfo(path).Create(acl); }
        catch (UnauthorizedAccessException) { throw new SetupFailure("RUST_STAGE_ACCESS", "无法创建兼容的 Rust 构建目录。可使用同版本完整发布包。"); }
        return path;
    }

    private async Task RunChecked(string tool, string[] args, string error, CancellationToken ct)
    {
        var environment = BuildEnvironment();
        environment["DATABASE_URL"] = OfflineDatabase;
        environment["DIRECT_URL"] = OfflineDatabase;
        environment["NEXT_TELEMETRY_DISABLED"] = "1";
        environment["STEPMARK_SETUP_BUILD"] = "1";
        environment["APP_ORIGIN"] = LocalOrigin;
        environment["UV_THREADPOOL_SIZE"] = "2";
        if (tool.EndsWith("powershell.exe", StringComparison.OrdinalIgnoreCase))
            environment["PSModulePath"] = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell/v1.0/Modules");
        if (gcc is not null) environment["PATH"] = Path.GetDirectoryName(gcc) + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        var result = await ProcessRunner.RunAsync(tool, args, installation.Root, ct, environment: environment, limitBuildLoad: true);
        if (result.ExitCode != 0)
            throw new SetupFailure(error, $"构建工具退出（{result.ExitCode}）。请检查网络、磁盘和环境，再从本步骤重试。");
    }
}
