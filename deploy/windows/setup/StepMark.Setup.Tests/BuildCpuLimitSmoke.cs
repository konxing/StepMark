using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class BuildCpuLimitSmoke
{
    internal const string ChildArgument = "--report-build-cpu-limit";

    internal static async Task RunAsync(string scratch)
    {
        async Task<ObservedLimit> Probe(bool limited)
        {
            var run = await ProcessRunner.RunAsync(Environment.ProcessPath!, [ChildArgument], scratch, CancellationToken.None,
                timeout: TimeSpan.FromSeconds(20), limitBuildLoad: limited);
            if (run.ExitCode != 0) throw new InvalidOperationException("The Windows Job Object CPU fixture did not start.");
            return JsonSerializer.Deserialize<ObservedLimit>(run.Stdout)!;
        }

        var build = await Probe(true);
        var ordinary = await Probe(false);
        var expected = Math.Max(2500u, 10000u / (uint)Environment.ProcessorCount);
        if (build.Priority != ProcessPriorityClass.BelowNormal || ordinary.Flags != 0 ||
            build.Flags != 0 && (build.Flags != 5 || build.Rate != expected))
            throw new InvalidOperationException("Only build children should inherit the expected CPU allowance and lower priority.");
        Console.WriteLine(build.Flags == 0 ? "PASS build job below-normal priority; Windows CPU hard limit unavailable."
            : $"PASS build job below-normal priority and {build.Rate / 100d:g}% CPU hard limit. Ordinary tools have no hard limit.");
    }

    internal static int ReportChild()
    {
        using var process = Process.GetCurrentProcess();
        var queried = QueryInformationJobObject(IntPtr.Zero, 15, out var info, (uint)Marshal.SizeOf<RateInfo>(), out _);
        Console.WriteLine(JsonSerializer.Serialize(new ObservedLimit(process.PriorityClass, queried ? info.Flags : 0, queried ? info.Rate : 0)));
        return 0;
    }

    private sealed record ObservedLimit(ProcessPriorityClass Priority, uint Flags, uint Rate);
    [StructLayout(LayoutKind.Sequential)]
    private struct RateInfo { public uint Flags, Rate; }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, out RateInfo info, uint size, out uint written);
}
