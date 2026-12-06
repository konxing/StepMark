using System.Collections;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public sealed class Configuration
{
    private static readonly Regex Assignments = new("(?m)^[\\t ]*(?:export[\\t ]+)?(?<key>[A-Za-z_][A-Za-z_0-9]*)[\\t ]*=[\\t ]*(?<value>\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|`[^`]*`|[^\\r\\n#]*)(?<tail>[^\\r\\n]*)", RegexOptions.CultureInvariant);
    private readonly string original;
    private readonly string baseline;
    private readonly string[] overrides;
    private readonly string[] fallbacks;
    private readonly string[] overridePaths;
    private readonly string[] fallbackPaths;
    public string FilePath { get; }
    public IReadOnlyDictionary<string, string> Values { get; }

    public Configuration(string root, bool release, Configuration? import = null)
    {
        var web = Path.Combine(root, "apps", "web");
        FilePath = release ? Path.Combine(root, "config", ".env") : Path.Combine(web, ".env.local");
        original = Read(FilePath);
        overridePaths = release ? [] : [Path.Combine(web, ".env.production.local")];
        fallbackPaths = release ? [] : [Path.Combine(web, ".env.production"), Path.Combine(web, ".env")];
        overrides = overridePaths.Select(Read).ToArray();
        fallbacks = fallbackPaths.Select(Read).ToArray();
        if (import is not null && (File.Exists(FilePath) || !release))
            throw new SetupFailure("CONFIG_IMPORT_DESTINATION", "只能向尚未配置的新发布包导入旧配置。");
        baseline = import is null ? original : string.Join("\n", import.fallbacks.Reverse().Concat([import.baseline]).Concat(import.overrides).Where(part => part.Length > 0));
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var document in overrides.Concat([baseline]).Concat(fallbacks))
            foreach (var (key, value) in Parse(document)) values.TryAdd(key, value);
        Values = values;
    }

    public string Get(string key) => Values.GetValueOrDefault(key, "");
    public bool IsPublic => Get("STEPMARK_INGRESS_MODE") == "windows-loopback" ||
        Uri.TryCreate(Get("APP_ORIGIN"), UriKind.Absolute, out var origin) && !origin.IsLoopback;
    public bool IsImport => baseline != original;
    public bool DestinationMatches() => Read(FilePath) == original && overridePaths.Select(Read).SequenceEqual(overrides) &&
        fallbackPaths.Select(Read).SequenceEqual(fallbacks);

    public static Dictionary<string, string> Parse(string text)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (Match match in Assignments.Matches(text))
        {
            var value = match.Groups["value"].Value.Trim();
            if (value.Length >= 2 && (value[0] is '\'' or '"' or '`') && value[0] == value[^1])
            {
                var quote = value[0];
                value = value[1..^1];
                if (quote == '"') value = value.Replace("\\n", "\n").Replace("\\r", "\r");
            }
            values[match.Groups["key"].Value] = value;
        }
        return values;
    }

    public void RequireNoOverrides(IEnumerable<string> keys, IReadOnlyDictionary<string, string?>? changes = null)
    {
        var active = new HashSet<string>(keys, StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry variable in Environment.GetEnvironmentVariables())
            if (variable.Key is string key && active.Contains(key))
                throw new SetupFailure("ENV_OVERRIDE", $"系统环境变量 {key} 会覆盖安装配置。请移除覆盖后重新打开向导。");
        if (changes is null) return;
        foreach (var document in overrides)
            foreach (var (key, _) in Parse(document))
                if (changes.ContainsKey(key))
                    throw new SetupFailure("ENV_OVERRIDE", $"优先级更高的 .env.production.local 含有 {key}。请先处理冲突。");
    }

    public bool NeedsWrite(IReadOnlyDictionary<string, string?> changes) => Render(changes) != original;

    public async Task SaveAsync(IReadOnlyDictionary<string, string?> changes, CancellationToken ct)
    {
        if (!DestinationMatches()) throw new SetupFailure("CONFIG_CHANGED", "配置在检查后有改动，请返回重新检查。");
        RequireNoOverrides(changes.Keys, changes);
        var content = Render(changes);
        if (content == original) return;
        var parent = Path.GetDirectoryName(FilePath)!;
        Directory.CreateDirectory(parent);
        var nonce = Guid.NewGuid().ToString("N");
        var temp = Path.Combine(parent, ".env.setup-" + nonce);
        try
        {
            if (File.Exists(FilePath))
                await WritePrivateAsync(Path.Combine(parent, ".env.setup-backup-" + nonce), original, ct);
            await WritePrivateAsync(temp, content, ct);
            File.Move(temp, FilePath, overwrite: true);
        }
        finally { File.Delete(temp); }
    }

    private string Render(IReadOnlyDictionary<string, string?> changes)
    {
        var resolved = new Dictionary<string, string?>(changes, StringComparer.Ordinal);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var content = Assignments.Replace(baseline, match =>
        {
            var key = match.Groups["key"].Value;
            if (!resolved.TryGetValue(key, out var value)) return match.Value;
            var comment = match.Groups["tail"].Value.TrimStart();
            if (!comment.StartsWith('#')) comment = "";
            if (!seen.Add(key) || value is null) return comment;
            if (Parse(match.Value).GetValueOrDefault(key) == value) return match.Value;
            return key + "=" + Quote(value) + (comment.Length == 0 ? "" : " " + comment);
        });
        var newline = baseline.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";
        foreach (var (key, value) in resolved)
            if (value is not null && !seen.Contains(key))
            {
                if (content.Length > 0 && !content.EndsWith('\n')) content += newline;
                content += key + "=" + Quote(value) + newline;
            }
        var parsed = Parse(content);
        foreach (var (key, value) in resolved)
            if (parsed.GetValueOrDefault(key) != value)
                throw new SetupFailure("CONFIG_INVALID", "生成的配置无法解析，请核对设置。");
        return content;
    }

    private static string Quote(string value)
    {
        if (value.Any(char.IsControl) || value.Contains('$') || value.Contains('\\'))
            throw new SetupFailure("CONFIG_VALUE", "配置值含有环境文件无法安全保留的字符。请核对密钥或连接参数。");
        foreach (var quote in new[] { '"', '\'', '`' })
            if (!value.Contains(quote)) return quote + value + quote;
        throw new SetupFailure("CONFIG_VALUE", "配置值包含无法安全写入的引号组合。");
    }

    private static string Read(string file)
    {
        if (!File.Exists(file)) return "";
        var info = new FileInfo(file);
        if (info.Attributes.HasFlag(FileAttributes.ReparsePoint) || info.Length > 1024 * 1024)
            throw new SetupFailure("CONFIG_PATH", "环境配置文件大小异常或使用了链接，请核对文件位置。");
        return File.ReadAllText(file);
    }

    private static async Task WritePrivateAsync(string path, string content, CancellationToken ct)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows ACLs required");
        using var identity = WindowsIdentity.GetCurrent();
        var user = identity.User ?? throw new SetupFailure("CONFIG_ACL", "无法确定当前 Windows 用户的配置权限。");
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.SetOwner(user);
        security.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow));
        var stream = new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096,
            FileOptions.Asynchronous, security);
        await using (stream)
        {
            await stream.WriteAsync(Encoding.UTF8.GetBytes(content), ct);
            stream.Flush(flushToDisk: true);
        }
    }

    public static string NewSecret() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
