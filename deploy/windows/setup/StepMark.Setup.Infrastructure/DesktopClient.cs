using System.Text.Json;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public sealed record DesktopClient(string ProductVersion, string ExecutableSha256)
{
    public const string MetadataPath = "client/stepmark-client.json";
    public const string InstallerPath = "client/StepMark-Client-Setup.exe";

    public static async Task<DesktopClient?> ReadAsync(Installation installation, string releasePin, CancellationToken ct)
    {
        if (!installation.IsRelease || !File.Exists(installation.At(MetadataPath))) return null;
        var content = await installation.ReadPinnedMetadataAsync(MetadataPath, releasePin, ct);
        try
        {
            using var json = JsonDocument.Parse(content);
            var metadata = json.RootElement;
            var version = metadata.GetProperty("productVersion").GetString();
            var sha = metadata.GetProperty("executableSha256").GetString();
            if (metadata.GetProperty("schemaVersion").GetInt32() != 1 ||
                metadata.GetProperty("serverOrigin").GetString() != "http://127.0.0.1:8080" ||
                version is null || !Version.TryParse(version, out var parsed) || parsed.Build < 0 || parsed.Revision >= 0 ||
                sha is null || !Installation.IsSha(sha))
                throw new SetupFailure("CLIENT_METADATA", "随包客户端的版本、摘要或服务地址不匹配。可使用本机网页。");
            return new(version, sha);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            throw new SetupFailure("CLIENT_METADATA", "无法识别随包客户端的清单。可使用本机网页。");
        }
    }

    public async Task<bool> MatchesInstalledAsync(string file, CancellationToken ct)
    {
        try
        {
            if (!Installation.NormalFile(file)) return false;
            for (var parent = new FileInfo(file).Directory; parent is not null; parent = parent.Parent)
                if (parent.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            return (await Installation.DigestAsync(file, ct)).Equals(ExecutableSha256, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return false; }
    }
}
