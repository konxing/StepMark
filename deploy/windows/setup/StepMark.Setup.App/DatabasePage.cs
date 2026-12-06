using System.IO;
using System.Windows;
using System.Windows.Controls;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class MainWindow
{
    private const string AccountAdministratorKey = "STEPMARK_ADMIN_EMAIL";
    private bool CanChooseAccountAdministrator => config?.Get(AccountAdministratorKey).Length == 0 &&
        Environment.GetEnvironmentVariable(AccountAdministratorKey) is null;
    private int databaseMode;
    private bool databaseInitialized;
    private string dbHost = "127.0.0.1", dbPort = "5432", dbName = "stepmark", dbRole = "stepmark_app", dbPassword = "";
    private string adminUser = "postgres", adminPassword = "", migrator = "", migratorPassword = "", directUrl = "";
    private string accountEmail = "", accountPassword = "";
    private DatabaseTarget? target;
    private DatabaseProbe? database;
    private Configuration? config;
    private ComboBox dbChoice = null!;
    private TextBox hostBox = null!, portBox = null!, nameBox = null!, roleBox = null!, adminBox = null!, migratorBox = null!, emailBox = null!;
    private PasswordBox dbSecret = null!, adminSecret = null!, migratorSecret = null!, directBox = null!, accountSecret = null!;
    private TextBlock dbResult = null!, accountNote = null!;
    private TextBox? backupFolder;
    private bool migrationApproved;
    private string? backupDirectory;
    private string? previousRoot;

    private void ResetDraft()
    {
        databaseInitialized = false;
        databaseMode = 0;
        target = null;
        database = null;
        config = null;
        dbHost = "127.0.0.1";
        dbPort = "5432";
        dbName = "stepmark";
        dbRole = "stepmark_app";
        dbPassword = directUrl = migrator = migratorPassword = adminPassword = accountEmail = accountPassword = "";
        adminUser = "postgres";
        backupDirectory = null;
        migrationApproved = false;
        newInstallSecret = null;
        previousRoot = null;
        installed = serviceReady = false;
        dirty = false;
        ResetAi();
    }

    private void DatabasePage()
    {
        config ??= installation!.Config;
        if (!databaseInitialized)
        {
            databaseMode = config.Get("DATABASE_URL").Length > 0 ? 0 : 2;
            databaseInitialized = true;
        }
        SetPageTitle("数据库与本机登录", "先验证数据库身份、迁移历史和角色权限。首次安装可创建独立的本机数据库。");
        var card = Card(PageBody);
        dbChoice = Label(card, "连接方式", new ComboBox { ItemsSource = new[] { "使用已保存的数据库", "连接已有数据库", "创建新的本机 StepMark 数据库" }, SelectedIndex = databaseMode });
        var fields = new StackPanel();
        card.Children.Add(fields);
        hostBox = Field(fields, "服务器地址", dbHost);
        portBox = Field(fields, "端口", dbPort);
        nameBox = Field(fields, "数据库名", dbName);
        roleBox = Field(fields, "应用运行角色", dbRole);
        dbSecret = Secret(fields, "应用角色密码", dbPassword);
        var admin = new StackPanel();
        fields.Children.Add(admin);
        admin.Children.Add(Paragraph("创建新库时使用管理员凭据。运行和迁移采用独立于管理账号的角色。"));
        adminBox = Field(admin, "PostgreSQL 管理员", adminUser);
        adminSecret = Secret(admin, "管理员密码", adminPassword);
        var migrations = new Expander { Header = "高级 · 远程数据库和独立迁移角色", Margin = new(0, 0, 0, 12) };
        var advanced = new StackPanel { Margin = new(0, 12, 0, 0) };
        migrations.Content = advanced;
        fields.Children.Add(migrations);
        var direct = new StackPanel();
        advanced.Children.Add(direct);
        directBox = Secret(direct, "迁移直连地址（可选）", directUrl);
        direct.Children.Add(Paragraph("远程服务器需校验证书。直连应指向同一个主机、端口和数据库。"));
        var newRole = new StackPanel();
        advanced.Children.Add(newRole);
        migratorBox = Field(newRole, "新建迁移角色（可选）", migrator);
        migratorSecret = Secret(newRole, "新建迁移角色密码", migratorPassword);
        var saved = Paragraph(config.Get("DATABASE_URL").Length == 0 ? "当前没有已保存的连接。请选择连接已有数据库或创建本机数据库。" : "将使用此安装目录的实际运行配置。密码保持隐藏。\n" + DescribeSavedTarget(config));
        card.Children.Add(saved);
        dbResult = Paragraph(database?.Message ?? "等待连接测试。");
        card.Children.Add(dbResult);
        ActionRow(card, ("测试并检查数据库", () => BusyAsync(ProbeDatabaseAsync)));
        if (installation!.IsRelease && !File.Exists(installation.Config.FilePath))
        {
            ActionRow(card, ("从旧安装导入配置", ImportPreviousAsync));
            card.Children.Add(Paragraph(previousRoot is null ? "升级到新目录时，可从旧目录导入配置。旧安装保留在原位置。" : "已从旧安装读入配置，将在确认计划后写入新目录。"));
        }

        var user = Card(PageBody);
        user.Children.Add(Paragraph("本机邮箱账号", true));
        accountNote = Paragraph(AccountSetupHint());
        user.Children.Add(accountNote);
        emailBox = Field(user, "登录邮箱", accountEmail);
        accountSecret = Secret(user, "登录密码", accountPassword);
        void UpdateFields()
        {
            var choice = dbChoice.SelectedIndex;
            saved.Visibility = choice == 0 ? Visibility.Visible : Visibility.Collapsed;
            fields.Visibility = choice == 0 ? Visibility.Collapsed : Visibility.Visible;
            admin.Visibility = newRole.Visibility = choice == 2 ? Visibility.Visible : Visibility.Collapsed;
            direct.Visibility = choice == 1 ? Visibility.Visible : Visibility.Collapsed;
            hostBox.IsReadOnly = choice == 2;
            if (choice == 2 && hostBox.Text is not ("localhost" or "127.0.0.1" or "::1")) hostBox.Text = "127.0.0.1";
        }
        dbChoice.SelectionChanged += (_, _) => { database = null; dbResult.Text = "连接方式已变化，请重新测试。"; dirty = true; UpdateFields(); };
        foreach (var field in new[] { hostBox, portBox, nameBox, roleBox, adminBox, migratorBox, emailBox })
            field.TextChanged += (_, _) => dirty = true;
        UpdateFields();
    }

    private Task ImportPreviousAsync()
    {
        var dialog = new Microsoft.Win32.OpenFolderDialog { Title = "选择旧版 StepMark 的实际安装目录" };
        if (dialog.ShowDialog(this) != true) return Task.CompletedTask;
        return BusyAsync(_ =>
        {
            CaptureDatabaseDraft();
            var previous = Installation.Open(dialog.FolderName, App.ProductVersion);
            if (string.Equals(previous.Root, installation!.Root, StringComparison.OrdinalIgnoreCase))
                throw new SetupFailure("CONFIG_IMPORT_SAME", "请选择旧版所在的另一个目录。");
            var old = previous.Config;
            old.RequireNoOverrides(["DATABASE_URL", "DIRECT_URL", "APP_ORIGIN", "STEPMARK_INGRESS_MODE"]);
            if (old.Get("DATABASE_URL").Length == 0) throw new SetupFailure("CONFIG_IMPORT_EMPTY", "旧目录没有找到已配置的数据库连接。");
            config = new Configuration(installation.Root, release: true, old);
            previousRoot = previous.Root;
            databaseMode = 0;
            database = null;
            dirty = true;
            Render(2);
            return Task.CompletedTask;
        });
    }

    private static string DescribeSavedTarget(Configuration saved)
    {
        try
        {
            var selected = DatabaseTarget.Parse(saved.Get("DATABASE_URL"), saved.Get("DIRECT_URL"));
            return $"{selected.Host}:{selected.Port}   /   {selected.Name}   ·   {selected.User}";
        }
        catch (DatabaseSetupException) { return "已保存的连接需要修正。"; }
    }

    private static void CheckSourceRuntimeOverrides(Installation active, Configuration settings)
    {
        if (active.IsRelease) return;
        string[] overrides = ["CARGO_TARGET_DIR", "RESEARCH_NATIVE_BINARY", "HABIT_FIT_NATIVE_MANIFEST", "HABIT_FIT_NATIVE_BINARY",
            "HABIT_FIT_ENGINE", "STEPMARK_NATIVE_RESOURCE_HOST", "STEPMARK_NATIVE_RESOURCE_HOST_SHA256"];
        settings.RequireNoOverrides(overrides);
        var conflict = overrides.FirstOrDefault(key => settings.Get(key).Length != 0);
        if (conflict is not null)
            throw new SetupFailure("NATIVE_OVERRIDE", $"现有 {conflict} 指定了外部运行组件。请通过原部署方式管理，或移除覆盖后检查向导构建的组件。");
    }

    private void CaptureDatabaseDraft()
    {
        databaseMode = dbChoice.SelectedIndex;
        dbHost = hostBox.Text.Trim();
        dbPort = portBox.Text.Trim();
        dbName = nameBox.Text.Trim();
        dbRole = roleBox.Text.Trim();
        dbPassword = dbSecret.Password;
        adminUser = adminBox.Text.Trim();
        adminPassword = adminSecret.Password;
        migrator = migratorBox.Text.Trim();
        migratorPassword = migratorSecret.Password;
        directUrl = directBox.Password;
        accountEmail = emailBox.Text.Trim();
        accountPassword = accountSecret.Password;
    }

    private async Task ProbeDatabaseAsync(CancellationToken ct)
    {
        CaptureDatabaseDraft();
        var active = installation!;
        if (config?.IsImport != true) config = active.Config;
        CheckSourceRuntimeOverrides(active, config);
        config.RequireNoOverrides(["DATABASE_URL", "DIRECT_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"]);
        if (databaseMode == 0)
            target = DatabaseTarget.Parse(config.Get("DATABASE_URL"), config.Get("DIRECT_URL"));
        else
        {
            if (!int.TryParse(dbPort, out var port)) throw new SetupFailure("DB_PORT", "请输入有效的数据库端口。");
            target = DatabaseTarget.FromFields(dbHost, port, dbName, dbRole, dbPassword,
                databaseMode == 2 ? migrator : null, databaseMode == 2 ? migratorPassword : null);
            if (databaseMode == 1 && directUrl.Length > 0) target = DatabaseTarget.Parse(target.DatabaseUrl, directUrl);
        }

        database = databaseMode == 2
            ? await DatabaseSetup.ProbeCreationAsync(target, adminUser, adminPassword, ct)
            : await DatabaseSetup.ProbeAsync(active.Root, target, ct);
        if (config.Get("RATE_LIMIT_SECRET").Length == 0 &&
            (config.Get("DATABASE_URL").Length == 0 || database.Code is "DB_EMPTY" or "DB_NEW_AVAILABLE"))
            newInstallSecret ??= Configuration.NewSecret();
        dbResult.Text = database.Message + (database.ServerVersion is int version ? $" PostgreSQL {version / 10000}。" : "");
        accountNote.Text = AccountSetupHint();
        Report("database", database.Code, database.Ready ? "Ready" : "Checked");
    }

    private string AccountSetupHint()
    {
        if (target is { IsLocal: false }) return "远程站点使用部署配置指定管理员。";
        if (database?.HasAccount == true)
            return CanChooseAccountAdministrator ? "可填写已有邮箱来指定管理员，或留空沿用当前配置。" : "已有可用本机账号，可用原账号登录。";
        return CanChooseAccountAdministrator ? "首次本机登录请填写管理员邮箱和 12–128 位密码。" : "请填写配置中指定的管理员邮箱和 12–128 位密码。";
    }

    private bool CanUseDatabase()
    {
        if (database is null || target is null) return false;
        if (!database.Ready && database.Code is not ("DB_EMPTY" or "DB_UPGRADE" or "DB_SEED_PENDING" or "DB_NEW_AVAILABLE"))
        {
            Feedback.Text = database.Message;
            return false;
        }
        if (target.IsLocal && !database.HasAccount && (accountEmail.Length == 0 || accountPassword.Length is < 12 or > 128))
        {
            Feedback.Text = "请填写登录邮箱及 12–128 位密码。";
            return false;
        }
        if (!target.IsLocal && !database.HasAccount && config is not null &&
            !(config.Get("RESEND_API_KEY").Length > 0 && config.Get("AUTH_FROM_EMAIL").Length > 0) &&
            !(config.Get("WECHAT_APP_ID").Length > 0 && config.Get("WECHAT_APP_SECRET").Length > 0))
        {
            Feedback.Text = "远程数据库需要已有可用账号，或部署配置已启用的正式登录方式。";
            return false;
        }
        if (accountEmail.Length > 0 && (!System.Net.Mail.MailAddress.TryCreate(accountEmail, out var address) || address.Address != accountEmail))
        {
            Feedback.Text = "请输入有效的登录邮箱。";
            return false;
        }
        return true;
    }
}
