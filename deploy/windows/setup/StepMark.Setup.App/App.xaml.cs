using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Windows;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

public partial class App : Application
{
    internal static string Metadata(string name) => typeof(App).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .FirstOrDefault(a => a.Key == name)?.Value ?? "";
    internal static string ProductVersion => Metadata("StepMarkProductVersion");
    internal static string ReleasePin => Metadata("StepMarkReleaseManifestSha256");

    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        if (e.Args.Length > 0 && e.Args[0] == "--doctor")
        {
            var root = e.Args.Length > 1 ? e.Args[1] : AppContext.BaseDirectory;
            var items = new List<object>();
            int code;
            try
            {
                var installation = Installation.Open(root, ProductVersion);
                var build = new BuildSteps(installation, installation.State, ReleasePin);
                var integrity = await installation.VerifyReleaseAsync(ReleasePin, CancellationToken.None);
                items.Add(new { step = "package", code = integrity.Code, ready = integrity.IsReady });
                var environment = integrity.IsReady ? await build.DetectEnvironmentAsync(CancellationToken.None) : Probe.Blocked("UNTRUSTED_PACKAGE", "");
                items.Add(new { step = "environment", code = environment.Code, ready = environment.IsReady });
                items.Add(new { step = "port8080", code = BuildSteps.PortInUse() ? "IN_USE" : "AVAILABLE" });
                code = integrity.IsReady && environment.IsReady ? 0 : 1;
            }
            catch (Exception exception)
            {
                items.Add(new { step = "doctor", code = exception is SetupFailure failure ? failure.Code : exception is TimeoutException ? "TOOL_TIMEOUT" : "DOCTOR_FAILED" });
                code = 1;
            }
            using var output = new StreamWriter(Console.OpenStandardOutput());
            output.WriteLine(JsonSerializer.Serialize(new { version = 1, setup = ProductVersion, checks = items }));
            output.Flush();
            Shutdown(code);
            return;
        }

        var preferred = e.Args is ["--root", var location] ? location : AppContext.BaseDirectory;
        for (DirectoryInfo? folder = new(preferred); folder is not null; folder = folder.Parent)
        {
            if (File.Exists(Path.Combine(folder.FullName, "stepmark-setup.json")) ||
                File.Exists(Path.Combine(folder.FullName, "deploy/windows/start-site.mjs")))
            {
                preferred = folder.FullName;
                break;
            }
            if (e.Args.Length > 0) break;
        }
        ShutdownMode = ShutdownMode.OnMainWindowClose;
        MainWindow = new MainWindow(preferred);
        MainWindow.Show();
    }
}
