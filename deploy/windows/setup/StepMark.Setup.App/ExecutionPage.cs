using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class MainWindow
{
    private CheckBox? finalConsent;
    private CheckBox? backupConsent;
    private bool backupSpaceSufficient;
    private TextBlock? serviceStateLabel;

    private InstallPlan CreatePlan()
    {
        var selected = installation!;
        var tools = build!;
        var databaseTarget = target!;
        var originalPlan = database!;
        var chooseAdministrator = databaseTarget.IsLocal && CanChooseAccountAdministrator && !string.IsNullOrWhiteSpace(accountEmail);
        var configurationSaved = false;
        List<InstallStep> steps = [.. tools.Steps()];

        async Task<Probe> DatabaseDetection(CancellationToken ct)
        {
            if (databaseMode == 2)
            {
                var existing = await DatabaseSetup.ProbeCreationAsync(databaseTarget, adminUser, adminPassword, ct);
                return existing.Code == "DB_NEW_AVAILABLE" ? Probe.Needs(existing.Code, "创建数据库和专用运行角色，执行同版本迁移。") : Probe.Blocked(existing.Code, existing.Message);
            }
            var latest = await DatabaseSetup.ProbeAsync(selected.Root, databaseTarget, ct);
            if (latest.Ready) return Probe.Ready(latest.Message);
            if (latest.Code is not ("DB_EMPTY" or "DB_UPGRADE" or "DB_SEED_PENDING")) return Probe.Blocked(latest.Code, latest.Message);
            if (latest.Code == "DB_UPGRADE" && (latest.Pending != originalPlan.Pending || latest.CurrentMigration != originalPlan.CurrentMigration ||
                latest.TargetMigration != originalPlan.TargetMigration))
                return Probe.Blocked("DB_PLAN_CHANGED", "数据库迁移计划已变化。请返回数据库页重新测试并查看备份计划。");
            return new(latest.Existing ? StepState.NeedsUpgrade : StepState.NeedsAction, latest.Code, latest.Message);
        }

        steps.Add(new("database", "数据库初始化或迁移", DatabaseDetection, ct => DatabaseCall(async () =>
        {
            if (!config!.DestinationMatches()) throw new SetupFailure("CONFIG_CHANGED", "配置在执行中发生变化。请返回重新核对目标数据库。");
            selected.Config.RequireNoOverrides(["DATABASE_URL", "DIRECT_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]);
            if (databaseMode == 2)
            {
                await DatabaseSetup.CreateAsync(databaseTarget, adminUser, adminPassword, ct);
                databaseMode = 1;
                adminPassword = "";
                directUrl = databaseTarget.DirectUrl ?? "";
            }
            await DatabaseSetup.ApplyAsync(selected.Root, tools.Node!, databaseTarget, backupDirectory, migrationApproved, ct);
        }), FinishBeforeCancel: true));

        async Task<Dictionary<string, string?>> Changes(CancellationToken ct)
        {
            var values = AiChanges();
            if (databaseMode != 0)
            {
                values["DATABASE_URL"] = databaseTarget.DatabaseUrl;
                // An explicit copy avoids inheriting an unrelated DIRECT_URL from a lower-priority file.
                values["DIRECT_URL"] = databaseTarget.DirectUrl ?? databaseTarget.DatabaseUrl;
            }
            if (config!.Get("RATE_LIMIT_SECRET").Length == 0 && newInstallSecret is not null)
                values["RATE_LIMIT_SECRET"] = newInstallSecret;
            if (config.Get("APP_ORIGIN").Length == 0) values["APP_ORIGIN"] = "http://127.0.0.1:8080";
            if (!selected.IsRelease && File.Exists(selected.At("packages/core/native-research/target/release/stepmark-research-engine.exe")))
            {
                var pin = await tools.ResearchPinAsync(ct);
                if (pin != config.Get("RESEARCH_NATIVE_SHA256")) values["RESEARCH_NATIVE_SHA256"] = pin;
            }
            return values;
        }

        steps.Add(new("config", "安装配置", async ct =>
        {
            var changes = await Changes(ct);
            var live = selected.Config;
            live.RequireNoOverrides(changes.Keys.Concat(["NODE_OPTIONS", "NODE_PATH", "RESEARCH_NATIVE_BINARY", "HABIT_FIT_NATIVE_MANIFEST",
                "HABIT_FIT_ENGINE", "STEPMARK_NATIVE_RESOURCE_HOST", "STEPMARK_NATIVE_RESOURCE_HOST_SHA256"]), changes);
            if (live.Get("RATE_LIMIT_SECRET").Length == 0 && newInstallSecret is null)
                return Probe.Blocked("RATE_LIMIT_SECRET_MISSING", "已有实例的 RATE_LIMIT_SECRET 缺失。请找回该实例原配置后继续。");
            return (!configurationSaved && config!.IsImport) || live.NeedsWrite(changes)
                ? Probe.Needs("CONFIG_WRITE", "以受限文件权限保存配置，保留现有设置与备份。") : Probe.Ready("当前配置符合计划，跳过。");
        }, async ct =>
        {
            if (BuildSteps.PortInUse()) throw new SetupFailure("SITE_LISTENING", "8080 正被占用。请先在服务管理器停止关联服务，再保存配置。");
            await config!.SaveAsync(await Changes(ct), ct);
            configurationSaved = true;
        }));

        steps.Add(new("account", "本机邮箱账号", async ct =>
        {
            var current = await DatabaseSetup.ProbeAsync(selected.Root, databaseTarget, ct);
            if (!databaseTarget.IsLocal && string.IsNullOrWhiteSpace(accountEmail)) return Probe.Ready("沿用远程服务现有登录方式。");
            if (current.HasAccount && (string.IsNullOrWhiteSpace(accountEmail) || accountChecked)) return Probe.Ready("已确认数据库中存在可用本机账号。");
            return Probe.Needs("ACCOUNT_VERIFY", chooseAdministrator ? "验证或建立本机账号，并设为管理员。" : "验证本机账号。");
        }, ct => DatabaseCall(async () =>
        {
            await DatabaseSetup.AccountAsync(selected.Root, tools.Node!, databaseTarget, accountEmail, accountPassword, ct);
            if (chooseAdministrator)
            {
                var live = selected.Config;
                if (live.Get(AccountAdministratorKey).Length == 0)
                    await live.SaveAsync(new Dictionary<string, string?> { [AccountAdministratorKey] = accountEmail.Trim().ToLowerInvariant() }, ct);
            }
            accountChecked = true;
        })));
        return new(steps);
    }

    private string? newInstallSecret;
    private bool accountChecked;

    private static IReadOnlyList<PlanItem> IncludeBuildConsequences(IReadOnlyList<PlanItem> detected)
    {
        bool Needs(string id) => detected.Any(item => item.Id == id && !item.Probe.IsReady);
        return detected.Select(item => item.Probe.IsReady &&
            ((item.Id == "manager" && Needs("dependencies")) || (item.Id == "web" && Needs("prisma")) || (item.Id == "config" && Needs("research")))
            ? item with { Probe = Probe.Needs("DEPENDENCY_CHANGED", "前置操作可能使此项失效，执行时将重新检查。") } : item).ToArray();
    }
    private static async Task DatabaseCall(Func<Task> apply)
    {
        try { await apply(); }
        catch (DatabaseSetupException error) { throw new SetupFailure(error.Code, error.Message); }
    }

    private void PreviewPage()
    {
        SetPageTitle("确认安装计划", "已通过验证的步骤会跳过。应用前会再次检查目录、环境和数据库状态。");
        var selection = Card(PageBody);
        selection.Children.Add(Paragraph((installation!.IsRelease ? "完整发布包" : "源码目录") + "   ·   " + installation.Version, true));
        selection.Children.Add(Paragraph(installation.Root));
        if (!installation.IsRelease)
            selection.Children.Add(Paragraph("源码安装会在此目录更新依赖和产物。下载或编译失败可重试。执行前请保存工作并通过原服务管理器停止关联服务。"));
        if (config!.IsPublic)
            selection.Children.Add(Paragraph("检测到公网来源设置。配置将保留，完成后由你决定是否以原公网回源模式启动。"));
        if (config.IsImport)
            selection.Children.Add(Paragraph("计划将旧版本配置复制到新目录。旧目录及回退副本保留。若迁移了数据库，旧程序须确认与新结构兼容后再启动。"));
        foreach (var item in preview) AddPlanRow(selection, item);

        var plannedDatabase = database!;
        var selectedTarget = target!;
        selection.Children.Add(Paragraph($"数据库  ·  {selectedTarget.Host}:{selectedTarget.Port} / {selectedTarget.Name} / {selectedTarget.User}"));
        selection.Children.Add(Paragraph($"当前迁移  ·  {plannedDatabase.CurrentMigration ?? "未应用"}\n目标迁移  ·  {plannedDatabase.TargetMigration ?? "随包迁移清单"}\n待迁移数量  ·  {(plannedDatabase.Code == "DB_NEW_AVAILABLE" ? "初始化时按同版本清单执行" : plannedDatabase.Pending.ToString())}"));

        if (NeedsBackup())
        {
            var backup = Card(PageBody);
            backup.Children.Add(Paragraph("已有库升级前的备份", true));
            backup.Children.Add(Paragraph($"当前库约 {((plannedDatabase.BackupBytes ?? 0) / 1048576d):N1} MiB。请在备份前停止目标部署和其他写入者。"));
            backupFolder = Field(backup, "备份位置", backupDirectory ?? "");
            ActionRow(backup, ("选择备份文件夹", () => ChooseFolderAsync(backupFolder)));
            var space = Paragraph("");
            AutomationProperties.SetLiveSetting(space, AutomationLiveSetting.Polite);
            backup.Children.Add(space);
            backupConsent = Checkbox(backup, "确认这个目标库及备份位置，并允许在校验备份后执行迁移。", migrationApproved);
            backupConsent.Checked += UpdateConsent;
            backupConsent.Unchecked += UpdateConsent;
            void CheckSpace()
            {
                backupSpaceSufficient = false;
                try
                {
                    var measured = DatabaseSetup.MeasureBackupSpace(backupFolder.Text.Trim(), plannedDatabase.BackupBytes ?? 0);
                    backupSpaceSufficient = measured.IsEnough;
                    space.Text = $"所选磁盘可用 {measured.AvailableBytes / 1048576d:N1} MiB，备份至少需要 {measured.RequiredBytes / 1048576d:N1} MiB。";
                    if (!backupSpaceSufficient) space.Text += "请改用空间充足的文件夹。";
                }
                catch (DatabaseSetupException error) { space.Text = error.Message; }
            }
            CheckSpace();
            backupFolder.TextChanged += (_, _) => { CheckSpace(); NextButton.IsEnabled = CanExecute(); };
        }
        else { backupConsent = null; backupFolder = null; }

        var anyWrites = preview.Any(item => !item.Probe.IsReady);
        finalConsent = anyWrites ? Checkbox(PageBody, "确认在所选目录和数据库执行上述计划。") : null;
        if (finalConsent is not null)
        {
            finalConsent.Checked += UpdateConsent;
            finalConsent.Unchecked += UpdateConsent;
        }
        var blocked = preview.Count(p => p.Probe.State == StepState.Blocked);
        Footer.Text = blocked > 0 ? $"有 {blocked} 项须先处理" : $"{preview.Count(p => !p.Probe.IsReady)} 项待执行 · {preview.Count(p => p.Probe.IsReady)} 项可跳过";
        NextButton.Content = anyWrites ? "确认并执行" : "完成检查";
        NextButton.IsEnabled = CanExecute();
    }

    private void UpdateConsent(object sender, RoutedEventArgs args) => NextButton.IsEnabled = CanExecute();

    private bool NeedsBackup() => database is { Existing: true, Pending: > 0 };

    private bool CanExecute() => preview.All(item => item.Probe.State != StepState.Blocked) &&
        (finalConsent is null || finalConsent.IsChecked == true) &&
        (!NeedsBackup() || (backupConsent?.IsChecked == true && backupSpaceSufficient));

    private static void AddPlanRow(Panel panel, PlanItem item)
    {
        var status = item.Probe.State switch
        {
            StepState.Running => "正在执行", StepState.Failed => "失败", StepState.Blocked => "需先处理",
            StepState.SkippedVerified => "已验证并跳过", StepState.NeedsUpgrade => "需要升级", StepState.Cancelled => "已取消",
            StepState.Verified => "已通过", StepState.Ready => "已就绪", _ => "将执行"
        };
        panel.Children.Add(Paragraph(item.Name + "   ·   " + status, true));
        panel.Children.Add(Paragraph(item.Probe.Detail));
    }

    private async Task ExecuteAsync()
    {
        if (!CanExecute()) return;
        backupDirectory = backupFolder?.Text.Trim();
        migrationApproved = backupConsent?.IsChecked == true;
        accountChecked = false;
        Render(5);
        installing = true;
        try
        {
            await BusyAsync(async ct =>
            {
                var selected = installation!;
                var approvedWrites = preview.Where(item => !item.Probe.IsReady).Select(item => item.Id).ToHashSet(StringComparer.Ordinal);
                using var installerLock = approvedWrites.Count > 0 ? state!.Acquire() : null;
                using var rootLock = approvedWrites.Count > 0 ? selected.AcquireWriteLock() : null;
                if (!config!.DestinationMatches()) throw new SetupFailure("CONFIG_CHANGED", "配置在确认后已变化。请返回重新检查。");
                if (preview.Any(item => (item.Id is "config" or "database") && !item.Probe.IsReady) && BuildSteps.PortInUse())
                    throw new SetupFailure("SITE_LISTENING", "8080 正被占用。请先通过原管理器停止运行实例，再执行迁移或配置写入。");
                // Acquire before taking any source/build action; all plan predicates run again under the lock.
                state = selected.State;
                build = new(selected, state, App.ReleasePin);
                var plan = CreatePlan();
                var finished = 0;
                var progress = new Progress<PlanItem>(item =>
                {
                    Report(item.Id, item.Probe.Code, item.Probe.State.ToString());
                    AddPlanRow(progressList!, item);
                    if (item.Probe.IsReady) finished++;
                    progressLabel!.Text = item.Name;
                    Footer.Text = $"已完成 {finished} / {preview.Count} 项";
                });
                await Task.Run(() => plan.RunAsync(state, progress, ct, approvedWrites), ct);
                var actualConfig = selected.Config;
                var actualTarget = DatabaseTarget.Parse(actualConfig.Get("DATABASE_URL"), actualConfig.Get("DIRECT_URL"));
                if (actualTarget.DatabaseUrl != target!.DatabaseUrl || (actualTarget.DirectUrl ?? actualTarget.DatabaseUrl) != (target.DirectUrl ?? target.DatabaseUrl))
                    throw new SetupFailure("CONFIG_DB_CHANGED", "实际配置与计划中的目标数据库不一致。请返回重新检查。");
                database = await DatabaseSetup.ProbeAsync(selected.Root, target!, ct);
                if (!database.Ready) throw new SetupFailure(database.Code, database.Message);
                dirty = false;
                installed = true;
                config = actualConfig;
                ResetAi();
                accountPassword = adminPassword = "";
                Render(6);
            });
        }
        finally
        {
            installing = false;
            if (page == 5)
            {
                activity!.IsIndeterminate = false;
                progressLabel!.Text = "安装已停止。";
                Footer.Text = "可返回修正后继续。已验证的步骤会重新核验。";
                ActionRow(PageBody, ("返回数据库与配置", () => { Render(2); return Task.CompletedTask; }), ("导出诊断", ExportAsync));
            }
        }
    }

    private void ProgressPage()
    {
        SetPageTitle("正在执行安装", "取消时会回收向导启动的编译和下载。进行中的数据库关键操作会先执行到安全停止点。");
        var status = Card(PageBody);
        progressLabel = Paragraph(installation?.IsRelease == true ? "正在校验完整包文件…" : "正在复核计划…", true);
        status.Children.Add(progressLabel);
        activity = new ProgressBar { IsIndeterminate = true, Height = 5, Margin = new(0, 2, 0, 10), Foreground = Brush("Green") };
        status.Children.Add(activity);
        progressList = Card(PageBody);
        Logs();
    }

    private void Logs()
    {
        logView = new TextBox { IsReadOnly = true, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 180, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Text = string.Join("\n", log.Select(entry => $"{entry.Step}  {entry.State}  {entry.Code}")) };
        var details = new Expander { Header = "诊断日志", Content = logView, Margin = new(0, 4, 0, 12) };
        PageBody.Children.Add(details);
        ActionRow(PageBody, ("复制诊断代码", () => { if (logView.Text.Length > 0) Clipboard.SetText(logView.Text); return Task.CompletedTask; }), ("导出诊断", ExportAsync));
    }

    private void FinishPage()
    {
        SetPageTitle("安装已就绪", "数据库已就绪。启动服务后，服务管理器会接管 Web 和 Worker 的运行。");
        var actions = Card(PageBody);
        serviceStateLabel = Paragraph(serviceReady ? "本机 Web 和 Worker 均已就绪。" : "服务状态待核验。", true);
        actions.Children.Add(serviceStateLabel);
        if (config!.IsPublic)
            startPublic = Checkbox(actions, "按已有公网部署设置启动本机回源。公网连通性需另行检查。");
        else startPublic = null;
        ActionRow(actions, ("启动服务", () => BusyAsync(StartManagerAsync)), ("打开服务管理器", () => BusyAsync(ct => OpenManagerAsync(start: false, ct))));
        ActionRow(actions, ("打开本机网页", () => serviceReady ? OpenGuideAsync("http://127.0.0.1:8080/") : ExplainAsync("请先启动服务，等待 Web 和 Worker 就绪。")),
            ("打开客户端", OpenClientAsync));
        var ai = Card(PageBody);
        ai.Children.Add(Paragraph("AI 工作台  ·  " + ReadAiStatus(config, "assistant")));
        ai.Children.Add(Paragraph("习惯分析  ·  " + ReadAiStatus(config, "habit")));
        aiResult = Paragraph("");
        ai.Children.Add(aiResult);
        ActionRow(ai, ("测试工作台连接", () => TestAiClickAsync("assistant", useForm: false)),
            ("测试习惯分析连接", () => TestAiClickAsync("habit", useForm: false)));
        Logs();
    }

    private async Task StartManagerAsync(CancellationToken ct)
    {
        if (!installed) throw new SetupFailure("SETUP_INCOMPLETE", "请先完成安装检查。");
        if (config!.IsPublic && startPublic?.IsChecked != true)
            throw new SetupFailure("PUBLIC_CONFIRM", "这个安装目录已有公网设置。确认按原设置启动，或从服务管理器查看配置。");
        if (config.IsPublic && config.Get("APP_ORIGIN") is { Length: > 0 } origin && origin != "https://stepmark.xin")
            throw new SetupFailure("PUBLIC_ORIGIN", "此目录使用自定义公网来源，请使用原部署方式启动该域名。");
        var receipt = await OpenManagerAsync(start: true, ct);
        if (receipt is null) return;
        Footer.Text = "正在等待服务管理器验证 Web 和 Worker…";
        try
        {
            for (var i = 0; i < 95; i++)
            {
                await Task.Delay(TimeSpan.FromSeconds(1), ct);
                if (!File.Exists(receipt)) continue;
                using var json = JsonDocument.Parse(await File.ReadAllTextAsync(receipt, ct));
                var data = json.RootElement;
                if (data.GetProperty("version").GetInt32() == 1 && data.GetProperty("state").GetString() == "ready")
                {
                    serviceReady = true;
                    if (serviceStateLabel is not null) serviceStateLabel.Text = "本机 Web 和 Worker 均已就绪。";
                    Footer.Text = "本机 Web 与 Worker 已就绪";
                    Report("service", "WEB_WORKER_READY", "Verified");
                    ShowSuccess("服务已交接给服务管理器。");
                    return;
                }
                var code = data.GetProperty("code").GetString();
                throw new SetupFailure(code == "port-in-use" ? "PORT_IN_USE" : "MANAGER_START_FAILED",
                    "服务管理器未确认本机 Web 和 Worker 就绪。请查看管理器状态和 8080 端口占用。");
            }
            throw new SetupFailure("HANDOFF_TIMEOUT", "等待就绪超时。请在服务管理器中查看当前服务状态。");
        }
        finally { File.Delete(receipt); }
    }

    private async Task<string?> OpenManagerAsync(bool start, CancellationToken ct)
    {
        var selected = installation!;
        if (!File.Exists(selected.Manager)) throw new SetupFailure("MANAGER_MISSING", "找不到服务管理器，请重新检查安装产物。");
        if (!config!.DestinationMatches()) throw new SetupFailure("CONFIG_CHANGED", "配置在完成检查后已变化。请重新检查，再启动服务。");
        if (selected.IsRelease)
        {
            var integrity = await Task.Run(() => selected.VerifyReleaseAsync(App.ReleasePin, ct), ct);
            if (!integrity.IsReady) throw new SetupFailure(integrity.Code, integrity.Detail);
        }
        else await Task.Run(() => build!.VerifySourceManagerAsync(ct), ct);
        Directory.CreateDirectory(state!.DirectoryPath);
        var receipt = start ? Path.Combine(state.DirectoryPath, $"handoff-{Guid.NewGuid():N}.json") : null;
        var info = new ProcessStartInfo(selected.Manager) { WorkingDirectory = selected.Root, UseShellExecute = false };
        info.Environment.Remove("NODE_OPTIONS");
        info.Environment.Remove("NODE_PATH");
        info.Environment["STEPMARK_SETUP_BUILD"] = "1";
        info.ArgumentList.Add("--root");
        info.ArgumentList.Add(selected.Root);
        if (build!.Node is { } node) { info.ArgumentList.Add("--node"); info.ArgumentList.Add(node); }
        if (startPublic?.IsChecked == true) info.ArgumentList.Add("--public");
        if (receipt is not null)
        {
            info.ArgumentList.Add("--start");
            info.ArgumentList.Add("--receipt");
            info.ArgumentList.Add(receipt);
        }
        if (selected.Config.Get("RESEARCH_NATIVE_SHA256") is { Length: 64 } pin) info.Environment["RESEARCH_NATIVE_SHA256"] = pin;
        using var manager = Process.Start(info);
        if (manager is null) throw new SetupFailure("MANAGER_START_FAILED", "服务管理器无法启动。");
        return receipt;
    }

    private Task OpenClientAsync()
    {
        if (!serviceReady) return ExplainAsync("请先启动 Web 和 Worker，再打开客户端。");
        if (config!.IsPublic) return ExplainAsync("当前服务按已有公网回源设置运行。请从原部署入口打开对应客户端。");
        return BusyAsync(async ct =>
        {
            var selected = installation!;
            var client = await Task.Run(() => DesktopClient.ReadAsync(selected, App.ReleasePin, ct), ct);
            if (client is null)
            {
                Feedback.Text = "此版本未附带可核对的本机客户端。可以打开本机网页。";
                return;
            }
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StepMark", "stepmark-desktop.exe");
            if (await Task.Run(() => client.MatchesInstalledAsync(path, ct), ct))
            {
                Installation.OpenExternal(path);
                return;
            }
            var installer = DesktopClient.InstallerPath;
            if (!File.Exists(selected.At(installer))) throw new SetupFailure("CLIENT_INSTALLER", "找不到同批客户端安装包。可使用本机网页。");
            var message = $"安装随包的本机客户端 {client.ProductVersion}？";
            if (File.Exists(path)) message += "\n现有客户端与此包不匹配。安装程序可能替换现有版本。";
            if (MessageBox.Show(this, message + "\n安装程序将显示后续选项。",
                    "安装 StepMark 客户端", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
            await selected.VerifyExecutableAsync(installer, App.ReleasePin, ct);
            Installation.OpenExternal(selected.At(installer));
        });
    }

    private Task ExplainAsync(string text) { Feedback.Text = text; return Task.CompletedTask; }
}
