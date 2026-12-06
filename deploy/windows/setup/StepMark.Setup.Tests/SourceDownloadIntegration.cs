using System.Collections;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class SourceDownloadIntegration
{
    private const string NpmFault = "/npm/next.tgz";
    private const string CargoFault = "/cargo/setup-download-fixture/1.0.0/download";

    public static async Task RunAsync()
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        var scratch = Directory.CreateTempSubdirectory("StepMark-source-download-");
        var root = scratch.CreateSubdirectory("source").FullName;
        try
        {
            await RunAsync(scratch.FullName, root);
        }
        finally { scratch.Delete(recursive: true); }
    }

    private static async Task RunAsync(string scratch, string root)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        var ct = deadline.Token;
        await using var registry = new Registry();
        CreateNpmFixture(root, registry);
        CreateCargoFixture(root, registry);
        Write(root, "apps/web/prisma/schema.prisma", "// Source marker for the download fixture.\n");
        Write(root, "deploy/windows/start-site.mjs", "// Source marker for the download fixture.\n");
        var installation = Installation.Open(root, "3.7.1");
        var stateBase = Path.Combine(scratch, "state");
        using var environment = new IsolatedToolEnvironment(scratch, registry.Origin);

        // For this fixture the independent Rust step comes first, so retry can prove reuse of a real build.
        InstallPlan CreatePlan(InstallState state)
        {
            var steps = new BuildSteps(installation, state, "").Steps().ToDictionary(s => s.Id);
            return new InstallPlan([steps["package"], steps["environment"], steps["research"], steps["dependencies"]]);
        }

        async Task<List<PlanItem>> RunPhase(CancellationToken token, string? failure = null)
        {
            // Reload from disk as the wizard would when starting a new installation session.
            var state = new InstallState(root, installation.Version, stateBase);
            var progress = new Reporter();
            using var journal = state.Acquire();
            using var write = installation.AcquireWriteLock();
            try
            {
                await CreatePlan(state).RunAsync(state, progress, token);
                Require(failure is null, $"Expected source setup failure {failure}.");
            }
            catch (SetupFailure error) when (error.Code == failure) { }
            catch (OperationCanceledException) when (failure == "CANCELLED" && token.IsCancellationRequested) { }
            return progress.Items;
        }

        registry.Drop(CargoFault);
        var cargoFailure = await RunPhase(ct, "RUST_BUILD");
        Require(cargoFailure.Any(item => item.Id == "research" && item.Probe.State == StepState.Failed && item.Probe.Code == "RUST_BUILD") &&
            cargoFailure.All(item => item.Id != "dependencies") && registry.Interrupted.IsCompletedSuccessfully,
            "Cargo must fail at the partial crate download and stop before npm.");
        Console.WriteLine("PASS Cargo connection drop: partial crate reached, RUST_BUILD recorded, npm not started.");

        registry.Drop(NpmFault);
        var npmFailure = await RunPhase(ct, "NPM_CI");
        Require(npmFailure.Any(item => item.Id == "research" && item.Probe.State == StepState.Verified) &&
            npmFailure.Any(item => item.Id == "dependencies" && item.Probe.State == StepState.Failed && item.Probe.Code == "NPM_CI") &&
            registry.Interrupted.IsCompletedSuccessfully,
            "Rust must recover and npm must fail at the partial tarball download.");
        var stamp = new InstallState(root, installation.Version, stateBase).Get("research");
        var rustBinary = installation.At("packages/core/native-research/target/release/stepmark-research-engine.exe");
        var rustDigest = await Installation.DigestAsync(rustBinary, ct);
        Console.WriteLine("PASS npm connection drop: Rust verified on retry, partial npm tarball reached, NPM_CI recorded.");

        registry.Hold(NpmFault);
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var running = RunPhase(cancel.Token, "CANCELLED");
        if (await Task.WhenAny(running, registry.Interrupted.WaitAsync(ct)) == running)
            throw new InvalidOperationException("The source setup exited before the held npm download.", running.Exception);
        var clientPort = await registry.Interrupted.WaitAsync(ct);
        using var npmProcess = FindLoopbackPeer(clientPort, registry.Port);
        _ = npmProcess.SafeHandle;
        Require(string.Equals(npmProcess.ProcessName, "node", StringComparison.OrdinalIgnoreCase), "The held download must be owned by the actual npm Node process.");
        cancel.Cancel();
        var cancelled = await running.WaitAsync(TimeSpan.FromSeconds(10), ct);
        await registry.Disconnected.WaitAsync(TimeSpan.FromSeconds(10), ct);
        await npmProcess.WaitForExitAsync(ct).WaitAsync(TimeSpan.FromSeconds(10), ct);
        Require(cancelled.Any(item => item.Id == "research" && item.Probe.State == StepState.SkippedVerified) &&
            cancelled.Any(item => item.Id == "dependencies" && item.Probe.State == StepState.Cancelled),
            "The real npm download must be cancelled without rebuilding verified Rust output.");
        Console.WriteLine("PASS live cancellation: npm socket closed and its Node process exited, dependencies cancelled, Rust skipped.");

        registry.Serve();
        var recovered = await RunPhase(ct);
        Require(recovered.Any(item => item.Id == "research" && item.Probe.State == StepState.SkippedVerified) &&
            recovered.Any(item => item.Id == "dependencies" && item.Probe.State == StepState.Verified) &&
            new InstallState(root, installation.Version, stateBase).Get("research") == stamp &&
            await Installation.DigestAsync(rustBinary, ct) == rustDigest,
            "A clean retry must verify npm and preserve the previous Rust journal and executable.");
        var requests = registry.RequestCount;
        var unchanged = await RunPhase(ct);
        Require(unchanged.All(item => item.Probe.State == StepState.SkippedVerified) && registry.RequestCount == requests,
            "An unchanged rerun must skip every step without requesting packages again.");

        var state = new InstallState(root, installation.Version, stateBase);
        var plan = CreatePlan(state);
        var lockFile = installation.At("package-lock.json");
        var lockBytes = await File.ReadAllBytesAsync(lockFile, ct);
        try
        {
            await File.AppendAllTextAsync(lockFile, "\n", ct);
            var changed = await plan.DetectAsync(ct);
            Require(changed.Where(item => !item.Probe.IsReady).Select(item => item.Id).SequenceEqual(["dependencies"]),
                "A package lock change must invalidate only the dependencies step.");
        }
        finally { await File.WriteAllBytesAsync(lockFile, lockBytes); }
        await File.AppendAllTextAsync(rustBinary, "owned fixture corruption", ct);
        var tampered = await plan.DetectAsync(ct);
        Require(tampered.Where(item => !item.Probe.IsReady).Select(item => item.Id).SequenceEqual(["research"]),
            "A modified compiled engine must invalidate only its own step.");
        Require(registry.UnexpectedPaths.IsEmpty, "Only declared loopback fixture routes may be requested.");
        Console.WriteLine("PASS npm retry and unchanged rerun, package-lock-only invalidation, Rust-binary-only invalidation.");
    }

    private static void CreateNpmFixture(string root, Registry registry)
    {
        var dependencies = new SortedDictionary<string, string>();
        var packages = new Dictionary<string, object> { [""] = new { name = "stepmark", version = "1.0.0", dependencies } };
        foreach (var name in new[] { "next", "prisma", "tsx", "pg", "@prisma/adapter-pg", "@prisma/client" })
        {
            var entry = name switch { "next" => "dist/server/next.js", "prisma" => "build/index.js", _ => "index.js" };
            var manifest = new Dictionary<string, object> { ["name"] = name, ["version"] = "1.0.0", ["main"] = entry };
            if (name == "prisma") manifest["exports"] = new Dictionary<string, string> { ["./config"] = "./build/index.js" };
            var archive = Archive("package", new Dictionary<string, string>
            {
                ["package.json"] = JsonSerializer.Serialize(manifest),
                [entry] = "module.exports = {};\n"
            });
            var route = "/npm/" + name.TrimStart('@').Replace('/', '-') + ".tgz";
            registry.Add(route, archive);
            dependencies.Add(name, "1.0.0");
            packages.Add("node_modules/" + name, new
            {
                version = "1.0.0", resolved = registry.Origin + route,
                integrity = "sha512-" + Convert.ToBase64String(SHA512.HashData(archive))
            });
        }
        Write(root, "package.json", JsonSerializer.Serialize(new { name = "stepmark", version = "1.0.0", dependencies }));
        Write(root, "package-lock.json", JsonSerializer.Serialize(new { name = "stepmark", version = "1.0.0", lockfileVersion = 3, requires = true, packages }));
    }

    private static void CreateCargoFixture(string root, Registry registry)
    {
        const string crate = "setup-download-fixture";
        const string project = "packages/core/native-research";
        var archive = Archive(crate + "-1.0.0", new Dictionary<string, string>
        {
            ["Cargo.toml"] = "[package]\nname = \"setup-download-fixture\"\nversion = \"1.0.0\"\nedition = \"2021\"\n",
            ["src/lib.rs"] = "pub fn engine_version() -> &'static str { \"0.1.0\" }\n"
        });
        var checksum = Convert.ToHexStringLower(SHA256.HashData(archive));
        registry.Add(CargoFault, archive);
        registry.Add("/config.json", JsonSerializer.Serialize(new { dl = registry.Origin + "/cargo/{crate}/{version}/download" }));
        registry.Add("/se/tu/" + crate, JsonSerializer.Serialize(new { name = crate, vers = "1.0.0", deps = Array.Empty<object>(), cksum = checksum, features = new { }, yanked = false }) + "\n");
        Write(root, project + "/Cargo.toml", """
            [package]
            name = "stepmark-research-engine"
            version = "0.1.0"
            edition = "2021"

            [dependencies]
            setup-download-fixture = { version = "=1.0.0", registry = "fixture" }
            """);
        Write(root, project + "/Cargo.lock", $"""
            version = 4

            [[package]]
            name = "setup-download-fixture"
            version = "1.0.0"
            source = "sparse+{registry.Origin}/"
            checksum = "{checksum}"

            [[package]]
            name = "stepmark-research-engine"
            version = "0.1.0"
            dependencies = ["setup-download-fixture"]
            """);
        Write(root, project + "/src/main.rs", """
            fn main() {
                let mut request = String::new();
                std::io::stdin().read_line(&mut request).unwrap();
                let version = setup_download_fixture::engine_version();
                println!(r#"{{"ok":true,"protocolVersion":1,"result":{{"schemaVersion":2,"engineVersion":"{}"}}}}"#, version);
            }
            """);
    }

    private static byte[] Archive(string prefix, IReadOnlyDictionary<string, string> files)
    {
        using var output = new MemoryStream();
        using (var gzip = new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true))
        using (var tar = new TarWriter(gzip, leaveOpen: true))
            foreach (var (path, value) in files)
            {
                using var contents = new MemoryStream(Encoding.UTF8.GetBytes(value));
                tar.WriteEntry(new UstarTarEntry(TarEntryType.RegularFile, prefix + "/" + path) { DataStream = contents });
            }
        return output.ToArray();
    }

    private static void Write(string root, string relative, string text)
    {
        var path = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static Process FindLoopbackPeer(int clientPort, int serverPort)
    {
        const int insufficientBuffer = 122, ipv4 = 2, ownerPidConnections = 4, established = 5;
        var size = 0;
        _ = GetExtendedTcpTable(IntPtr.Zero, ref size, false, ipv4, ownerPidConnections, 0);
        for (var attempt = 0; attempt < 3 && size >= sizeof(int); attempt++)
        {
            var buffer = Marshal.AllocHGlobal(size);
            try
            {
                var status = GetExtendedTcpTable(buffer, ref size, false, ipv4, ownerPidConnections, 0);
                if (status == insufficientBuffer) continue;
                if (status != 0) throw new InvalidOperationException("Windows could not inspect the fixture TCP connection.");
                var loopback = BitConverter.ToUInt32(IPAddress.Loopback.GetAddressBytes());
                var rows = Marshal.ReadInt32(buffer);
                var offset = sizeof(int);
                for (var index = 0; index < rows; index++, offset += Marshal.SizeOf<TcpRow>())
                {
                    var row = Marshal.PtrToStructure<TcpRow>(buffer + offset);
                    if (row.State == established && row.LocalAddress == loopback && row.RemoteAddress == loopback &&
                        unchecked((ushort)IPAddress.NetworkToHostOrder((short)row.LocalPort)) == clientPort &&
                        unchecked((ushort)IPAddress.NetworkToHostOrder((short)row.RemotePort)) == serverPort)
                        return Process.GetProcessById(row.OwningProcess);
                }
                break;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("The held npm connection had no identifiable local process.");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TcpRow
    {
        public int State;
        public uint LocalAddress, LocalPort, RemoteAddress, RemotePort;
        public int OwningProcess;
    }

    [DllImport("iphlpapi.dll")]
    private static extern int GetExtendedTcpTable(IntPtr table, ref int size, [MarshalAs(UnmanagedType.Bool)] bool order,
        int family, int tableClass, int reserved);

    private sealed class Reporter : IProgress<PlanItem>
    {
        public List<PlanItem> Items { get; } = [];
        public void Report(PlanItem value) => Items.Add(value);
    }

    private sealed class IsolatedToolEnvironment : IDisposable
    {
        private readonly Dictionary<string, string?> saved = new(StringComparer.OrdinalIgnoreCase);

        public IsolatedToolEnvironment(string scratch, string origin)
        {
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
                if (entry.Key is string key && (key.StartsWith("npm_config_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("CARGO_", StringComparison.OrdinalIgnoreCase) || key.EndsWith("_PROXY", StringComparison.OrdinalIgnoreCase)))
                    Set(key, null);
            Write(scratch, "cargo/config.toml", $"[registries.fixture]\nindex = \"sparse+{origin}/\"\n[net]\nretry = 0\n");
            Write(scratch, "npm-user.rc", "");
            Write(scratch, "npm-global.rc", "");
            Set("CARGO_HOME", Path.Combine(scratch, "cargo"));
            Set("RUSTUP_AUTO_INSTALL", "0");
            Set("RUSTC_WRAPPER", null);
            Set("RUSTC_WORKSPACE_WRAPPER", null);
            Set("NPM_CONFIG_CACHE", Path.Combine(scratch, "npm-cache"));
            Set("NPM_CONFIG_USERCONFIG", Path.Combine(scratch, "npm-user.rc"));
            Set("NPM_CONFIG_GLOBALCONFIG", Path.Combine(scratch, "npm-global.rc"));
            Set("NPM_CONFIG_FETCH_RETRIES", "0");
            Set("NPM_CONFIG_UPDATE_NOTIFIER", "false");
            Set("NPM_CONFIG_REGISTRY", origin + "/");
            Set("HTTP_PROXY", origin);
            Set("HTTPS_PROXY", origin);
            Set("NO_PROXY", "127.0.0.1");
        }

        private void Set(string name, string? value)
        {
            if (!saved.ContainsKey(name)) saved.Add(name, Environment.GetEnvironmentVariable(name));
            Environment.SetEnvironmentVariable(name, value);
        }

        public void Dispose()
        {
            foreach (var (name, value) in saved) Environment.SetEnvironmentVariable(name, value);
        }
    }

    private sealed class Registry : IAsyncDisposable
    {
        private sealed record Fault(string Path, bool Hold, TaskCompletionSource<int> Partial, TaskCompletionSource Closed);
        private readonly TcpListener listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource stop = new();
        private readonly ConcurrentDictionary<string, byte[]> files = new(StringComparer.Ordinal);
        private readonly List<Task> clients = [];
        private readonly Task accept;
        private volatile Fault? fault;
        private int requestCount;
        public string Origin { get; }
        public int Port { get; }
        public int RequestCount => Volatile.Read(ref requestCount);
        public ConcurrentQueue<string> UnexpectedPaths { get; } = new();
        public Task<int> Interrupted => fault!.Partial.Task;
        public Task Disconnected => fault!.Closed.Task;

        public Registry()
        {
            listener.Start();
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            Origin = $"http://127.0.0.1:{Port}";
            accept = AcceptAsync(stop.Token);
        }

        public void Add(string path, byte[] content) => Require(files.TryAdd(path, content), "Each fixture route must be unique.");
        public void Add(string path, string content) => Add(path, Encoding.UTF8.GetBytes(content));
        public void Drop(string path) => SetFault(path, hold: false);
        public void Hold(string path) => SetFault(path, hold: true);
        public void Serve() => fault = null;

        private void SetFault(string path, bool hold) => fault = new(path, hold,
            new(TaskCreationOptions.RunContinuationsAsynchronously), new(TaskCreationOptions.RunContinuationsAsynchronously));

        private async Task AcceptAsync(CancellationToken ct)
        {
            try
            {
                while (true) clients.Add(RespondAsync(await listener.AcceptTcpClientAsync(ct), ct));
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        }

        private async Task RespondAsync(TcpClient client, CancellationToken ct)
        {
            using (client)
            {
                var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
                try
                {
                    var request = (await reader.ReadLineAsync(ct))?.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                    if (request is not { Length: 3 }) return;
                    while (await reader.ReadLineAsync(ct) is { Length: > 0 }) { }
                    Interlocked.Increment(ref requestCount);
                    var path = request[1];
                    if (!files.TryGetValue(path, out var body))
                    {
                        UnexpectedPaths.Enqueue(path);
                        await stream.WriteAsync("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"u8.ToArray(), ct);
                        return;
                    }
                    var current = fault;
                    await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"), ct);
                    if (current is not null && path == current.Path)
                    {
                        await stream.WriteAsync(body.AsMemory(0, body.Length / 2), ct);
                        current.Partial.TrySetResult(((IPEndPoint)client.Client.RemoteEndPoint!).Port);
                        if (current.Hold)
                        {
                            try
                            {
                                if (await stream.ReadAsync(new byte[1], ct) != 0)
                                    throw new InvalidOperationException("The held fixture connection sent unexpected request bytes.");
                            }
                            finally { current.Closed.TrySetResult(); }
                        }
                    }
                    else await stream.WriteAsync(body, ct);
                }
                catch (IOException) { }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
            }
        }

        public async ValueTask DisposeAsync()
        {
            await stop.CancelAsync();
            await accept;
            listener.Stop();
            await Task.WhenAll(clients);
            stop.Dispose();
        }
    }
}
