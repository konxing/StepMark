using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.App;

internal static class EntryPoint
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is [ProcessRunner.BrokerArgument]) return ProcessRunner.RunBroker();
        var app = new App();
        app.InitializeComponent();
        return app.Run();
    }
}
