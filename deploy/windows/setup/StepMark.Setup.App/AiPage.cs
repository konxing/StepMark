using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class MainWindow
{
    private sealed record Preset(string Name, string Provider, string Model = "", string Endpoint = "");
    private sealed record AiDraft(int Choice, string Key = "", string Model = "", string Endpoint = "", string AllowedHost = "");
    private sealed record AiFields(ComboBox Choice, PasswordBox Key, TextBox Model, TextBox Endpoint, TextBox Host);
    private static readonly Preset[] Presets = [
        new("保留已有设置", ""), new("暂不配置 AI", "disabled"), new("DeepSeek", "deepseek", "deepseek-flash"),
        new("通义千问 · 北京", "compatible", "qwen-plus", "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"),
        new("通义千问 · 新加坡", "compatible", "qwen-plus", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions"),
        new("智谱 GLM", "compatible", "glm-5.3-flash", "https://open.bigmodel.cn/api/paas/v4/chat/completions"),
        new("Kimi / Moonshot", "compatible", "kimi-k3", "https://api.moonshot.cn/v1/chat/completions"),
        new("Kimi / Moonshot 国际", "compatible", "kimi-k3", "https://api.moonshot.ai/v1/chat/completions"),
        new("OpenAI", "openai", "gpt-4.1-mini"), new("OpenRouter", "openrouter", "openai/gpt-4.1-mini"), new("自定义兼容服务", "compatible")
    ];
    private static readonly string[] AiSuffixes = ["PROVIDER", "API_KEY", "MODEL", "ENDPOINT", "ALLOWED_HOST"];
    private static string[] AiEnvironmentKeys => [.. new[] { "ASSISTANT", "HABIT" }.SelectMany(p => AiSuffixes.Select(s => $"AI_{p}_{s}")), "DEEPSEEK_API_KEY"];
    private AiDraft assistantAi = new(0), habitAi = new(0);
    private bool separateAi;
    private AiFields assistantFields = null!, habitFields = null!;
    private Expander separate = null!;
    private TextBlock aiResult = null!;

    private void ResetAi() { assistantAi = new(0); habitAi = new(0); separateAi = false; }

    private void AiPage()
    {
        SetPageTitle("AI 服务", "可以保留配置、选择服务商或暂时关闭 AI。连接测试由你发起，并可能产生一次实际费用。");
        var card = Card(PageBody);
        var current = config!;
        card.Children.Add(Paragraph("已保存的工作台设置  ·  " + ReadAiStatus(current, "assistant")));
        card.Children.Add(Paragraph("已保存的习惯分析设置  ·  " + ReadAiStatus(current, "habit")));
        assistantFields = ProviderFields(card, "AI 服务商", assistantAi);
        card.Children.Add(Paragraph("默认将新设置用于工作台和后台习惯分析。OpenRouter 通过第三方路由，费用依具体模型。"));

        separate = new Expander { Header = "高级 · 为后台习惯分析单独设置服务商", IsExpanded = separateAi, Margin = new(0, 4, 0, 12) };
        var advanced = new StackPanel { Margin = new(0, 12, 0, 0) };
        separate.Content = advanced;
        habitFields = ProviderFields(advanced, "习惯分析服务商", habitAi);
        card.Children.Add(separate);
        var proxy = current.Get("HTTPS_PROXY").Length > 0 || Environment.GetEnvironmentVariable("HTTPS_PROXY") is { Length: > 0 };
        card.Children.Add(Paragraph(proxy ? "代理 · 检测到 HTTPS 代理配置，连接测试会报告实际线路。" : "代理 · 浏览器系统代理或直连由 Node 网关判断。"));
        aiResult = Paragraph("可以完成部署后再测试。每次测试只发送一条合成消息。");
        card.Children.Add(aiResult);
        ActionRow(card, ("测试工作台连接", () => TestAiClickAsync("assistant", useForm: true)),
            ("测试习惯分析连接", () => TestAiClickAsync("habit", useForm: true)));
    }

    private AiFields ProviderFields(Panel parent, string label, AiDraft draft)
    {
        var choice = Label(parent, label, new ComboBox { ItemsSource = Presets.Select(x => x.Name), SelectedIndex = draft.Choice });
        var inputs = new StackPanel();
        parent.Children.Add(inputs);
        var key = Secret(inputs, "API Key", draft.Key);
        var model = Field(inputs, "模型 ID", draft.Model);
        var advanced = new Expander { Header = "高级 · HTTPS 端点与域名", Margin = new(0, 4, 0, 12) };
        var endpoints = new StackPanel { Margin = new(0, 12, 0, 0) };
        advanced.Content = endpoints;
        inputs.Children.Add(advanced);
        var endpoint = Field(endpoints, "完整 Chat Completions 地址", draft.Endpoint);
        var host = Field(endpoints, "允许的域名", draft.AllowedHost);
        void Update(bool changed)
        {
            var preset = Presets[Math.Max(0, choice.SelectedIndex)];
            inputs.Visibility = choice.SelectedIndex >= 2 ? Visibility.Visible : Visibility.Collapsed;
            advanced.Visibility = preset.Provider == "compatible" ? Visibility.Visible : Visibility.Collapsed;
            endpoint.IsReadOnly = host.IsReadOnly = preset.Endpoint.Length > 0;
            if (!changed) return;
            key.Clear();
            model.Text = preset.Model;
            endpoint.Text = preset.Endpoint;
            host.Text = Uri.TryCreate(preset.Endpoint, UriKind.Absolute, out var uri) ? uri.Host : "";
            advanced.IsExpanded = preset.Provider == "compatible" && preset.Endpoint.Length == 0;
            dirty = true;
        }
        choice.SelectionChanged += (_, _) => Update(true);
        foreach (var field in new[] { model, endpoint, host }) field.TextChanged += (_, _) => dirty = true;
        Update(false);
        return new(choice, key, model, endpoint, host);
    }

    private void CaptureAiDraft()
    {
        static AiDraft Read(AiFields fields) => new(fields.Choice.SelectedIndex, fields.Key.Password, fields.Model.Text.Trim(),
            fields.Endpoint.Text.Trim(), fields.Host.Text.Trim());
        assistantAi = Read(assistantFields);
        habitAi = Read(habitFields);
        separateAi = separate.IsExpanded;
    }

    private static void RequireAiFields(AiDraft draft)
    {
        if (draft.Choice < 2) return;
        if (draft.Key.Length is < 1 or > 4096 || draft.Key.Any(c => c is < '!' or > '~' or '$' or '\\') ||
            !Regex.IsMatch(draft.Model, "^[A-Za-z0-9._:/-]{1,100}$", RegexOptions.CultureInvariant))
            throw new SetupFailure("AI_FIELDS", "请输入目标服务商的 API Key 和模型 ID。更换服务商时须重新输入 Key。");
        if (Presets[draft.Choice].Provider == "compatible" &&
            (!Uri.TryCreate(draft.Endpoint, UriKind.Absolute, out var uri) || uri.Scheme != "https" || uri.Port != 443 ||
                uri.HostNameType != UriHostNameType.Dns || uri.IsLoopback || !uri.Host.Contains('.') || uri.Host.EndsWith(".local") ||
                uri.Host.EndsWith(".internal") || uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0 ||
                !uri.AbsolutePath.EndsWith("/chat/completions", StringComparison.Ordinal) || !uri.Host.Equals(draft.AllowedHost, StringComparison.OrdinalIgnoreCase)))
            throw new SetupFailure("AI_ENDPOINT", "请输入 HTTPS 完整 Chat Completions 地址，允许域名须与地址完全匹配。");
    }

    private void ReadAiForm()
    {
        CaptureAiDraft();
        RequireAiFields(assistantAi);
        if (separateAi) RequireAiFields(habitAi);
        config!.RequireNoOverrides(AiEnvironmentKeys, AiChanges());
    }

    private Dictionary<string, string?> AiChanges()
    {
        var updates = new Dictionary<string, string?>();
        Add("ASSISTANT", assistantAi);
        Add("HABIT", separateAi ? habitAi : assistantAi);
        return updates;
        void Add(string purpose, AiDraft draft)
        {
            if (draft.Choice <= 0) return;
            var provider = Presets[draft.Choice].Provider;
            var prefix = $"AI_{purpose}_";
            updates[prefix + "PROVIDER"] = provider;
            updates[prefix + "API_KEY"] = provider == "disabled" ? "" : draft.Key;
            updates[prefix + "MODEL"] = provider == "disabled" ? "" : draft.Model;
            updates[prefix + "ENDPOINT"] = provider == "compatible" ? draft.Endpoint : "";
            updates[prefix + "ALLOWED_HOST"] = provider == "compatible" ? draft.AllowedHost.ToLowerInvariant() : "";
        }
    }

    private string ReadAiStatus(Configuration current, string purpose)
    {
        var provider = current.Get($"AI_{purpose.ToUpperInvariant()}_PROVIDER");
        if (provider == "disabled") return "已关闭";
        if (provider.Length == 0 && purpose == "assistant") provider = current.Get("AI_HABIT_PROVIDER");
        if (provider.Length == 0 && current.Get("DEEPSEEK_API_KEY").Length > 0) provider = "deepseek";
        if (provider.Length == 0) return "未配置";
        var fingerprint = AiFingerprint(current, purpose);
        if (fingerprint is not null && state?.Get("ai-" + purpose) is { State: StepState.Verified, Fingerprint: var saved } verified && fingerprint == saved)
            return $"{provider} · JSON 已验证 · {verified.Time.ToLocalTime():yyyy-MM-dd HH:mm}";
        return provider == "disabled" ? "已关闭" : $"{provider} · 已配置，待验证";
    }

    private static string? AiFingerprint(Configuration current, string purpose, IReadOnlyDictionary<string, string?>? updates = null)
    {
        var key = current.Get("RATE_LIMIT_SECRET");
        if (key.Length < 32) return null;
        string Read(string name) => updates is not null && updates.TryGetValue(name, out var staged) ? staged ?? "" : current.Get(name);
        string[] Group(string group) => AiSuffixes.Select(suffix => Read($"AI_{group}_{suffix}")).ToArray();
        var values = Group(purpose.ToUpperInvariant());
        if (values.All(string.IsNullOrWhiteSpace) && purpose == "assistant") values = Group("HABIT");
        if (values.All(string.IsNullOrWhiteSpace) || (values[0] == "deepseek" && string.IsNullOrWhiteSpace(values[1])))
            values[1] = Read("DEEPSEEK_API_KEY");
        return Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), JsonSerializer.SerializeToUtf8Bytes(values)));
    }

    private Task TestAiClickAsync(string purpose, bool useForm)
    {
        return BusyAsync(async ct =>
        {
            AiDraft? draft = null;
            if (useForm)
            {
                ReadAiForm();
                draft = purpose == "habit" && separateAi ? habitAi : assistantAi;
            }
            var current = installation!.Config;
            current.RequireNoOverrides(AiEnvironmentKeys.Concat(["DATABASE_URL", "DIRECT_URL", "NODE_OPTIONS", "NODE_PATH"]));
            if (draft?.Choice == 1 || (draft is null or { Choice: 0 }) && ReadAiStatus(current, purpose) is "未配置" or "已关闭")
            {
                Feedback.Text = "该用途的 AI 服务尚未启用。";
                return;
            }
            if (database?.Ready != true || current.Get("DATABASE_URL").Length == 0 ||
                !File.Exists(installation.At("node_modules/tsx/package.json")) || current.Get("DATABASE_URL") != target?.DatabaseUrl)
            {
                Feedback.Text = "请先完成安装并保存、验证数据库。完成页可发起连接测试。";
                return;
            }
            if (MessageBox.Show(this, "将向目标服务商发送一次短合成请求，可能产生少量费用。继续？", "确认测试 AI 连接",
                    MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;

            using var installerLock = state!.Acquire();
            object? staged = draft is { Choice: >= 2 } ? new
            {
                provider = Presets[draft.Choice].Provider, key = draft.Key, model = draft.Model,
                endpoint = draft.Endpoint, allowedHost = draft.AllowedHost
            } : null;
            var result = await ProcessRunner.RunAsync(build!.Node!, ["--import", "tsx", "apps/web/scripts/check-ai.ts", "--test", "--stdin"],
                installation.Root, ct, JsonSerializer.Serialize(new { purpose, config = staged }), timeout: TimeSpan.FromSeconds(40));
            try
            {
                using var reply = JsonDocument.Parse(result.Stdout);
                var data = reply.RootElement;
                var code = data.GetProperty("code").GetString();
                var status = data.GetProperty("status").GetString();
                if (result.ExitCode == 0 && status == "verified")
                {
                    var fingerprint = AiFingerprint(current, purpose, draft is { Choice: >= 2 } ? AiChanges() : null);
                    if (fingerprint is not null) await state.RecordAsync("ai-" + purpose, StepState.Verified, "AI_VERIFIED", fingerprint);
                    ShowSuccess("连接成功，服务商已返回合格的结构化 JSON。");
                    Report("ai-" + purpose, "AI_VERIFIED", "Verified");
                    return;
                }
                Feedback.Text = DescribeAiError(code);
                Report("ai-" + purpose, code is not null && code.Length <= 80 && code.All(c => char.IsAsciiLetterUpper(c) || c == '_') ? code : "AI_FAILED", "Failed");
            }
            catch (JsonException) { Feedback.Text = "诊断程序未返回有效结果。请检查项目依赖和配置。"; }
        });
    }

    private static string DescribeAiError(string? code) => code switch
    {
        "AI_AUTHENTICATION_FAILED" => "认证失败。请检查目标服务商的 API Key。",
        "AI_INSUFFICIENT_BALANCE" => "余额不足，请检查服务商账户。",
        "AI_RATE_LIMITED" or "AI_CAPACITY_EXCEEDED" or "AI_DAILY_LIMIT" => "请求受限，请检查服务商或 StepMark 的限额。",
        "AI_CUSTOM_PROXY_UNSUPPORTED" => "自定义端点需要直连。请检查代理和 NO_PROXY 设置。",
        "AI_ENDPOINT_NETWORK_BLOCKED" or "AI_NETWORK_BLOCKED" or "AI_ENDPOINT_INVALID" => "网关拒绝此域名或地址，请检查端点。",
        "AI_DIAGNOSTIC_NEEDS_DATABASE" or "AI_DIAGNOSTIC_ADMISSION_FAILED" => "无法验证数据库或 AI 调用额度，请先完成部署。",
        "AI_MODEL_UNAVAILABLE" or "AI_RESPONSE_INVALID" or "AI_RESPONSE_INVALID_JSON" or "AI_RESPONSE_INCOMPLETE" => "模型或参数不兼容。请更换支持结构化 JSON 的模型。",
        "AI_TIMEOUT" or "AI_DNS_FAILED" or "AI_CONNECTION_FAILED" or "AI_CONNECTION_REFUSED" or "AI_TLS_FAILED" or "AI_PROXY_INVALID" or
            "AI_PROXY_AUTHENTICATION_FAILED" or "AI_NETWORK" => "网络或代理连接失败。请检查 DNS、代理和超时。",
        _ => "AI 连接未通过。请检查 API Key、模型、端点和网络，详细代码可从诊断导出。"
    };
}
