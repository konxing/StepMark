using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class SourceBuildIntegration
{
    public static async Task RunAsync(string root)
    {
        var installation = Installation.Open(root, "3.7.1");
        if (!Path.GetFileName(installation.Root).StartsWith("StepMark source acceptance ", StringComparison.Ordinal) ||
            installation.IsRelease || Directory.Exists(installation.At(".git")) || installation.Config.Values.Count != 0)
            throw new InvalidOperationException("The source smoke requires an explicitly named ZIP-style test copy without configuration.");

        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(25));
        var state = installation.State;
        var build = new BuildSteps(installation, state, "");
        var plan = new InstallPlan(build.Steps());
        using (state.Acquire())
        using (installation.AcquireWriteLock())
            await plan.RunAsync(state, new ConsoleProgress(), deadline.Token);

        var second = await plan.DetectAsync(deadline.Token);
        if (second.Any(item => !item.Probe.IsReady)) throw new InvalidOperationException("The unchanged source build did not skip every validated step.");
        var token = deadline.Token;
        await AssertInvalidation(plan, installation.At("apps/web/src/app/api/v1/catalog/route.ts"), ["web"], token);
        await AssertInvalidation(plan, installation.At("package-lock.json"), ["dependencies", "prisma", "web"], token);
        await AssertInvalidation(plan, installation.At("packages/core/native/habit_fit.c"), ["c17"], token);
        await AssertInvalidation(plan, installation.At("packages/core/native-research/src/lib.rs"), ["research"], token);
        await AssertInvalidation(plan, installation.At("packages/core/native/bin/stepmark-habit-fit-c17-v1.exe"), ["c17"], token);
        Console.WriteLine("PASS ZIP-style source build and skips; isolated Web, lockfile, C17 and Rust invalidation; modified C17 binary rejected.");
    }

    private static async Task AssertInvalidation(InstallPlan plan, string path, string[] expected, CancellationToken ct)
    {
        var origin = await File.ReadAllBytesAsync(path, ct);
        try
        {
            await File.AppendAllTextAsync(path, "\n", ct);
            var changed = await plan.DetectAsync(ct);
            var invalidated = changed.Where(item => !item.Probe.IsReady).Select(item => item.Id).ToArray();
            if (!invalidated.SequenceEqual(expected))
                throw new InvalidOperationException($"Changing {Path.GetFileName(path)} invalidated [{string.Join(", ", invalidated)}], expected [{string.Join(", ", expected)}].");
        }
        finally { await File.WriteAllBytesAsync(path, origin); }
    }

    private sealed class ConsoleProgress : IProgress<PlanItem>
    {
        public void Report(PlanItem item) => Console.WriteLine($"{item.Id} {item.Probe.State} {item.Probe.Code}");
    }
}
