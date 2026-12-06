using System.IO;
using System.Windows.Controls;
using Microsoft.Win32;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class MainWindow
{
    private void AddPostgreSqlGuide(Panel guides)
    {
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var suggested = Path.Combine(programFiles, "PostgreSQL", "17");
        guides.Children.Add(Paragraph("首次安装 PostgreSQL", true));
        guides.Children.Add(Paragraph($"官方安装包为 PostgreSQL {PostgreSqlInstaller.Version} Windows x64，约 397 MiB，由 {PostgreSqlInstaller.Publisher} 发布。安装需要 Windows 管理员授权。"));
        guides.Children.Add(Paragraph("先下载，再通过下方按钮核对文件。校验通过后双击下载的安装包，核对 Windows 显示的发布者。"));
        guides.Children.Add(Paragraph($"可在 EDB 安装界面确认程序位置（例如 {suggested}）和专用数据目录（例如 {Path.Combine(suggested, "data")}）。选中 PostgreSQL Server 和 Command Line Tools，并记住为数据库管理员 postgres 设置的密码。"));
        guides.Children.Add(Paragraph("本机使用 127.0.0.1 和密码认证。默认端口是 5432，已占用时在 EDB 中选择另一个空闲端口。保持防火墙现有设置。完成后点「重新检查」，再到数据库页填写实际端口和管理员凭据。"));
        ActionRow(guides, ("下载 PostgreSQL 17.12 x64", () => OpenGuideAsync(PostgreSqlInstaller.Download)),
            ("核对已下载的安装包", VerifyPostgreSqlInstallerAsync),
            ("查看 EDB 官方安装步骤", () => OpenGuideAsync("https://www.enterprisedb.com/docs/supported-open-source/postgresql/installing/windows/")));
    }

    private Task VerifyPostgreSqlInstallerAsync()
    {
        var dialog = new OpenFileDialog { Title = "选择 EDB 安装包", FileName = PostgreSqlInstaller.FileName, Filter = "Windows 安装包|*.exe" };
        if (dialog.ShowDialog(this) != true) return Task.CompletedTask;
        return BusyAsync(async ct =>
        {
            Footer.Text = "正在检查安装文件的摘要和 Windows 签名…";
            try { await Task.Run(() => PostgreSqlInstaller.VerifyAsync(dialog.FileName, ct), ct); }
            finally { Footer.Text = Names[page]; }
            Report("postgresql-installer", "PG_INSTALLER_VERIFIED", "Verified");
            ShowSuccess($"安装包的 SHA-256 和 {PostgreSqlInstaller.Publisher} 签名均已核对。可在文件资源管理器中打开安装包。");
        });
    }
}
