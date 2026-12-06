using System.Diagnostics;
using System.Globalization;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class CrashRecoveryIntegration
{
    private const string Step = "build-fixture";

    public static async Task WaitForTerminationAsync(string root)
    {
        var state = new InstallState(root, "test", root);
        using var installLock = state.Acquire();
        var plan = new InstallPlan([new(Step, "临时构建", _ => Task.FromResult(Probe.Needs("BUILD", "Build required")), async ct =>
        {
            await ProcessRunner.RunAsync(Environment.ProcessPath!, ["--wait-owned-process", Path.Combine(root, "child.pid")], root, ct);
        })]);
        await plan.RunAsync(state, new Progress<PlanItem>(), CancellationToken.None);
    }

    public static async Task RunAsync(string root)
    {
        Directory.CreateDirectory(root);
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true };
        start.ArgumentList.Add("--crash-fixture-parent");
        start.ArgumentList.Add(root);
        using var parent = Process.Start(start) ?? throw new InvalidOperationException("Crash fixture launcher did not start.");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        try
        {
            var marker = Path.Combine(root, "child.pid");
            while (!File.Exists(marker) || new FileInfo(marker).Length == 0)
                await Task.Delay(75, deadline.Token);
            var pid = int.Parse(await File.ReadAllTextAsync(marker, deadline.Token), CultureInfo.InvariantCulture);
            using var child = Process.GetProcessById(pid);
            // Kill only the test installer itself. The Job Object must reap its broker and child.
            parent.Kill(entireProcessTree: false);
            await parent.WaitForExitAsync(deadline.Token);
            await child.WaitForExitAsync(deadline.Token);
            var restarted = new InstallState(root, "test", root);
            using var installLock = restarted.Acquire();
            if (restarted.Get(Step)?.State != StepState.Running)
                throw new InvalidOperationException("The interrupted installation must retain its unfinished journal.");
            var verifiedOutput = Path.Combine(root, "verified");
            var repair = new InstallPlan([new(Step, "临时构建", _ => Task.FromResult(File.Exists(verifiedOutput)
                ? Probe.Ready("Verified") : Probe.Needs("BUILD", "Build required")),
                ct => File.WriteAllTextAsync(verifiedOutput, "fixture", ct))]);
            await repair.RunAsync(restarted, new Progress<PlanItem>(), deadline.Token);
            if (restarted.Get(Step)?.State != StepState.Verified)
                throw new InvalidOperationException("The restarted installer did not verify the incomplete step.");
            Console.WriteLine("PASS installer process crash reaps the owned child; restart verifies the unfinished step.");
        }
        finally
        {
            if (!parent.HasExited)
            {
                parent.Kill(entireProcessTree: false);
                await parent.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            }
        }
    }
}
