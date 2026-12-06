using System.Text.Json;
using System.Text.RegularExpressions;

namespace StepMark.Setup.Core;

public sealed record AiProviderPreset(string Label, string Provider, string Model, string Endpoint);

public sealed record AiEndpoint(string Url, string Host)
{
    private sealed record OfficialRoute(string BasePath, string[] Hosts);
    private sealed record Catalog(AiProviderPreset[] Presets, OfficialRoute[] OfficialRoutes, string[] RestrictedHosts);
    private static readonly Catalog Providers = LoadCatalog();
    private const string CompletionSuffix = "/chat/completions";
    public static IReadOnlyList<AiProviderPreset> Presets => Providers.Presets;
    public bool IsRestrictedPlan => Providers.RestrictedHosts.Contains(Host, StringComparer.Ordinal);

    private static Catalog LoadCatalog()
    {
        using var stream = typeof(AiEndpoint).Assembly.GetManifestResourceStream("StepMark.AiProviderCatalog")
            ?? throw new InvalidOperationException("AI provider catalog is missing.");
        return JsonSerializer.Deserialize<Catalog>(stream, new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            ?? throw new InvalidOperationException("AI provider catalog is invalid.");
    }

    private static string? PresetPath(string host)
    {
        foreach (var preset in Presets)
            if (Uri.TryCreate(preset.Endpoint, UriKind.Absolute, out var uri) && uri.IdnHost == host)
                return uri.AbsolutePath;
        var route = Providers.OfficialRoutes.FirstOrDefault(candidate => candidate.Hosts.Contains(host, StringComparer.Ordinal));
        return route is null ? null : route.BasePath + CompletionSuffix;
    }

    public static AiEndpoint? Normalize(string input)
    {
        var raw = input.Trim().Trim('\ufeff').Trim();
        if (raw.Length is < 1 or > 512 || raw.Any(c => char.IsWhiteSpace(c) || c is <= ' ' or '\u007f' or '\\' or '%' or '?' or '#' or '@'))
            return null;
        var parts = Regex.Match(raw, "^https://[^/]+(?<path>/.*)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        if (!parts.Success || !Uri.TryCreate(raw, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            uri.Port != 443 || uri.HostNameType != UriHostNameType.Dns || uri.IsLoopback) return null;
        var rawPath = parts.Groups["path"].Success ? parts.Groups["path"].Value : "/";
        if (!Regex.IsMatch(rawPath, "^/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]*$", RegexOptions.CultureInvariant)) return null;
        string host;
        try { host = uri.IdnHost.ToLowerInvariant(); }
        catch (UriFormatException) { return null; }
        if (host.Length > 253 || !Regex.IsMatch(host, "^([a-z0-9-]+\\.)+[a-z0-9-]+$", RegexOptions.CultureInvariant) ||
            Regex.IsMatch(host, "\\.(?:localhost|local|internal|test)$", RegexOptions.CultureInvariant)) return null;
        var path = rawPath.TrimEnd('/');
        if (Regex.IsMatch(path, "(?:^|/)anthropic(?:/|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
        var completion = path.Length == 0 ? PresetPath(host) :
            Regex.IsMatch(path, "^/(?:[A-Za-z0-9_-]+/)*chat/completions$", RegexOptions.CultureInvariant) ? path :
            Regex.IsMatch(path, "/v[1-9][0-9]*$", RegexOptions.CultureInvariant) ? path + CompletionSuffix : null;
        if (completion is null || completion.Length > 198 ||
            Regex.IsMatch(completion[..^CompletionSuffix.Length], "/chat/completions(?:/|$)", RegexOptions.CultureInvariant)) return null;
        var url = $"https://{host}{completion}";
        return url.Length <= 512 ? new(url, host) : null;
    }
}
