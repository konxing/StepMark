using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;
using StepMark.Setup.Tests;
using System.Text.Json;

if (args is [ProcessRunner.BrokerArgument]) return ProcessRunner.RunBroker();
if (args is [BuildCpuLimitSmoke.ChildArgument]) return BuildCpuLimitSmoke.ReportChild();
if (args is ["--echo-owned-process"])
{
    Console.Write(await Console.In.ReadToEndAsync());
    return 7;
}
if (args is ["--wait-owned-process", var marker])
{
    var pending = marker + ".tmp";
    await File.WriteAllTextAsync(pending, Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture));
    File.Move(pending, marker);
    await Task.Delay(Timeout.InfiniteTimeSpan);
    return 0;
}
if (args is ["--crash-fixture-parent", var crashRoot])
{
    await CrashRecoveryIntegration.WaitForTerminationAsync(crashRoot);
    return 1;
}
if (args.Contains("--database-integration"))
{
    await DatabaseIntegration.RunAsync();
    return 0;
}
if (args is ["--prepare-wizard-upgrade", var wizardFixture])
{
    await DatabaseIntegration.PrepareWizardUpgradeAsync(wizardFixture);
    return 0;
}
if (args is ["--verify-wizard-upgrade", var completedFixture])
{
    await DatabaseIntegration.VerifyWizardUpgradeAsync(completedFixture);
    return 0;
}
if (args is ["--source-build-integration", var sourceRoot])
{
    await SourceBuildIntegration.RunAsync(sourceRoot);
    return 0;
}
if (args is ["--source-download-integration"])
{
    await SourceDownloadIntegration.RunAsync();
    return 0;
}
if (args is ["--match-release-integration", var sourcePath, var releasePath, var manifestPin])
{
    var source = Installation.Open(sourcePath, "3.7.2");
    var release = Installation.Open(releasePath, "3.7.2");
    var match = await MatchingRelease.VerifyAsync(source, release, manifestPin, CancellationToken.None);
    Console.WriteLine($"Source/release match: {match.Code}");
    return match.IsReady ? 0 : 1;
}

var scratch = Path.Combine(Path.GetTempPath(), "StepMark 测试 " + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(scratch);
try
{
    await MatchingReleaseSmoke.RunAsync();
    var state = new InstallState(scratch, "test", scratch);
    using (state.Acquire())
    {
        var denied = false;
        try { using var second = state.Acquire(); }
        catch (SetupFailure error) when (error.Code == "INSTALL_BUSY") { denied = true; }
        Require(denied, "A second installer must fail to acquire the root lock.");
        var applies = 0;
        var first = new InstallStep("npm", "npm", _ => Task.FromResult(applies == 0 ? Probe.Needs("BUILD", "build") : Probe.Ready("ready", "test")),
            _ => { applies++; return Task.CompletedTask; });
        var items = new List<PlanItem>();
        var plan = new InstallPlan([first]);
        await plan.RunAsync(state, new Collector(items), CancellationToken.None);
        await plan.RunAsync(state, new Collector(items), CancellationToken.None);
        Require(applies == 1 && items.Last().Probe.State == StepState.SkippedVerified, "Fresh probe must skip prior successful work.");
        var failed = new InstallStep("fail", "fail", _ => Task.FromResult(Probe.Needs("NEEDS", "needs")), _ => Task.CompletedTask);
        try { await new InstallPlan([failed, first]).RunAsync(state, new Collector(items), CancellationToken.None); }
        catch (SetupFailure error) when (error.Code == "NEEDS") { }
        Require(state.Get("fail")?.State == StepState.Failed && items.Last().Id == "fail", "Verify failure must stop later steps.");
        using var cancel = new CancellationTokenSource();
        var critical = new InstallStep("critical", "critical", _ => Task.FromResult(cancel.IsCancellationRequested ? Probe.Ready("ended") : Probe.Needs("WORK", "work")),
            token => { cancel.Cancel(); Require(!token.IsCancellationRequested, "Critical section must finish."); return Task.CompletedTask; }, true);
        try { await new InstallPlan([critical, failed]).RunAsync(state, new Collector(items), cancel.Token); }
        catch (OperationCanceledException) { }
        Require(state.Get("critical")?.State == StepState.Verified && state.Get("fail")?.State == StepState.Failed, "Cancellation after critical work must stop the next step and preserve its journal.");
        try { await new InstallPlan([failed]).RunAsync(state, new Collector(items), CancellationToken.None, new HashSet<string>()); }
        catch (SetupFailure error) when (error.Code == "PLAN_CHANGED") { }
        Require(items.Last().Probe.Code == "PLAN_CHANGED" && state.Get("fail")?.Code == "NEEDS", "A read-only preview cannot gain a write authorization.");
    }

    await File.WriteAllTextAsync(Path.Combine(state.DirectoryPath, "state.json"), "truncated {");
    Require(new InstallState(scratch, "test", scratch).Get("npm") is null, "A corrupted journal must be rebuildable from probes.");
    Require(!Installation.RelativePath("a/../secret") && !Installation.RelativePath("a/file:stream") && Installation.RelativePath("目录/with space.txt"), "Release path guards must reject traversal and streams.");
    using (var definitions = typeof(Collector).Assembly.GetManifestResourceStream("StepMark.AiEndpointCases"))
    using (var cases = JsonDocument.Parse(definitions!))
    {
        foreach (var pair in cases.RootElement.GetProperty("valid").EnumerateArray())
        {
            var result = AiEndpoint.Normalize(pair[0].GetString()!);
            Require(result?.Url == pair[1].GetString() && result == AiEndpoint.Normalize(result!.Url),
                "The shared endpoint fixture must normalize idempotently.");
        }
        foreach (var endpoint in cases.RootElement.GetProperty("invalid").EnumerateArray())
            Require(AiEndpoint.Normalize(endpoint.GetString()!) is null, "An unsafe or ambiguous URL must fail in the setup form.");
        foreach (var endpoint in cases.RootElement.GetProperty("restricted").EnumerateArray())
        {
            Require(AiEndpoint.Normalize(endpoint.GetString()!) is { IsRestrictedPlan: true }, "A paid plan URL must be classified before connecting.");
            var refused = false;
            try { _ = new AiSetupSettings("工作台", "compatible", "synthetic-key", "qwen4-max", endpoint.GetString()!); }
            catch (SetupFailure error) when (error.Code == "AI_ENDPOINT_PLAN_RESTRICTED") { refused = true; }
            Require(refused, "An interactive-only plan must not be saved for the application backend.");
        }
        Require(AiEndpoint.Normalize("https://api.example.com/" + new string('a', 177) + "/v1") is not null &&
            AiEndpoint.Normalize("https://api.example.com/" + new string('a', 178) + "/v1") is null,
            "Normalize within the endpoint's path length boundary.");
        Console.WriteLine("PASS shared AI endpoint normalization, security and plan policy.");
    }

    if (OperatingSystem.IsWindows())
    {
        await PostgreSqlServiceIdentitySmoke.RunAsync();
        await DesktopClientSmoke.RunAsync(Path.Combine(scratch, "desktop-client"));
        var web = Path.Combine(scratch, "apps", "web");
        Directory.CreateDirectory(web);
        var file = Path.Combine(web, ".env.local");
        await File.WriteAllTextAsync(file, "# keep\nRATE_LIMIT_SECRET=keep-this\nAI_HABIT_PROVIDER=deepseek # old\nAI_HABIT_API_KEY='old#test'\nAPP_ORIGIN=http://127.0.0.1:8080\n");
        var config = new Configuration(scratch, false);
        await config.SaveAsync(new Dictionary<string, string?> { ["AI_HABIT_PROVIDER"] = "disabled", ["AI_HABIT_API_KEY"] = "" }, CancellationToken.None);
        var saved = new Configuration(scratch, false);
        Require(saved.Get("AI_HABIT_PROVIDER") == "disabled" && saved.Get("AI_HABIT_API_KEY") == "" && saved.Get("RATE_LIMIT_SECRET") == "keep-this", "Configuration merge must preserve unrelated assignments.");
        Require((await File.ReadAllTextAsync(file)).Contains("# old") && Directory.GetFiles(web, ".env.setup-backup-*").Length == 1,
            "Configuration must preserve comments and a backup.");
        const string openAiEndpoint = "https://api.openai.com/v1/chat/completions";
        var namedSettings = new AiSetupSettings("工作台", "openai", "assistant-fixture-key", "assistant-model", openAiEndpoint, openAiEndpoint);
        Require(namedSettings.Provider == "openai", "The built-in address must keep the named provider.");
        const string workbenchBase = "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1";
        var assistantSettings = new AiSetupSettings("工作台", "openai", "assistant-fixture-key", "assistant-model",
            workbenchBase, openAiEndpoint);
        var habitSettings = new AiSetupSettings("习惯分析", "compatible", "habit-fixture-key", "habit-model",
            "https://habits.example.org/compatible-mode/v1/chat/completions");
        var aiChanges = new Dictionary<string, string?>();
        assistantSettings.WriteTo(aiChanges, "ASSISTANT");
        habitSettings.WriteTo(aiChanges, "HABIT");
        await saved.SaveAsync(aiChanges, CancellationToken.None);
        var separateAi = new Configuration(scratch, false);
        Require(separateAi.Get("AI_ASSISTANT_PROVIDER") == "compatible" &&
            separateAi.Get("AI_ASSISTANT_ENDPOINT") == workbenchBase + "/chat/completions" &&
            separateAi.Get("AI_ASSISTANT_ALLOWED_HOST") == "token-plan.maas.qianwenaiapi.com" &&
            separateAi.Get("AI_ASSISTANT_API_KEY") == "assistant-fixture-key" &&
            separateAi.Get("AI_HABIT_ENDPOINT") == habitSettings.Endpoint &&
            separateAi.Get("AI_HABIT_ALLOWED_HOST") == "habits.example.org" &&
            separateAi.Get("AI_HABIT_API_KEY") == "habit-fixture-key", "Each AI purpose must save its own endpoint, host and key.");
        aiChanges.Clear();
        new AiSetupSettings("工作台", "disabled", "", "", "").WriteTo(aiChanges, "ASSISTANT");
        await separateAi.SaveAsync(aiChanges, CancellationToken.None);
        var habitUnchanged = new Configuration(scratch, false);
        Require(habitUnchanged.Get("AI_ASSISTANT_ALLOWED_HOST") == "" && habitUnchanged.Get("AI_HABIT_ENDPOINT") == habitSettings.Endpoint &&
            habitUnchanged.Get("AI_HABIT_ALLOWED_HOST") == habitSettings.AllowedHost, "Changing the workbench must preserve the saved habit endpoint.");
        foreach (var unsafeEndpoint in new[] { "http://habits.example.org/v1/chat/completions", "https://127.0.0.1/v1/chat/completions",
            "https://service.internal/v1/chat/completions", "https://habits.example.org/v1/chat/completions?key=fixture",
            "https://habits.example.org/v1/not-a-completion" })
        {
            var rejected = false;
            try { _ = new AiSetupSettings("习惯分析", "compatible", "habit-fixture-key", "habit-model", unsafeEndpoint); }
            catch (SetupFailure error) when (error.Code == "AI_ENDPOINT") { rejected = true; }
            Require(rejected, "Deriving the host must still reject disallowed endpoints.");
        }
        Console.WriteLine("PASS separate AI endpoints, derived hosts, preserved habit settings and endpoint validation.");
        var result = await ProcessRunner.RunAsync(Environment.ProcessPath!, ["--echo-owned-process"], scratch, CancellationToken.None, input: "消息", timeout: TimeSpan.FromSeconds(20));
        Require(result.ExitCode == 7 && result.Stdout == "消息", "Owned child pipes must carry UTF-8 and preserve status.");
        await BuildCpuLimitSmoke.RunAsync(scratch);
        var ownedMarker = Path.Combine(scratch, "owned-pid");
        using var interrupt = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var waiting = ProcessRunner.RunAsync(Environment.ProcessPath!, ["--wait-owned-process", ownedMarker], scratch, interrupt.Token);
        bool ChildStarted() => File.Exists(ownedMarker) && new FileInfo(ownedMarker).Length > 0;
        for (var i = 0; i < 120 && !ChildStarted(); i++) await Task.Delay(100);
        Require(ChildStarted(), "Owned child must have started before the cancellation check.");
        var pid = int.Parse(await File.ReadAllTextAsync(ownedMarker), System.Globalization.CultureInfo.InvariantCulture);
        using var owned = System.Diagnostics.Process.GetProcessById(pid);
        interrupt.Cancel();
        var cancelled = false;
        try { await waiting; }
        catch (OperationCanceledException) when (interrupt.IsCancellationRequested) { cancelled = true; }
        Require(cancelled, "The interrupted operation must report cancellation.");
        await owned.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
        await CrashRecoveryIntegration.RunAsync(Path.Combine(scratch, "crash-recovery"));
    }
    Console.WriteLine("Setup state, cancellation, configuration, path guards and owned process checks passed.");
    return 0;
}
finally { Directory.Delete(scratch, recursive: true); }

static void Require(bool test, string message) { if (!test) throw new InvalidOperationException(message); }

sealed class Collector(List<PlanItem> items) : IProgress<PlanItem>
{
    public void Report(PlanItem value) => items.Add(value);
}
