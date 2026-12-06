using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class MainWindow
{
    private sealed record Preset(string Name, string Provider, string Model = "", string Endpoint = "");
    private sealed record AiDraft(int Choice, string Key = "", string Model = "", string Endpoint = "");
    private sealed record AiFields(ComboBox Choice, PasswordBox Key, TextBox Model, TextBox Endpoint);
    private static readonly Preset[] Presets = [
        new("保留已有设置", ""), new("暂不配置 AI", "disabled"),
        new("DeepSeek", "deepseek", "deepseek-flash", "https://api.deepseek.com/chat/completions"),
        new("通义千问 · 北京", "compatible", "qwen-plus", "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"),
        new("通义千问 · 新加坡", "compatible", "qwen-plus", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions"),
        new("智谱 GLM", "compatible", "glm-5.3-flash", "https://open.bigmodel.cn/api/paas/v4/chat/completions"),
        new("Kimi / Moonshot", "compatible", "kimi-k3", "https://api.moonshot.cn/v1/chat/completions"),
        new("Kimi / Moonshot 国际", "compatible", "kimi-k3", "https://api.moonshot.ai/v1/chat/completions"),
        new("OpenAI", "openai", "gpt-4.1-mini", "https://api.openai.com/v1/chat/completions"),
        new("OpenRouter", "openrouter", "openai/gpt-4.1-mini", "https://openrouter.ai/api/v1/chat/completions"),
        new("自定义兼容服务", "compatible")
    ];
    private static readonly string[] AiSuffixes = ["PROVIDER", "API_KEY", "MODEL", "ENDPOINT", "ALLOWED_HOST"];
    private static string[] AiEnvironmentKeys => [.. new[] { "ASSISTANT", "HABIT" }.SelectMany(p => AiSuffixes.Select(s => $"AI_{p}_{s}")), "DEEPSEEK_API_KEY"];
    private AiDraft assistantAi = new(0), habitAi = new(0);
    private bool? shareAiChanges;
    private bool ShareAiChanges => shareAiChanges ??
        !AiSuffixes.Any(suffix => !string.IsNullOrWhiteSpace(config!.Get($"AI_HABIT_{suffix}")));
    private AiFields assistantFields = null!, habitFields = null!;
    private TextBlock aiResult = null!;

    private void ResetAi() { assistantAi = new(0); habitAi = new(0); shareAiChanges = null; }

    private void AiPage()
    {
        SetPageTitle("AI 服务", "工作台和习惯分析可以分别设置服务商、模型和连接地址。连接测试可能产生一次实际费用。");
        var current = config!;
        var workbench = Card(PageBody);
        workbench.Children.Add(Paragraph("工作台 AI", strong: true));
        workbench.Children.Add(Paragraph("已保存  ·  " + ReadAiStatus(current, "assistant")));
        assistantFields = ProviderFields(workbench, "工作台", assistantAi);

        var habits = Card(PageBody);
        habits.Children.Add(Paragraph("习惯分析 AI", strong: true));
        habits.Children.Add(Paragraph("已保存  ·  " + ReadAiStatus(current, "habit")));
        var share = Checkbox(habits, "将工作台的修改同时应用到习惯分析", ShareAiChanges);
        var habitPanel = new StackPanel { Visibility = ShareAiChanges ? Visibility.Collapsed : Visibility.Visible };
        habitFields = ProviderFields(habitPanel, "习惯分析", habitAi);
        habits.Children.Add(habitPanel);
        share.Checked += (_, _) => UpdateSharing(true);
        share.Unchecked += (_, _) => UpdateSharing(false);

        var card = Card(PageBody);
        var proxy = current.Get("HTTPS_PROXY").Length > 0 || Environment.GetEnvironmentVariable("HTTPS_PROXY") is { Length: > 0 };
        card.Children.Add(Paragraph(proxy ? "代理 · 检测到 HTTPS 代理配置，连接测试会报告实际线路。" : "代理 · 浏览器系统代理或直连由 Node 网关判断。"));
        aiResult = Paragraph("可以完成部署后再测试。每次测试只发送一条合成消息。");
        card.Children.Add(aiResult);
        ActionRow(card, ("测试工作台连接", () => TestAiClickAsync("assistant", useForm: true)),
            ("测试习惯分析连接", () => TestAiClickAsync("habit", useForm: true)));

        void UpdateSharing(bool shareChanges)
        {
            shareAiChanges = shareChanges;
            habitPanel.Visibility = shareChanges ? Visibility.Collapsed : Visibility.Visible;
            dirty = true;
        }
    }

    private AiFields ProviderFields(Panel parent, string purpose, AiDraft draft)
    {
        var choice = Label(parent, purpose + "服务商", new ComboBox { ItemsSource = Presets.Select(x => x.Name), SelectedIndex = draft.Choice });
        var inputs = new StackPanel();
        parent.Children.Add(inputs);
        var key = Secret(inputs, purpose + " API Key", draft.Key);
        var model = Field(inputs, purpose + "模型 ID", draft.Model);
        var endpoint = Field(inputs, purpose + "完整 Chat Completions 地址", draft.Endpoint);
        endpoint.MaxLength = 512;
        void Update(bool changed)
        {
            var preset = Presets[Math.Max(0, choice.SelectedIndex)];
            inputs.Visibility = choice.SelectedIndex >= 2 ? Visibility.Visible : Visibility.Collapsed;
            endpoint.IsReadOnly = preset.Endpoint.Length > 0;
            endpoint.ToolTip = endpoint.IsReadOnly ? "此服务商使用预设地址。如需填写其他地址，请选择「自定义兼容服务」。" : null;
            if (!changed) return;
            key.Clear();
            model.Text = preset.Model;
            endpoint.Text = preset.Endpoint;
            dirty = true;
        }
        choice.SelectionChanged += (_, _) => Update(true);
        model.TextChanged += (_, _) => dirty = true;
        endpoint.TextChanged += (_, _) => dirty = true;
        Update(false);
        return new(choice, key, model, endpoint);
    }

    private void CaptureAiDraft()
    {
        static AiDraft Read(AiFields fields) => new(fields.Choice.SelectedIndex, fields.Key.Password, fields.Model.Text.Trim(),
            fields.Endpoint.Text.Trim());
        assistantAi = Read(assistantFields);
        habitAi = Read(habitFields);
    }

    private AiSetupSettings? SelectedAiSettings(string purpose)
    {
        var habit = purpose == "habit";
        var draft = habit && !ShareAiChanges ? habitAi : assistantAi;
        return draft.Choice <= 0 ? null : new(habit ? "习惯分析" : "工作台",
            Presets[draft.Choice].Provider, draft.Key, draft.Model, draft.Endpoint);
    }

    private void ReadAiForm()
    {
        CaptureAiDraft();
        config!.RequireNoOverrides(AiEnvironmentKeys, AiChanges());
    }

    private Dictionary<string, string?> AiChanges()
    {
        var updates = new Dictionary<string, string?>();
        SelectedAiSettings("assistant")?.WriteTo(updates, "ASSISTANT");
        SelectedAiSettings("habit")?.WriteTo(updates, "HABIT");
        return updates;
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
            if (useForm) CaptureAiDraft();
            var settings = useForm ? SelectedAiSettings(purpose) : null;
            var stagedChanges = new Dictionary<string, string?>();
            settings?.WriteTo(stagedChanges, purpose.ToUpperInvariant());
            var current = installation!.Config;
            current.RequireNoOverrides(AiEnvironmentKeys.Concat(["DATABASE_URL", "DIRECT_URL", "NODE_OPTIONS", "NODE_PATH"]), stagedChanges);
            if (settings?.Provider == "disabled" || settings is null && ReadAiStatus(current, purpose) is "未配置" or "已关闭")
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
            object? staged = settings is null ? null : new
            {
                provider = settings.Provider, key = settings.Key, model = settings.Model,
                endpoint = settings.Endpoint, allowedHost = settings.AllowedHost
            };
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
                    var fingerprint = AiFingerprint(current, purpose, stagedChanges);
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
