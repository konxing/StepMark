using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public static class MatchingRelease
{
    private const int SizeLimit = 32 * 1024 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly string[] ExcludedTrees = ["apps/web/src/generated", "packages/core/native/bin", "packages/core/native-research/target"];

    public static async Task<Probe> VerifyAsync(Installation source, Installation release, string manifestPin, CancellationToken ct)
    {
        if (source.IsRelease || !release.IsRelease || !Installation.IsSha(manifestPin))
            return Unavailable();

        try
        {
            var manifestPath = release.At("stepmark-setup.json");
            if (!release.NoLinks("stepmark-setup.json") || !Installation.NormalFile(manifestPath) || new FileInfo(manifestPath).Length > SizeLimit)
                return Unavailable();
            var contents = await File.ReadAllBytesAsync(manifestPath, ct);
            if (!Convert.ToHexStringLower(SHA256.HashData(contents)).Equals(manifestPin, StringComparison.OrdinalIgnoreCase))
                return Unavailable();
            using var manifest = JsonDocument.Parse(contents);
            var data = manifest.RootElement;
            if (data.GetProperty("version").GetInt32() != 1 || data.GetProperty("productVersion").GetString() != release.Version ||
                !data.TryGetProperty("sourceFormat", out var format) || format.GetString() != "utf8-crlf-v1")
                return Unavailable();

            var expected = new Dictionary<string, string>(StringComparer.Ordinal);
            var pathNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in data.GetProperty("sourceFiles").EnumerateObject())
            {
                var hash = item.Value.GetString();
                if (!Installation.RelativePath(item.Name) || !Installation.IsSha(hash) || !pathNames.Add(item.Name)) return Unavailable();
                expected.Add(item.Name, hash!);
            }
            if (expected.Count == 0 || !expected.ContainsKey("package-lock.json")) return Unavailable();
            var textExtensions = data.GetProperty("sourceTextExtensions").EnumerateArray().Select(item => item.GetString())
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            var visited = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in data.GetProperty("sourceRoots").EnumerateArray())
            {
                var path = item.GetString();
                if (path is null || !Installation.RelativePath(path) || !source.NoLinks(path)) return Mismatch();
                foreach (var file in EnumerateFiles(source, path, ct))
                    if (!expected.ContainsKey(file) || !visited.Add(file)) return Mismatch();
            }
            if (visited.Count != expected.Count) return Mismatch();

            using var fingerprint = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            foreach (var file in visited.Order(StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                var path = source.At(file);
                var name = Path.GetFileName(file);
                var extensionStart = name.LastIndexOf('.');
                string hash;
                if (extensionStart > 0 && textExtensions.Contains(name[extensionStart..]))
                {
                    if (new FileInfo(path).Length > SizeLimit) return Mismatch();
                    var raw = await File.ReadAllBytesAsync(path, ct);
                    var text = StrictUtf8.GetString(raw).Replace("\r\n", "\n", StringComparison.Ordinal);
                    hash = Convert.ToHexStringLower(SHA256.HashData(StrictUtf8.GetBytes(text)));
                }
                else hash = await Installation.DigestAsync(path, ct);
                if (!hash.Equals(expected[file], StringComparison.OrdinalIgnoreCase)) return Mismatch();
                fingerprint.AppendData(StrictUtf8.GetBytes(hash + "  " + file + "\n"));
            }
            if (!Convert.ToHexStringLower(fingerprint.GetHashAndReset())
                .Equals(data.GetProperty("sourceFingerprint").GetString(), StringComparison.OrdinalIgnoreCase))
                return Unavailable();

            var integrity = await release.VerifyReleaseAsync(manifestPin, ct);
            return integrity.IsReady ? Probe.Ready("预构建包与当前源码一致，且发布文件已通过校验。", integrity.Fingerprint) : integrity;
        }
        catch (FileNotFoundException) { return Mismatch(); }
        catch (DirectoryNotFoundException) { return Mismatch(); }
        catch (Exception problem) when (problem is IOException or UnauthorizedAccessException or JsonException or ArgumentException or InvalidOperationException or KeyNotFoundException)
        {
            return Probe.Blocked("SOURCE_PACKAGE_READ", "无法读取源码或配套发布包。请检查文件完整性和访问权限。");
        }
    }

    private static IEnumerable<string> EnumerateFiles(Installation source, string relative, CancellationToken ct)
    {
        var pending = new Stack<string>();
        pending.Push(relative);
        while (pending.TryPop(out var path))
        {
            ct.ThrowIfCancellationRequested();
            if (ExcludedTrees.Contains(path, StringComparer.Ordinal)) continue;
            var absolute = source.At(path);
            var flags = File.GetAttributes(absolute);
            if (flags.HasFlag(FileAttributes.ReparsePoint)) throw new IOException("Unexpected source reparse point");
            if (flags.HasFlag(FileAttributes.Directory))
                foreach (var child in Directory.EnumerateFileSystemEntries(absolute)) pending.Push(path + "/" + Path.GetFileName(child));
            else yield return path;
        }
    }

    private static Probe Mismatch() => Probe.Blocked("SOURCE_PACKAGE_MISMATCH", "配套发布包与当前源码不一致。请选择同一构建的完整包，或继续从源码构建。");
    private static Probe Unavailable() => Probe.Blocked("SOURCE_PACKAGE_UNAVAILABLE", "这份向导没有可用于比对该发布包的可信清单。请使用配套向导与完整包。");
}
