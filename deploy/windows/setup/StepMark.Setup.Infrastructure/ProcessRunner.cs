using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public sealed record ProcessResult(int ExitCode, string Stdout, string Stderr);

public static class ProcessRunner
{
    public const string BrokerArgument = "--owned-process-broker";
    private const uint LimitPriorityClass = 0x20;
    private const uint LimitKillOnClose = 0x2000;
    private const uint BelowNormalPriorityClass = 0x4000;
    private const int ExtendedLimitInformation = 9;
    private const int CpuRateControlInformation = 15;
    private const uint CpuRateEnableHardCap = 0x1 | 0x4;
    private static readonly Encoding Utf8 = new UTF8Encoding(false);
    private sealed record Request(string File, string[] Args, string Directory, string? Input,
        IReadOnlyDictionary<string, string?>? Environment);

    public static async Task<ProcessResult> RunAsync(string executable, IReadOnlyList<string> arguments,
        string directory, CancellationToken ct, string? input = null,
        IReadOnlyDictionary<string, string?>? environment = null, TimeSpan? timeout = null, bool limitBuildLoad = false)
    {
        ct.ThrowIfCancellationRequested();
        if (!Path.IsPathFullyQualified(executable) || !File.Exists(executable))
            throw new SetupFailure("TOOL_MISSING", "找不到需要的工具。请重新检查环境。");

        using var owner = CreateOwner(limitBuildLoad);
        using var broker = Start(Environment.ProcessPath!, [BrokerArgument], directory);
        if (!AssignProcessToJobObject(owner, broker.SafeHandle))
        {
            broker.Kill();
            throw new SetupFailure("PROCESS_OWNER", "系统无法建立安装进程回收边界。请从 Windows 桌面重新打开向导。");
        }

        var reply = ReadBoundedAsync(broker.StandardOutput);
        var errors = ReadBoundedAsync(broker.StandardError);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout ?? TimeSpan.FromMinutes(20));
        try
        {
            var request = JsonSerializer.Serialize(new Request(executable, [.. arguments], directory, input, environment));
            await broker.StandardInput.WriteLineAsync(request.AsMemory(), deadline.Token);
            broker.StandardInput.Close();
            await broker.WaitForExitAsync(deadline.Token);
            // Closing the job also releases pipe handles left open by a grandchild.
            owner.Dispose();
            return new(broker.ExitCode, await reply, await errors);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new TimeoutException(); }
    }

    public static int RunBroker()
    {
        // The broker cannot execute anything before its caller assigns it to a Job and sends the request.
        try { return ExecuteBrokerAsync().GetAwaiter().GetResult(); }
        catch { return 126; }
    }

    private static async Task<int> ExecuteBrokerAsync()
    {
        using var reader = new StreamReader(Console.OpenStandardInput(), Utf8);
        var payload = await reader.ReadLineAsync();
        if (payload is null || payload.Length > 256 * 1024) return 125;
        var request = JsonSerializer.Deserialize<Request>(payload);
        if (request is null || !Path.IsPathFullyQualified(request.File)) return 125;
        using var process = Start(request.File, request.Args, request.Directory, request.Environment);
        var stdout = process.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        var stderr = process.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
        try
        {
            if (request.Input is not null) await process.StandardInput.WriteAsync(request.Input);
        }
        catch (IOException) { }
        finally { process.StandardInput.Close(); }
        await process.WaitForExitAsync();
        await Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(3));
        return process.ExitCode;
    }

    private static Process Start(string executable, IReadOnlyList<string> args, string directory,
        IReadOnlyDictionary<string, string?>? environment = null)
    {
        var info = new ProcessStartInfo(executable)
        {
            WorkingDirectory = directory, CreateNoWindow = true, UseShellExecute = false,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = Utf8, StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        if (environment is not null)
            foreach (var (key, value) in environment)
                if (value is null) info.Environment.Remove(key);
                else info.Environment[key] = value;
        try { return Process.Start(info) ?? throw new Win32Exception(); }
        catch (Win32Exception) { throw new SetupFailure("TOOL_START", "工具无法启动。请检查其来源、权限及 Windows 安全通知。"); }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader)
    {
        var content = new StringBuilder();
        var chunk = new char[2048];
        int count;
        while ((count = await reader.ReadAsync(chunk)) != 0)
        {
            content.Append(chunk, 0, count);
            if (content.Length > 64 * 1024) content.Remove(0, content.Length - 64 * 1024);
        }
        return content.ToString();
    }

    private static SafeFileHandle CreateOwner(bool limitBuildLoad)
    {
        var handle = CreateJobObjectW(IntPtr.Zero, null);
        if (handle.IsInvalid) throw new SetupFailure("PROCESS_OWNER", "无法初始化安装进程回收边界。");
        var info = new ExtendedLimit { Basic = new BasicLimit { Flags = LimitKillOnClose } };
        if (limitBuildLoad)
        {
            info.Basic.Flags |= LimitPriorityClass;
            info.Basic.Priority = BelowNormalPriorityClass;
        }
        if (!SetInformationJobObject(handle, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf<ExtendedLimit>()))
        {
            handle.Dispose();
            throw new SetupFailure("PROCESS_OWNER", "无法限制安装进程的生命周期。");
        }
        if (limitBuildLoad)
        {
            var cpu = new CpuRateControl
            {
                Flags = CpuRateEnableHardCap,
                Rate = Math.Max(2500u, 10000u / (uint)Environment.ProcessorCount)
            };
            // Some Remote Desktop configurations disallow a hard quota; the job still runs below normal priority.
            SetCpuRate(handle, CpuRateControlInformation, ref cpu, (uint)Marshal.SizeOf<CpuRateControl>());
        }
        return handle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit
    {
        public long PerProcess, PerJob;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit
    {
        public BasicLimit Basic;
        public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct CpuRateControl { public uint Flags, Rate; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr attrs, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimit info, uint size);
    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)]
    private static extern bool SetCpuRate(SafeFileHandle job, int kind, ref CpuRateControl info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
}
