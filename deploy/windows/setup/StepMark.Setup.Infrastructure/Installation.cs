using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public sealed class Installation
{
    public const string CachedManager = "node_modules/.cache/stepmark-server-manager/StepMark-Server-Manager.exe";
    public string Root { get; }
    public string Version { get; }
    public bool IsRelease { get; }
    public string Web => At("apps/web");
    public string Manager => At(IsRelease ? "StepMark-Server-Manager.exe" : CachedManager);
    public Configuration Config => new(Root, IsRelease);
    public InstallState State => new(Root, Version);

    private Installation(string root, string version, bool release)
    {
        Root = root;
        Version = version;
        IsRelease = release;
    }

    public static Installation Open(string directory, string version)
    {
        if (string.IsNullOrWhiteSpace(directory)) throw new SetupFailure("ROOT_REQUIRED", "请选择 StepMark 所在文件夹。");
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory.Trim()));
        if (!Directory.Exists(root)) throw new SetupFailure("ROOT_MISSING", "这个文件夹不存在。");
        for (DirectoryInfo? current = new(root); current is not null; current = current.Parent)
            if (current.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new SetupFailure("ROOT_LINK", "请选择实际文件夹，避免使用目录链接作为安装位置。");
        if (File.Exists(Path.Combine(root, "stepmark-setup.json")) || File.Exists(Path.Combine(root, "stepmark-runtime.json")))
            return new(root, version, true);
        if (File.Exists(Path.Combine(root, "package-lock.json")) &&
            File.Exists(Path.Combine(root, "apps/web/prisma/schema.prisma")) &&
            File.Exists(Path.Combine(root, "deploy/windows/start-site.mjs")) &&
            File.Exists(Path.Combine(root, "packages/core/native-research/Cargo.lock")))
        {
            var package = Path.Combine(root, "package.json");
            if (File.Exists(package))
            {
                using var json = JsonDocument.Parse(File.ReadAllText(package));
                if (json.RootElement.TryGetProperty("name", out var name) && name.GetString() == "stepmark")
                    return new(root, version, false);
            }
        }
        throw new SetupFailure("ROOT_INVALID", "这个文件夹缺少 StepMark 源码或完整发布包的文件。请先完整解压。");
    }

    public string At(string relative) => Path.Combine(Root, relative.Replace('/', Path.DirectorySeparatorChar));

    public IDisposable AcquireWriteLock()
    {
        var path = IsRelease ? "config/.stepmark-setup.lock" : ".stepmark-setup.lock";
        if (!NoLinks(path)) throw new SetupFailure("ROOT_LINK", "锁文件位置包含目录链接，请重新检查安装目录。");
        if (IsRelease) Directory.CreateDirectory(At("config"));
        try { return new FileStream(At(path), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException) { throw new SetupFailure("INSTALL_BUSY", "安装目录正在使用，或当前用户没有写入权限。"); }
    }

    public async Task<Probe> VerifyReleaseAsync(string? manifestPin, CancellationToken ct)
    {
        if (!IsRelease) return Probe.Ready("已识别源码目录。支持 Git 克隆和解压的 ZIP。");
        try
        {
            var file = At("stepmark-setup.json");
            if (!IsSha(manifestPin) || !NormalFile(file) || new FileInfo(file).Length > 32 * 1024 * 1024)
                return Probe.Blocked("RELEASE_PIN", "这份向导缺少与发布包匹配的可信校验清单。请从同一下载项重新获取。");
            var bytes = await File.ReadAllBytesAsync(file, ct);
            if (!Convert.ToHexString(SHA256.HashData(bytes)).Equals(manifestPin, StringComparison.OrdinalIgnoreCase))
                return Probe.Blocked("RELEASE_PIN", "发布包清单与向导不匹配。请重新解压同一版本的完整包。");
            using var json = JsonDocument.Parse(bytes);
            var manifest = json.RootElement;
            if (manifest.GetProperty("version").GetInt32() != 1 || manifest.GetProperty("productVersion").GetString() != Version ||
                !IsSha(manifest.GetProperty("sourceFingerprint").GetString()))
                return Probe.Blocked("RELEASE_VERSION", "发布包版本或清单格式与此向导不匹配。");

            var files = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var entry in manifest.GetProperty("files").EnumerateObject())
            {
                ct.ThrowIfCancellationRequested();
                var hash = entry.Value.GetString();
                if (!RelativePath(entry.Name) || !IsSha(hash) || !files.TryAdd(entry.Name, hash!))
                    return Probe.Blocked("RELEASE_INTEGRITY", "发布包清单包含异常条目。请重新下载完整包。");
            }
            foreach (var required in new[] { "stepmark-runtime.json", "runtime/node/node.exe", "StepMark-Server-Manager.exe",
                "apps/web/.next/BUILD_ID", "apps/web/prisma/schema.prisma", "apps/web/prisma.config.ts", "node_modules/prisma/build/index.js" })
                if (!files.ContainsKey(required)) return Probe.Blocked("RELEASE_INCOMPLETE", "发布包清单缺少必需的运行文件。");
            var found = new List<(string Relative, string Hash)>(files.Count);
            foreach (var path in Walk(Root, ct, relative => relative is "config" or "apps/web/.next/cache"))
                if (files.TryGetValue(path, out var hash)) found.Add((path, hash));
                else if (path is not ("stepmark-setup.json" or "StepMark-Setup.exe" or "SHA256SUMS.txt" or "BUILD-NOTICE.txt"))
                    return Probe.Blocked("RELEASE_EXTRA", "发布包目录含未列入清单的文件。请将完整包解压到新文件夹。");
            if (found.Count != files.Count) return Probe.Blocked("RELEASE_INCOMPLETE", "发布包文件缺失。请重新解压完整包。");
            var hashOptions = new ParallelOptions { MaxDegreeOfParallelism = Math.Min(2, Environment.ProcessorCount), CancellationToken = ct };
            await Parallel.ForEachAsync(found, hashOptions, async (entry, token) =>
            {
                if (!(await DigestAsync(At(entry.Relative), token)).Equals(entry.Hash, StringComparison.OrdinalIgnoreCase))
                    throw new SetupFailure("RELEASE_INTEGRITY", "发布包文件内容校验失败。请重新解压完整包。");
            });
            return Probe.Ready($"{Version} · {files.Count:N0} 个文件已通过校验。", manifestPin);
        }
        catch (SetupFailure error) { return Probe.Blocked(error.Code, error.Message); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException or KeyNotFoundException)
        {
            return Probe.Blocked("RELEASE_READ", "无法读取或验证发布包。请检查解压、权限和空闲空间。");
        }
    }

    public async Task VerifyExecutableAsync(string relative, string manifestPin, CancellationToken ct)
    {
        var expected = await ExpectedComponentHashAsync(relative, manifestPin, ct);
        if (!string.Equals(await DigestAsync(At(relative), ct), expected, StringComparison.OrdinalIgnoreCase))
            throw new SetupFailure("RELEASE_EXECUTABLE", "运行组件已改变。请重新解压完整包。");
    }

    internal async Task<byte[]> ReadPinnedMetadataAsync(string relative, string manifestPin, CancellationToken ct)
    {
        var expected = await ExpectedComponentHashAsync(relative, manifestPin, ct);
        await using var stream = File.OpenRead(At(relative));
        if (stream.Length is < 1 or > 4096) throw new SetupFailure("RELEASE_METADATA", "发布包组件的清单大小异常。");
        var content = new byte[(int)stream.Length];
        await stream.ReadExactlyAsync(content, ct);
        if (!Convert.ToHexStringLower(SHA256.HashData(content)).Equals(expected, StringComparison.OrdinalIgnoreCase))
            throw new SetupFailure("RELEASE_METADATA", "发布包组件的清单已改变。请重新解压完整包。");
        return content;
    }

    private async Task<string> ExpectedComponentHashAsync(string relative, string manifestPin, CancellationToken ct)
    {
        if (!IsRelease || !RelativePath(relative) || !NoLinks(relative) || !NormalFile(At(relative)) ||
            !NormalFile(At("stepmark-setup.json")) || new FileInfo(At("stepmark-setup.json")).Length > 32 * 1024 * 1024)
            throw new SetupFailure("RELEASE_EXECUTABLE", "无法验证发布包组件。请重新检查完整包。");
        var bytes = await File.ReadAllBytesAsync(At("stepmark-setup.json"), ct);
        if (!Convert.ToHexString(SHA256.HashData(bytes)).Equals(manifestPin, StringComparison.OrdinalIgnoreCase))
            throw new SetupFailure("RELEASE_PIN", "发布包清单已改变。请重新解压同一下载项。");
        using var json = JsonDocument.Parse(bytes);
        if (!json.RootElement.GetProperty("files").TryGetProperty(relative, out var expected) || expected.GetString() is not { } sha || !IsSha(sha))
            throw new SetupFailure("RELEASE_EXECUTABLE", "可信发布包清单缺少组件摘要。请重新解压完整包。");
        return sha;
    }

    public bool NoLinks(string relative)
    {
        var current = Root;
        foreach (var segment in relative.Split('/'))
        {
            current = Path.Combine(current, segment);
            if ((File.Exists(current) || Directory.Exists(current)) && File.GetAttributes(current).HasFlag(FileAttributes.ReparsePoint))
                return false;
        }
        return true;
    }

    public async Task<string> FingerprintAsync(IEnumerable<string> files, CancellationToken ct)
    {
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var file in files.Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal))
        {
            ct.ThrowIfCancellationRequested();
            if (!NoLinks(file)) throw new SetupFailure("SOURCE_LINK", "源码或生成产物包含链接。请在普通目录中重新解压。");
            var sha = File.Exists(At(file)) ? await DigestAsync(At(file), ct) : "missing";
            digest.AppendData(Encoding.UTF8.GetBytes(sha + "  " + file + "\n"));
        }
        return Convert.ToHexStringLower(digest.GetHashAndReset());
    }

    public IEnumerable<string> Files(string directory, CancellationToken ct, Func<string, bool>? skipDirectory = null) =>
        Directory.Exists(At(directory)) ? Walk(At(directory), ct, skipDirectory).Select(file => directory + "/" + file) : [];

    private static IEnumerable<string> Walk(string directory, CancellationToken ct, Func<string, bool>? skipDirectory)
    {
        var pending = new Stack<string>();
        pending.Push(directory);
        while (pending.TryPop(out var parent))
        {
            foreach (var entry in new DirectoryInfo(parent).EnumerateFileSystemInfos())
            {
                ct.ThrowIfCancellationRequested();
                var relative = Path.GetRelativePath(directory, entry.FullName).Replace('\\', '/');
                var attributes = entry.Attributes;
                if (attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException("Unexpected reparse point");
                if (!attributes.HasFlag(FileAttributes.Directory)) yield return relative;
                else if (skipDirectory?.Invoke(relative) != true) pending.Push(entry.FullName);
            }
        }
    }

    public static bool RelativePath(string value) => value.Length > 0 && !value.Contains('\\') && !value.Contains(':') &&
        value.Split('/').All(part => part.Length > 0 && part is not "." and not ".." && !part.EndsWith('.') && !part.EndsWith(' '));
    public static bool IsSha(string? value) => value?.Length == 64 && value.All(Uri.IsHexDigit);
    public static bool NormalFile(string path) => File.Exists(path) && !File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint);
    public static async Task<string> DigestAsync(string path, CancellationToken ct)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
            bufferSize: 4096, options: FileOptions.Asynchronous | FileOptions.SequentialScan);
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct));
    }

    public static void OpenExternal(string absolutePath) => Process.Start(new ProcessStartInfo(absolutePath) { UseShellExecute = true });
}
