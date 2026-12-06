using System.Text.RegularExpressions;

namespace StepMark.Setup.Core;

public sealed class AiSetupSettings
{
    public string Provider { get; }
    public string Key { get; } = "";
    public string Model { get; } = "";
    public string Endpoint { get; } = "";
    public string AllowedHost { get; } = "";

    public AiSetupSettings(string label, string provider, string key, string model, string endpoint, string presetEndpoint = "")
    {
        if (provider == "disabled")
        {
            Provider = provider;
            return;
        }
        if (key.Length is < 1 or > 4096 || key.Any(c => c is < '!' or > '~' or '$' or '\\') ||
            !Regex.IsMatch(model, "^[A-Za-z0-9._:/-]{1,100}$", RegexOptions.CultureInvariant))
            throw new SetupFailure("AI_FIELDS", $"请为{label}输入目标服务商的 API Key 和模型 ID。更换服务商时须重新输入 Key。");

        Key = key;
        Model = model;
        // Named gateway providers always use their built-in URL. Route a typed override through the same
        // server-side validation as a compatible preset so saving and diagnostics both use that address.
        var useExplicitEndpoint = provider == "compatible" || !endpoint.Equals(presetEndpoint, StringComparison.Ordinal);
        Provider = useExplicitEndpoint ? "compatible" : provider;
        if (useExplicitEndpoint)
        {
            AllowedHost = RequireCompatibleHost(label, endpoint);
            Endpoint = endpoint;
        }
    }

    public void WriteTo(Dictionary<string, string?> changes, string group)
    {
        var prefix = $"AI_{group}_";
        changes[prefix + "PROVIDER"] = Provider;
        changes[prefix + "API_KEY"] = Key;
        changes[prefix + "MODEL"] = Model;
        changes[prefix + "ENDPOINT"] = Endpoint;
        changes[prefix + "ALLOWED_HOST"] = AllowedHost;
    }

    private static string RequireCompatibleHost(string label, string endpoint)
    {
        if (endpoint.Length > 512 || !endpoint.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            endpoint.Any(c => c is <= ' ' or '\u007f' or '\\') ||
            !Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            uri.Port != 443 || uri.HostNameType != UriHostNameType.Dns || uri.IsLoopback ||
            uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0 ||
            uri.AbsolutePath.Length > 198 ||
            !Regex.IsMatch(uri.AbsolutePath, "^/(?:[A-Za-z0-9_-]+/)*chat/completions$", RegexOptions.CultureInvariant))
            throw new SetupFailure("AI_ENDPOINT", $"请输入{label}的完整 HTTPS Chat Completions 地址。");

        var host = uri.IdnHost.ToLowerInvariant();
        if (host.Length > 253 || !Regex.IsMatch(host, "^([a-z0-9-]+\\.)+[a-z0-9-]+$", RegexOptions.CultureInvariant) ||
            host.EndsWith(".localhost", StringComparison.Ordinal) || host.EndsWith(".local", StringComparison.Ordinal) ||
            host.EndsWith(".internal", StringComparison.Ordinal) || host.EndsWith(".test", StringComparison.Ordinal))
            throw new SetupFailure("AI_ENDPOINT", $"请输入{label}的完整 HTTPS Chat Completions 地址。");

        return host;
    }
}
