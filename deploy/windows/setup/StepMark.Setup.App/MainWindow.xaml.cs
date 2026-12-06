using System.ComponentModel;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;
using ControlPath = System.Windows.Shapes.Path;

namespace StepMark.Setup.App;

public partial class MainWindow : Window
{
    private static readonly string[] Names = ["安装位置", "环境检查", "数据库与账号", "AI 服务", "确认执行", "安装进度", "完成"];
    private static readonly string[] Icons = ["M3 7 H10 L13 10 H21 V19 H3 Z", "M3 12 H7 L10 6 M11 18 L14 12 H21",
        "M4 8 Q4 5 12 5 Q20 5 20 8 V17 Q20 20 12 20 Q4 20 4 17 Z M4 8 Q4 11 12 11 Q20 11 20 8 M8 15 H15",
        "M3 16 Q7 5 18 7 M6 18 Q16 20 21 9", "M4 7 H20 M4 12 H20 M4 17 H15", "M5 16 L12 5 H19 L12 16 Z M10 20 H18 L21 15",
        "M20 10 A8 8 0 1 1 15 5 M8 12 L11 15 L20 6"];

    private readonly List<(string Step, string Code, string State)> log = [];
    private TextBox rootBox = null!;
    private string root;
    private int page;
    private CancellationTokenSource? operation;
    private bool installing;
    private bool dirty;
    private bool installed;
    private Installation? installation;
    private BuildSteps? build;
    private InstallState? state;
    private Probe? environment;
    private IReadOnlyList<PlanItem> preview = [];
    private StackPanel? progressList;
    private ProgressBar? activity;
    private TextBlock? progressLabel;
    private TextBox? logView;
    private CheckBox? startPublic;
    private bool serviceReady;

    public MainWindow(string preferred)
    {
        InitializeComponent();
        VersionLabel.Text = $"{App.ProductVersion}   ·   Windows x64";
        root = preferred;
        Render(0);
    }

    private void Render(int index)
    {
        page = index;
        PageBody.Children.Clear();
        Navigation.Children.Clear();
        Feedback.Text = "";
        Feedback.Foreground = Brush("Error");
        PageScroll.ScrollToTop();
        for (var i = 0; i < Names.Length; i++)
        {
            var label = new StackPanel { Orientation = Orientation.Horizontal };
            var icon = new ControlPath
            {
                Data = Geometry.Parse(Icons[i]), Width = 24, Height = 24, StrokeThickness = 1.8,
                Stroke = Brush("Green"), StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round,
                StrokeLineJoin = PenLineJoin.Round, Margin = new(0, 0, 10, 0)
            };
            label.Children.Add(icon);
            label.Children.Add(new TextBlock { Text = Names[i], FontWeight = i == index ? FontWeights.SemiBold : FontWeights.Normal, VerticalAlignment = VerticalAlignment.Center });
            var nav = new Border { Child = label, CornerRadius = new(9), Padding = new(10, 10, 8, 10), Margin = new(0, 0, 0, 4) };
            if (i == index) nav.Background = new SolidColorBrush(Color.FromRgb(232, 245, 239));
            AutomationProperties.SetName(nav, Names[i] + (i == index ? "，当前步骤" : ""));
            Navigation.Children.Add(nav);
        }

        Footer.Text = Names[index];
        BackButton.IsEnabled = index is > 0 and < 5;
        NextButton.IsEnabled = index != 5;
        NextButton.Content = index switch { 4 => "确认并执行", 6 => "关闭", _ => "继续" };
        CancelButton.Content = index == 6 ? "返回首页" : "取消";
        switch (index)
        {
            case 0: Welcome(); break;
            case 1: EnvironmentPage(); break;
            case 2: DatabasePage(); break;
            case 3: AiPage(); break;
            case 4: PreviewPage(); break;
            case 5: ProgressPage(); break;
            case 6: FinishPage(); break;
        }
    }

    private void SetPageTitle(string title, string message)
    {
        PageTitle.Text = title;
        PageDescription.Text = message;
    }

    private void Welcome()
    {
        SetPageTitle("安装和管理 StepMark", "选择解压后的完整发布包或源码目录。向导会检查已有安装，并列出本次需要执行的项目。");
        var card = Card(PageBody);
        rootBox = Field(card, "StepMark 文件夹", root);
        ActionRow(card, ("浏览文件夹", () => ChooseFolderAsync(rootBox)));
        card.Children.Add(Paragraph("已安装的用户可用同一入口检查状态、修复或更改 AI 服务。"));
        if (string.IsNullOrEmpty(App.ReleasePin))
            PageBody.Children.Add(Paragraph("当前为独立源码向导。完整发布包请使用其随附的向导。"));
    }

    private void EnvironmentPage()
    {
        SetPageTitle("环境检查", "安装来源、运行环境和端口状态由实时检测确认。数据库连接可在下一页测试。");
        var card = Card(PageBody);
        card.Children.Add(Paragraph(installation!.IsRelease ? "安装来源  ·  完整发布包" : "安装来源  ·  源码目录（支持 ZIP）", true));
        card.Children.Add(Paragraph(environment?.Detail ?? (installation.IsRelease ? "正在校验完整包文件。可以取消后重试。" : "正在检查构建工具…")));
        card.Children.Add(Paragraph(BuildSteps.PortInUse() ? "8080 端口当前有监听。安装写入前须通过原服务管理器停止关联服务。" : "8080 端口可用。"));
        var services = DatabaseEnvironment.DetectLocalServices();
        if (services.Count == 0) card.Children.Add(Paragraph("未找到可核对的 PostgreSQL Windows 服务。若已有手动管理的本机或远程实例，可以继续测试连接。"));
        foreach (var service in services)
        {
            var serviceState = service.Status switch { "Running" => "已运行", "Stopped" => "已停止", _ => "状态待确认" };
            card.Children.Add(Paragraph($"{service.ServiceName}   ·   {service.Version}   ·   {serviceState}" +
                (service.LivePort is int port ? $"   ·   端口 {port}" : service.Status == "Running" ? "   ·   端口待连接确认" : "")));
            if (service.Status == "Stopped")
                ActionRow(card, ($"启动 {service.ServiceName}", () => StartDatabaseServiceAsync(service)));
        }
        ActionRow(PageBody, ("重新检查", CheckEnvironmentAndRenderAsync), ("导出诊断", ExportAsync));
        var savedConfig = installation.IsRelease ? "config/.env" : "apps/web/.env.local";
        if (environment?.IsReady == true && File.Exists(installation.At(savedConfig)))
        {
            (string Label, Func<Task> Action) editAi = ("更改已有安装的 AI", () => OpenExistingInstallationAsync(editAi: true));
            if (installation.IsRelease)
                ActionRow(PageBody, ("管理已有安装", () => OpenExistingInstallationAsync(editAi: false)), editAi);
            else ActionRow(PageBody, editAi);
        }
        if (!installation.IsRelease && !string.IsNullOrEmpty(App.ReleasePin))
        {
            PageBody.Children.Add(Paragraph("可选同一构建的完整包。向导会比对源码和包文件，再整体使用经验证的预构建产物。"));
            ActionRow(PageBody, ("选择匹配的完整包", ChooseMatchingReleaseAsync));
        }
        var tools = new Expander { Header = "环境安装指引", IsExpanded = services.Count == 0 || environment?.IsReady == false,
            Margin = new(0, 8, 0, 0) };
        var guides = new StackPanel { Margin = new(0, 12, 0, 0) };
        AddPostgreSqlGuide(guides);
        if (!installation.IsRelease)
        {
            guides.Children.Add(Paragraph("源码构建使用 Windows x64 Node.js 24 LTS、Rust/Cargo 和 MSYS2 UCRT64 GCC。工具安装可能需要管理员权限。完整包已包含运行依赖和预构建产物。"));
            ActionRow(guides, ("Node.js 24 下载", () => OpenGuideAsync("https://nodejs.org/dist/latest-v24.x/")),
                ("Rust 安装", () => OpenGuideAsync("https://rust-lang.org/tools/install/")),
                ("MSYS2 与 GCC", () => OpenGuideAsync("https://www.msys2.org/")));
        }
        tools.Content = guides;
        PageBody.Children.Add(tools);
        NextButton.IsEnabled = environment?.IsReady == true;
    }

    private Task StartDatabaseServiceAsync(LocalPostgreSqlService service)
    {
        if (MessageBox.Show(this, $"确定启动 PostgreSQL 服务 {service.ServiceName}？\n\n数据目录\n{service.DataDirectory}\n\nWindows 可能要求管理员授权。",
                "确认启动数据库", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes)
            return Task.CompletedTask;
        return BusyAsync(async ct => { await DatabaseEnvironment.StartAsync(service, ct); Render(1); });
    }

    private Task OpenExistingInstallationAsync(bool editAi)
    {
        if (dirty && MessageBox.Show(this, "打开已有安装将丢弃未保存的更改。确定继续？", "StepMark 安装",
                MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes)
            return Task.CompletedTask;

        return BusyAsync(async ct =>
        {
            var active = installation!;
            var settings = active.Config;
            CheckSourceRuntimeOverrides(active, settings);
            settings.RequireNoOverrides(["DATABASE_URL", "DIRECT_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]);
            var selected = DatabaseTarget.Parse(settings.Get("DATABASE_URL"), settings.Get("DIRECT_URL"));
            var current = await DatabaseSetup.ProbeAsync(active.Root, selected, ct);
            if (!current.Ready)
                throw new SetupFailure(current.Code, current.Message + "可点「继续」检查数据库配置。");
            if (selected.IsLocal && !current.HasAccount)
                throw new SetupFailure("DB_ACCOUNT_REQUIRED", "请选择「继续」，在数据库页设置本机登录账号。");
            if (!editAi && (settings.Get("RATE_LIMIT_SECRET").Length == 0 || settings.Get("APP_ORIGIN").Length == 0))
                throw new SetupFailure("CONFIG_INCOMPLETE", "已有配置需要补齐。请选择「继续」检查安装计划。");
            if (!settings.DestinationMatches())
                throw new SetupFailure("CONFIG_CHANGED", "配置在检查期间已更改。请重新检查。");

            ResetDraft();
            config = settings;
            target = selected;
            database = current;
            databaseInitialized = true;
            installed = !editAi;
            Report("database", current.Code, "Verified");
            Render(editAi ? 3 : 6);
        });
    }

    private Task ChooseMatchingReleaseAsync()
    {
        var dialog = new Microsoft.Win32.OpenFolderDialog { Title = "选择同批解压后的 StepMark 完整包" };
        if (dialog.ShowDialog(this) != true) return Task.CompletedTask;
        return BusyAsync(async ct =>
        {
            var source = installation!;
            var candidate = Installation.Open(dialog.FolderName, App.ProductVersion);
            Footer.Text = "正在比对源码与完整包…";
            var match = await Task.Run(() => MatchingRelease.VerifyAsync(source, candidate, App.ReleasePin, ct), ct);
            if (!match.IsReady) throw new SetupFailure(match.Code, match.Detail);
            var candidateState = candidate.State;
            var candidateBuild = new BuildSteps(candidate, candidateState, App.ReleasePin);
            var candidateEnvironment = await candidateBuild.DetectEnvironmentAsync(ct);
            if (!candidateEnvironment.IsReady) throw new SetupFailure(candidateEnvironment.Code, candidateEnvironment.Detail);
            ResetDraft();
            root = candidate.Root;
            installation = candidate;
            state = candidateState;
            build = candidateBuild;
            environment = candidateEnvironment;
            Report("source-package", match.Code, "Verified");
            Render(1);
            Footer.Text = "已切换到与源码匹配的完整包";
        });
    }

    private async Task CheckEnvironmentAndRenderAsync()
    {
        var requested = root;
        await BusyAsync(async ct =>
        {
            var selected = await Task.Run(() => Installation.Open(requested, App.ProductVersion), ct);
            if (!string.Equals(installation?.Root, selected.Root, StringComparison.OrdinalIgnoreCase)) ResetDraft();
            installation = selected;
            state = selected.State;
            build = new(selected, state, App.ReleasePin);
            environment = null;
            Render(1);
            SetBusy(true);
            var integrity = await Task.Run(() => selected.VerifyReleaseAsync(App.ReleasePin, ct), ct);
            environment = integrity.IsReady ? await build.DetectEnvironmentAsync(ct) : integrity;
            Report("environment", environment.Code, environment.State.ToString());
            Render(1);
        });
    }

    private async void OnNext(object sender, RoutedEventArgs e)
    {
        switch (page)
        {
            case 0: root = rootBox.Text; await CheckEnvironmentAndRenderAsync(); break;
            case 1: Render(2); break;
            case 2:
                await BusyAsync(async ct => { await ProbeDatabaseAsync(ct); if (CanUseDatabase()) Render(3); });
                break;
            case 3:
                await BusyAsync(async ct =>
                {
                    ReadAiForm();
                    var plan = CreatePlan();
                    preview = await Task.Run(async () => IncludeBuildConsequences(await plan.DetectAsync(ct)), ct);
                    Render(4);
                });
                break;
            case 4: await ExecuteAsync(); break;
            case 6: Close(); break;
        }
    }

    private void OnBack(object sender, RoutedEventArgs e)
    {
        if (operation is not null || page <= 0) return;
        if (page == 2) CaptureDatabaseDraft();
        if (page == 3) CaptureAiDraft();
        Render(page - 1);
    }

    private void OnCancel(object sender, RoutedEventArgs e)
    {
        if (operation is not null)
        {
            Footer.Text = installing ? "已请求取消。数据库关键操作会先完成。" : "正在取消…";
            CancelButton.IsEnabled = false;
            operation.Cancel();
        }
        else if (page == 6) Render(0);
        else Close();
    }

    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (operation is not null)
        {
            operation.Cancel();
            Footer.Text = "正在结束当前操作。完成后可以关闭窗口。";
            e.Cancel = true;
            return;
        }
        if (dirty && MessageBox.Show(this, "未保存的配置会丢失。确定关闭？", "StepMark 安装", MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes)
            e.Cancel = true;
    }

    private async Task BusyAsync(Func<CancellationToken, Task> execute)
    {
        if (operation is not null) return;
        using var ct = new CancellationTokenSource();
        operation = ct;
        Feedback.Text = "";
        Feedback.Foreground = Brush("Error");
        SetBusy(true);
        try { await execute(ct.Token); }
        catch (OperationCanceledException) { Feedback.Text = "操作已取消。可以重新检查后继续。"; }
        catch (SetupFailure error) { Feedback.Text = $"{error.Message}（{error.Code}）"; Report(Names[page], error.Code, "Failed"); }
        catch (DatabaseSetupException error) { Feedback.Text = $"{error.Message}（{error.Code}）"; Report("database", error.Code, "Failed"); }
        catch (TimeoutException) { Feedback.Text = "操作超时。请检查连接、网络或本机工具后重试。"; Report(Names[page], "TIMEOUT", "Failed"); }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            Feedback.Text = "操作失败，请检查目录、权限及磁盘空间后重试。";
            Report(Names[page], "UNEXPECTED", "Failed");
        }
        finally
        {
            operation = null;
            SetBusy(false);
            if (Feedback.Text.Length > 0) Feedback.BringIntoView();
        }
    }

    private void SetBusy(bool busy)
    {
        PageBody.IsEnabled = !busy || page == 5;
        BackButton.IsEnabled = !busy && page is > 0 and < 5;
        NextButton.IsEnabled = !busy && page != 5 && (page != 1 || environment?.IsReady == true) && (page != 4 || CanExecute());
        CancelButton.IsEnabled = true;
    }

    private void Report(string step, string code, string status)
    {
        log.Add((step, code, status));
        if (log.Count > 150) log.RemoveAt(0);
        if (logView is not null) logView.Text = string.Join("\n", log.Select(l => $"{l.Step}  {l.State}  {l.Code}"));
    }

    private Task ExportAsync()
    {
        var dialog = new Microsoft.Win32.SaveFileDialog { Filter = "JSON 文件|*.json", FileName = "StepMark-Setup-Diagnostics.json", AddExtension = true };
        if (dialog.ShowDialog(this) == true)
            return File.WriteAllTextAsync(dialog.FileName, JsonSerializer.Serialize(new
            {
                version = 1, setup = App.ProductVersion, mode = installation?.IsRelease == true ? "release" : "source",
                checks = log.Select(l => new { step = l.Step, code = l.Code, state = l.State })
            }, new JsonSerializerOptions { WriteIndented = true }));
        return Task.CompletedTask;
    }

    private static Brush Brush(string key) => (Brush)Application.Current.FindResource(key);

    private void ShowSuccess(string text)
    {
        Feedback.Foreground = Brush("DeepGreen");
        Feedback.Text = text;
    }
    private static TextBlock Paragraph(string value, bool strong = false) => new()
    {
        Text = value, Margin = new(0, 0, 0, 10), FontWeight = strong ? FontWeights.SemiBold : FontWeights.Normal,
        Foreground = Brush(strong ? "Text" : "Muted")
    };

    private static StackPanel Card(Panel panel)
    {
        var card = new Border { Style = (Style)Application.Current.FindResource("Card") };
        var content = new StackPanel();
        card.Child = content;
        panel.Children.Add(card);
        return content;
    }

    private static T Label<T>(Panel parent, string label, T control, bool addControl = true) where T : Control
    {
        parent.Children.Add(new Label { Content = label, Target = control, Style = (Style)Application.Current.FindResource("FieldLabel") });
        AutomationProperties.SetName(control, label.Replace("_", ""));
        if (addControl) parent.Children.Add(control);
        return control;
    }

    private static TextBox Field(Panel parent, string title, string value = "") => Label(parent, title, new TextBox { Text = value });
    private static CheckBox Checkbox(Panel parent, string title, bool value = false)
    {
        var check = new CheckBox { Content = new TextBlock { Text = title }, IsChecked = value };
        AutomationProperties.SetName(check, title);
        parent.Children.Add(check);
        return check;
    }

    private PasswordBox Secret(Panel parent, string title, string value)
    {
        var masked = Label(parent, title, new PasswordBox { Password = value }, false);
        var visible = new TextBox { Visibility = Visibility.Collapsed };
        AutomationProperties.SetName(visible, title + "，已显示");
        var stack = new StackPanel();
        stack.Children.Add(masked);
        stack.Children.Add(visible);
        parent.Children.Add(stack);
        var reveal = Checkbox(parent, "显示" + title);
        reveal.Checked += (_, _) => { visible.Text = masked.Password; masked.Visibility = Visibility.Collapsed; visible.Visibility = Visibility.Visible; };
        reveal.Unchecked += (_, _) => { masked.Visibility = Visibility.Visible; visible.Visibility = Visibility.Collapsed; visible.Clear(); };
        visible.TextChanged += (_, _) => { if (visible.Visibility == Visibility.Visible) masked.Password = visible.Text; };
        masked.PasswordChanged += (_, _) => dirty = true;
        return masked;
    }

    private void ActionRow(Panel panel, params (string Label, Func<Task> Action)[] actions)
    {
        var row = new WrapPanel();
        foreach (var action in actions)
        {
            var button = new Button { Content = action.Label };
            button.Click += async (_, _) =>
            {
                try { await action.Action(); }
                catch (Exception) { Feedback.Text = "无法完成操作，请检查路径、权限或相关应用。"; }
            };
            row.Children.Add(button);
        }
        panel.Children.Add(row);
    }

    private Task ChooseFolderAsync(TextBox field)
    {
        var dialog = new Microsoft.Win32.OpenFolderDialog { Title = "选择文件夹", InitialDirectory = Directory.Exists(field.Text) ? field.Text : null };
        if (dialog.ShowDialog(this) == true) field.Text = dialog.FolderName;
        return Task.CompletedTask;
    }

    private Task OpenGuideAsync(string url)
    {
        Installation.OpenExternal(url);
        return Task.CompletedTask;
    }
}
