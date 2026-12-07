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
    private sealed record AiDraft(int Choice, string Key = "", string Model = "", string Endpoint = "");
    private sealed record AiFields(ComboBox Choice, PasswordBox Key, TextBox Model, TextBox Endpoint);
    private static IReadOnlyList<AiProviderPreset> Presets => AiEndpoint.Presets;
    private static readonly string[] AiSuffixes = ["PROVIDER", "API_KEY", "MODEL", "ENDPOINT", "ALLOWED_HOST"];
    private static string[] AiEnvironmentKeys => [.. new[] { "ASSISTANT", "HABIT" }.SelectMany(p => AiSuffixes.Select(s => $"AI_{p}_{s}")), "DEEPSEEK_API_KEY"];
    private AiDraft assistantAi = new(0), habitAi = new(0);
    private bool? shareAiChanges;
    private bool ShareAiChanges => shareAiChanges ??
        !AiSuffixes.Any(suffix => !string.IsNullOrWhiteSpace(config!.Get($"AI_HABIT_{suffix}")));
    private AiFields assistantFields = null!, habitFields = null!;
    private readonly Dictionary<string, Action> refreshAiStatus = new(2);
    private TextBlock? aiResult;

    private void ResetAi() { assistantAi = new(0); habitAi = new(0); shareAiChanges = null; }

    private void AiPage()
    {
        aiResult = null;
        SetPageTitle("AI 服务", "可以直接粘贴服务商提供的 API 地址。工作台与习惯分析可共用或分别配置。");
        var current = config!;
        var workbench = Card(PageBody);
        workbench.Children.Add(Paragraph("工作台 AI", strong: true));
        workbench.Children.Add(AiStatusLabel("assistant", "已保存"));
        assistantFields = ProviderFields(workbench, "工作台", assistantAi);

        var habits = Card(PageBody);
        habits.Children.Add(Paragraph("习惯分析 AI", strong: true));
        habits.Children.Add(AiStatusLabel("habit", "已保存"));
        var share = Checkbox(habits, "将工作台的修改同时应用到习惯分析", ShareAiChanges);
        var habitPanel = new StackPanel { Visibility = ShareAiChanges ? Visibility.Collapsed : Visibility.Visible };
        habitFields = ProviderFields(habitPanel, "习惯分析", habitAi);
        habits.Children.Add(habitPanel);
        share.Checked += (_, _) => UpdateSharing(true);
        share.Unchecked += (_, _) => UpdateSharing(false);

        var card = Card(PageBody);
        var proxy = current.Get("HTTPS_PROXY").Length > 0 || Environment.GetEnvironmentVariable("HTTPS_PROXY") is { Length: > 0 };
        card.Children.Add(Paragraph(proxy ? "代理 · 检测到 HTTPS 代理配置，连接测试会报告实际线路。" : "代理 · 浏览器系统代理或直连由 Node 网关判断。"));
        aiResult = Paragraph("连接测试发送一条合成消息，服务商可能计费。");
        card.Children.Add(aiResult);
        ActionRow(card, ("测试工作台连接", () => TestAiClickAsync("assistant", useForm: true)),
            ("测试习惯分析连接", () => TestAiClickAsync("habit", useForm: true)));

        void UpdateSharing(bool shareChanges)
        {
            shareAiChanges = shareChanges;
            habitPanel.Visibility = shareChanges ? Visibility.Collapsed : Visibility.Visible;
            InvalidateAiTest();
        }
    }

    private AiFields ProviderFields(Panel parent, string purpose, AiDraft draft)
    {
        var choice = Label(parent, purpose + "服务商", new ComboBox { ItemsSource = Presets.Select(x => x.Label), SelectedIndex = draft.Choice });
        var inputs = new StackPanel();
        parent.Children.Add(inputs);
        var key = Secret(inputs, purpose + " API Key", draft.Key);
        var model = Field(inputs, purpose + "模型 ID", draft.Model);
        var endpoint = Field(inputs, purpose + " API 地址", draft.Endpoint);
        endpoint.MaxLength = 512;
        inputs.Children.Add(Paragraph("支持服务商提供的 HTTPS 基础地址或完整接口地址。"));
        var actual = Paragraph("");
        inputs.Children.Add(actual);
        void RefreshEndpoint()
        {
            var target = AiEndpoint.Normalize(endpoint.Text);
            var secret = key.Password;
            if (target is null && string.IsNullOrWhiteSpace(endpoint.Text)) actual.Text = "";
            else if (target is null) actual.Text = "请检查 API 地址，例如 https://api.example.com/v1。";
            else if (target.IsRestrictedPlan) actual.Text = DescribeAiError("AI_ENDPOINT_PLAN_RESTRICTED");
            else if (secret.Length > 0 && target.Url.Contains(secret, StringComparison.OrdinalIgnoreCase) ||
                System.Text.RegularExpressions.Regex.IsMatch(target.Url, @"(?:^|[/:.])sk-[a-z0-9._-]{10,}", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                actual.Text = "地址已解析。请将 API Key 单独填在密钥栏。";
            else actual.Text = "实际请求地址  ·  " + target.Url;
            actual.Visibility = actual.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        }
        void Update(bool changed)
        {
            var preset = Presets[Math.Max(0, choice.SelectedIndex)];
            inputs.Visibility = choice.SelectedIndex >= 2 ? Visibility.Visible : Visibility.Collapsed;
            if (changed)
            {
                key.Clear();
                model.Text = preset.Model;
                endpoint.Text = preset.Endpoint;
                InvalidateAiTest();
            }
            RefreshEndpoint();
        }
        choice.SelectionChanged += (_, _) => Update(true);
        model.TextChanged += (_, _) => InvalidateAiTest();
        endpoint.TextChanged += (_, _) => { RefreshEndpoint(); InvalidateAiTest(); };
        key.PasswordChanged += (_, _) => { RefreshEndpoint(); InvalidateAiTest(); };
        Update(false);
        return new(choice, key, model, endpoint);
    }

    private void InvalidateAiTest()
    {
        dirty = true;
        if (aiResult is not null) aiResult.Text = "当前输入已修改，连接待验证。";
        Feedback.Text = "";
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
        if (draft.Choice <= 0) return null;
        var preset = Presets[draft.Choice];
        return new(habit ? "习惯分析" : "工作台", preset.Provider, draft.Key, draft.Model, draft.Endpoint, preset.Endpoint);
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

    private TextBlock AiStatusLabel(string purpose, string label)
    {
        var text = Paragraph("");
        void Refresh() => text.Text = label + "  ·  " + ReadAiStatus(config!, purpose);
        refreshAiStatus[purpose] = Refresh;
        Refresh();
        return text;
    }

    private string ReadAiStatus(Configuration current, string purpose)
    {
        var prefix = SavedAiPrefix(current, purpose);
        var provider = current.Get(prefix + "PROVIDER");
        if (provider == "disabled") return "已关闭";
        if (SavedAiEndpointIssue(current, purpose) is { } issue) return DescribeAiError(issue);
        if (provider.Length == 0 && current.Get("DEEPSEEK_API_KEY").Length > 0) provider = "deepseek";
        if (provider.Length == 0) return "未配置";
        if (AiFingerprint(current, purpose) is { } fingerprint)
        {
            var id = "ai-" + purpose;
            var record = state?.Get(id);
            if (record?.Fingerprint != fingerprint) record = state?.Get(id + "-draft");
            if (record is { } && record.Fingerprint == fingerprint)
            {
                if (record.State == StepState.Verified) return $"{provider} · 连接测试 JSON 已验证 · {record.Time.ToLocalTime():yyyy-MM-dd HH:mm}";
                if (record.State == StepState.Failed) return $"{provider} · 最近一次连接测试失败 · {record.Time.ToLocalTime():yyyy-MM-dd HH:mm}";
            }
        }
        return $"{provider} · 已配置，待验证";
    }

    private static string SavedAiPrefix(Configuration current, string purpose) =>
        purpose == "assistant" && AiSuffixes.Any(suffix => !string.IsNullOrWhiteSpace(current.Get("AI_ASSISTANT_" + suffix)))
            ? "AI_ASSISTANT_" : "AI_HABIT_";

    private static string? SavedAiEndpointIssue(Configuration current, string purpose)
    {
        var prefix = SavedAiPrefix(current, purpose);
        if (current.Get(prefix + "PROVIDER").Trim() != "compatible") return null;
        var target = AiEndpoint.Normalize(current.Get(prefix + "ENDPOINT"));
        if (target is null) return "AI_ENDPOINT_INVALID";
        if (!target.Host.Equals(current.Get(prefix + "ALLOWED_HOST").Trim(), StringComparison.OrdinalIgnoreCase))
            return "AI_ENDPOINT_HOST_MISMATCH";
        return target.IsRestrictedPlan ? "AI_ENDPOINT_PLAN_RESTRICTED" : null;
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

    private async Task RecordAiTestResultAsync(Configuration current, string purpose, IReadOnlyDictionary<string, string?> stagedChanges,
        StepState status, string code)
    {
        if (AiFingerprint(current, purpose, stagedChanges) is not { } fingerprint) return;
        var records = state!;
        var id = "ai-" + purpose;
        var draftId = id + "-draft";
        var draft = records.Get(draftId);
        var savedFingerprint = AiFingerprint(current, purpose);
        // Reuse the matching slot. Keep the result for saved settings when testing a different draft.
        if (records.Get(id)?.Fingerprint != fingerprint &&
            (draft?.Fingerprint == fingerprint || (fingerprint != savedFingerprint && draft?.Fingerprint != savedFingerprint)))
            id = draftId;
        await records.RecordAsync(id, status, code, fingerprint);
        foreach (var refresh in refreshAiStatus.Values) refresh();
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
            if (settings is null && SavedAiEndpointIssue(current, purpose) is { } endpointIssue)
            {
                Feedback.Text = DescribeAiError(endpointIssue);
                Report("ai-" + purpose, endpointIssue, "Failed");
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
            if (!current.DestinationMatches()) throw new SetupFailure("CONFIG_CHANGED", "配置在检查期间已更改。请重新检查。");
            state = installation.State;
            if (aiResult is not null) aiResult.Text = "正在发送一条连接测试。";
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
                if (aiResult is not null) aiResult.Text = FormatAiDiagnostic(data, purpose);
                if (result.ExitCode == 0 && status == "verified")
                {
                    await RecordAiTestResultAsync(current, purpose, stagedChanges, StepState.Verified, "AI_VERIFIED");
                    ShowSuccess("连接成功，服务商已返回合格的结构化 JSON。");
                    Report("ai-" + purpose, "AI_VERIFIED", "Verified");
                    return;
                }
                var failureCode = SafeAiDiagnosticCode(code);
                await RecordAiTestResultAsync(current, purpose, stagedChanges, StepState.Failed, failureCode);
                Feedback.Text = DescribeAiError(code);
                Report("ai-" + purpose, failureCode, "Failed");
            }
            catch (JsonException)
            {
                if (aiResult is not null) aiResult.Text = "";
                Feedback.Text = "诊断程序未返回有效结果。请检查项目依赖和配置。";
            }
        });
    }

    private static string FormatAiDiagnostic(JsonElement result, string purpose)
    {
        static string? Read(JsonElement data, string key) => data.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String
            ? field.GetString() : null;
        var lines = new List<string> { purpose == "habit" ? "习惯分析连接诊断" : "工作台连接诊断" };
        if (result.TryGetProperty("target", out var target) && target.ValueKind == JsonValueKind.Object)
        {
            if (Read(target, "provider") is { } provider) lines.Add("服务商 · " + provider);
            if (Read(target, "model") is { } model) lines.Add("模型 · " + model);
            if (Read(target, "endpoint") is { } endpoint) lines.Add("实际请求地址 · " + endpoint);
        }
        var network = Read(result, "network") switch
        {
            "direct" => "直接连接", "environment_proxy" => "环境变量代理", "windows_proxy" => "Windows 系统代理", _ => null
        };
        if (network is not null) lines.Add("线路 · " + network);
        if (result.TryGetProperty("httpStatus", out var http) && http.ValueKind == JsonValueKind.Number && http.TryGetInt32(out var status))
            lines.Add("HTTP 状态 · " + status);
        if (Read(result, "providerCode") is { } code) lines.Add("服务商代码 · " + code);
        if (result.TryGetProperty("elapsedMs", out var duration) && duration.ValueKind == JsonValueKind.Number && duration.TryGetInt32(out var ms))
            lines.Add($"耗时 · {ms} 毫秒");
        if (Read(result, "status") == "verified") lines.Add("结构化输出验证成功");
        else
        {
            if (result.TryGetProperty("authenticated", out var authenticated) && authenticated.ValueKind == JsonValueKind.True)
                lines.Add("已收到成功的 HTTP 响应，连接验证尚未完成。");
            var stage = Read(result, "stage") switch
            {
                "endpoint" => "地址解析", "policy" => "安全策略", "proxy" => "代理", "dns" => "DNS", "tls" => "TLS",
                "network" => "网络", "authentication" => "API 鉴权", "provider_access" => "服务商权限与额度",
                "model_or_endpoint" => "模型与接口", "provider_response" => "服务商响应", "structured_output" => "结构化输出",
                "admission" => "调用额度", _ => "配置"
            };
            lines.Add("失败阶段 · " + stage);
            lines.Add("诊断代码 · " + SafeAiDiagnosticCode(Read(result, "code")));
        }
        return string.Join("\n", lines);
    }

    private static string SafeAiDiagnosticCode(string? code) => code is { Length: > 0 and <= 80 } &&
        code.All(c => char.IsAsciiLetterUpper(c) || c == '_') ? code : "AI_FAILED";

    private static string DescribeAiError(string? code) => code switch
    {
        "AI_AUTHENTICATION_FAILED" => "API 鉴权失败（401）。请核对密钥与服务地址是否配套。",
        "AI_PROVIDER_ACCESS_DENIED" => "服务商拒绝访问（403）。请检查模型权限、套餐及访问限制。",
        "AI_ENDPOINT_OR_MODEL_UNAVAILABLE" => "服务商返回 404。请核对实际接口路径和模型 ID。",
        "AI_INSUFFICIENT_BALANCE" => "余额不足，请检查服务商账户。",
        "AI_RATE_LIMITED" or "AI_CAPACITY_EXCEEDED" or "AI_DAILY_LIMIT" => "请求受限，请检查服务商或 StepMark 的限额。",
        "AI_CUSTOM_PROXY_UNSUPPORTED" => "自定义端点需要直连。请核对 HTTPS 代理及该域名的 NO_PROXY 设置。",
        "AI_ENDPOINT_PLAN_RESTRICTED" => "此套餐地址限服务商许可的交互式工具使用。StepMark 通过应用后端调用，请使用允许应用后端的地址和配套密钥。",
        "AI_ENDPOINT_HOST_MISMATCH" => "API 地址与原授权域名不一致，请重新填写地址并确认保存。",
        "AI_ENDPOINT_INVALID" => "请填写 HTTPS 基础地址或完整的 Chat Completions 地址。",
        "AI_PROVIDER_NOT_CONFIGURED" => "请补全所选服务商的 API 地址、密钥和模型 ID。",
        "AI_ENDPOINT_NETWORK_BLOCKED" or "AI_NETWORK_BLOCKED" => "网关拒绝此网络地址，请核对地址和 DNS 设置。",
        "AI_DIAGNOSTIC_NEEDS_DATABASE" or "AI_DIAGNOSTIC_ADMISSION_FAILED" => "无法验证数据库或 AI 调用额度，请先完成部署。",
        "AI_MODEL_UNAVAILABLE" => "服务商拒绝当前模型或请求参数，请核对模型 ID 和接口要求。",
        "AI_RESPONSE_INVALID" => "服务商回复缺少标准的 Chat Completions 响应结构。",
        "AI_RESPONSE_CONTENT_INVALID" => "服务商未返回符合接口约定的模型正文。",
        "AI_RESPONSE_INVALID_JSON" => "服务商回复无法解析为有效的 JSON。",
        "AI_RESPONSE_INCOMPLETE" => "服务商未报告模型正常结束，连接验证尚未完成。",
        "AI_RESPONSE_TRUNCATED" => "服务商报告生成达到长度限制，回复被截断。",
        "AI_RESPONSE_TOO_LARGE" => "服务商回复超过连接测试的大小上限。",
        "AI_RESPONSE_UNEXPECTED_JSON" => "模型返回了有效 JSON，字段与连接测试要求不符。",
        "AI_DNS_FAILED" => "无法解析 AI 域名，请检查 DNS 和代理。",
        "AI_TLS_FAILED" => "HTTPS 证书验证失败，请检查系统时间和代理证书。",
        "AI_TIMEOUT" => "连接或模型回复超时，请检查网络后重试。",
        "AI_PROXY_INVALID" or "AI_PROXY_AUTHENTICATION_FAILED" or "AI_PROXY_RUNTIME_UNSUPPORTED" => "代理配置或认证失败，请核对 Windows 和环境变量的代理设置。",
        "AI_CONNECTION_FAILED" or "AI_CONNECTION_REFUSED" or "AI_NETWORK" => "网络连接失败，请检查服务商和代理。",
        "AI_UPSTREAM_FAILED" => "服务商暂时未能处理请求，请检查 HTTP 状态后重试。",
        _ => "AI 连接未通过。请检查 API Key、模型、端点和网络，详细代码可从诊断导出。"
    };
}
