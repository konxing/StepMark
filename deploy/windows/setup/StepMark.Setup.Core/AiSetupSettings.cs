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
        var target = AiEndpoint.Normalize(endpoint) ??
            throw new SetupFailure("AI_ENDPOINT", $"请检查{label} API 地址。可填写 HTTPS 基础地址（例如 https://api.example.com/v1）或完整接口地址。");
        if (target.IsRestrictedPlan)
            throw new SetupFailure("AI_ENDPOINT_PLAN_RESTRICTED", "此套餐地址限服务商许可的交互式工具使用。StepMark 通过应用后端调用，请填写按量付费或明确允许应用后端的地址和配套密钥。");
        var useExplicitEndpoint = provider == "compatible" || target.Url != presetEndpoint;
        Provider = useExplicitEndpoint ? "compatible" : provider;
        if (useExplicitEndpoint)
        {
            AllowedHost = target.Host;
            Endpoint = target.Url;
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

}
