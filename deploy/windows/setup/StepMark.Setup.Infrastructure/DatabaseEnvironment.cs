using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: InternalsVisibleTo("StepMark.Setup.Tests")]

namespace StepMark.Setup.Infrastructure;

public sealed record LocalPostgreSqlService(string ServiceName, string Version, string Status, int? LivePort,
    string DataDirectory, string ControlPath)
{
    internal string ConfigurationFingerprint { get; init; } = "";
}

public static class DatabaseEnvironment
{
    private const uint ManagerConnect = 0x0001;
    private const uint ServiceQueryConfig = 0x0001;
    private const uint ServiceQueryStatus = 0x0004;
    private const uint ServiceWin32OwnProcess = 0x0010;
    private const int ErrorInsufficientBuffer = 122;

    private sealed record Registration(string Name, string? BaseDirectory, string? DataDirectory, string? Version);

    public static IReadOnlyList<LocalPostgreSqlService> DetectLocalServices()
    {
        if (!OperatingSystem.IsWindows()) return [];
        using var manager = OpenSCManager(null, null, ManagerConnect);
        if (manager.IsInvalid) return [];
        var services = new List<LocalPostgreSqlService>();
        foreach (var registration in ReadRegistrations())
        {
            using var service = OpenService(manager, registration.Name, ServiceQueryConfig | ServiceQueryStatus);
            var verified = Inspect(registration, service);
            if (verified is not null) services.Add(verified);
        }
        return services;
    }

    [SupportedOSPlatform("windows")]
    private static IReadOnlyList<Registration> ReadRegistrations()
    {
        using var root = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\PostgreSQL\Installations");
        if (root is null) return [];
        var registrations = new List<Registration>();
        foreach (var id in root.GetSubKeyNames())
        {
            using var installation = root.OpenSubKey(id);
            if (installation?.GetValue("Service ID") is not string serviceName ||
                !Regex.IsMatch(serviceName, @"\A[A-Za-z0-9._-]{1,120}\z", RegexOptions.CultureInvariant))
                continue;
            registrations.Add(new(serviceName,
                installation.GetValue("Base Directory", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string,
                installation.GetValue("Data Directory", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string,
                installation.GetValue("Version") as string));
        }
        return registrations.GroupBy(registration => registration.Name, StringComparer.OrdinalIgnoreCase)
            .Where(group => group.Count() == 1).Select(group => group.Single()).ToArray();
    }

    private static LocalPostgreSqlService? Inspect(Registration registration, ServiceHandle service)
    {
        var basePath = LocalPath(registration.BaseDirectory);
        var dataPath = LocalPath(registration.DataDirectory);
        if (basePath is null || dataPath is null) return null;

        var controlPath = Path.Combine(basePath, "bin", "pg_ctl.exe");
        if (!File.Exists(controlPath) || !File.Exists(Path.Combine(basePath, "bin", "postgres.exe"))) return null;
        var commandLine = ReadServiceCommandLine(service);
        if (!ServiceCommandMatches(commandLine, registration.Name, controlPath, dataPath)) return null;
        var status = Query(service);
        var version = registration.Version is { } value && Regex.IsMatch(value, @"\A\d+(?:[.-]\d+){0,4}\z") ? value : "未知";
        return new(registration.Name, version, status, status == "Running" ? ReadLivePort(dataPath) : null, dataPath, controlPath)
        {
            ConfigurationFingerprint = Convert.ToHexString(SHA256.HashData(Encoding.Unicode.GetBytes(commandLine!)))
        };
    }

    // The caller must get explicit consent for this registered instance before UAC.
    public static async Task StartAsync(LocalPostgreSqlService approved, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!OperatingSystem.IsWindows())
            throw new DatabaseSetupException("DB_SERVICE_PLATFORM", "只能在 Windows 启动已注册的 PostgreSQL 服务。");

        var registration = ReadRegistrations().SingleOrDefault(item => string.Equals(item.Name, approved.ServiceName, StringComparison.OrdinalIgnoreCase));
        if (registration is null)
            throw new DatabaseSetupException("DB_SERVICE_IDENTITY", "未能重新核对已确认的 PostgreSQL 实例。请重新检查环境。");

        // Keep the checked service object open while the elevated command uses its name.
        using var manager = OpenSCManager(null, null, ManagerConnect);
        using var service = OpenService(manager, registration.Name, ServiceQueryConfig | ServiceQueryStatus);
        var current = Inspect(registration, service);
        if (current is null || !SameIdentity(approved, current))
            throw new DatabaseSetupException("DB_SERVICE_IDENTITY", "PostgreSQL 服务的执行程序或数据目录已变化。请重新检查环境。");
        if (current.Status == "Running") return;
        if (current.Status != "Stopped")
            throw new DatabaseSetupException("DB_SERVICE_STATE", "只允许启动已核对、当前停止的本机 PostgreSQL 服务。");

        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"))
        {
            Verb = "runas", UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = Environment.SystemDirectory
        };
        start.ArgumentList.Add("start");
        start.ArgumentList.Add(current.ServiceName);
        try
        {
            using var process = await Task.Run(() => Process.Start(start), ct);
            if (process is null) throw new Win32Exception();
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(25));
            await process.WaitForExitAsync(deadline.Token);
            if (process.ExitCode != 0)
                throw new DatabaseSetupException("DB_SERVICE_START", "Windows 未能启动目标 PostgreSQL 服务，请检查服务设置。");
            while (Query(service) == "StartPending")
                await Task.Delay(250, deadline.Token);
            if (Query(service) != "Running")
                throw new DatabaseSetupException("DB_SERVICE_START", "目标 PostgreSQL 服务启动后未进入运行状态。");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new DatabaseSetupException("DB_SERVICE_TIMEOUT", "等待 PostgreSQL 服务启动超时，请重新检测状态。");
        }
        catch (Win32Exception error)
        {
            throw new DatabaseSetupException(error.NativeErrorCode == 1223 ? "DB_SERVICE_DECLINED" : "DB_SERVICE_START",
                error.NativeErrorCode == 1223 ? "已取消 Windows 管理员授权。" : "无法启动目标 PostgreSQL 服务。");
        }
    }

    internal static bool SameIdentity(LocalPostgreSqlService approved, LocalPostgreSqlService current) =>
        string.Equals(approved.ServiceName, current.ServiceName, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(approved.ControlPath, current.ControlPath, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(approved.DataDirectory, current.DataDirectory, StringComparison.OrdinalIgnoreCase) &&
        approved.ConfigurationFingerprint.Length != 0 && approved.ConfigurationFingerprint == current.ConfigurationFingerprint;

    private static string? LocalPath(string? path)
    {
        if (path is null || path.Length < 3 || !char.IsAsciiLetter(path[0]) || path[1] != ':' ||
            path[2] is not ('\\' or '/') || path.AsSpan(2).Contains(':') || path.Any(char.IsControl)) return null;
        try { return Path.TrimEndingDirectorySeparator(Path.GetFullPath(path)); }
        catch (Exception error) when (error is ArgumentException or IOException or NotSupportedException) { return null; }
    }

    internal static bool ServiceCommandMatches(string? commandLine, string serviceName, string controlPath, string dataDirectory)
    {
        if (string.IsNullOrWhiteSpace(commandLine) || !OperatingSystem.IsWindows() ||
            commandLine.Contains("\"\"", StringComparison.Ordinal)) return false;
        var argv = CommandLineToArgv(commandLine, out var count);
        if (argv == IntPtr.Zero) return false;
        try
        {
            if (count < 6 || !string.Equals(LocalPath(Argument(0)), controlPath, StringComparison.OrdinalIgnoreCase) ||
                Argument(1) != "runservice") return false;
            var seen = new HashSet<string>(StringComparer.Ordinal);
            for (var index = 2; index < count; index++)
            {
                var option = Argument(index);
                if (!seen.Add(option)) return false;
                if (option is "-w" or "-W" or "-s") continue;
                if (++index == count) return false;
                var value = Argument(index);
                if (value.Contains('"')) return false;
                // Arbitrary postgres options (-o), executables (-p), and unknown switches can redirect the instance.
                var valid = option switch
                {
                    "-N" => string.Equals(value, serviceName, StringComparison.OrdinalIgnoreCase),
                    "-D" => string.Equals(LocalPath(value), dataDirectory, StringComparison.OrdinalIgnoreCase),
                    "-e" => value.Length > 0 && value[0] != '-',
                    "-t" => int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var seconds) && seconds > 0,
                    _ => false
                };
                if (!valid) return false;
            }
            return seen.Contains("-N") && seen.Contains("-D");
        }
        finally { LocalFree(argv); }

        string Argument(int index) => Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, index * IntPtr.Size)) ?? "";
    }

    private static string? ReadServiceCommandLine(ServiceHandle service)
    {
        if (service.IsInvalid || QueryServiceConfig(service, IntPtr.Zero, 0, out var required) ||
            Marshal.GetLastWin32Error() != ErrorInsufficientBuffer || required > 8192 || required < Marshal.SizeOf<ServiceConfig>()) return null;
        var buffer = Marshal.AllocHGlobal((int)required);
        try
        {
            if (!QueryServiceConfig(service, buffer, required, out _)) return null;
            var config = Marshal.PtrToStructure<ServiceConfig>(buffer);
            return config.ServiceType == ServiceWin32OwnProcess ? Marshal.PtrToStringUni(config.BinaryPath) : null;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static string Query(ServiceHandle service)
    {
        if (service.IsInvalid || !QueryServiceStatus(service, out var information)) return "Unknown";
        return information.CurrentState switch
        {
            1 => "Stopped",
            2 => "StartPending",
            3 => "StopPending",
            4 => "Running",
            5 or 6 or 7 => "Paused",
            _ => "Unknown"
        };
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceConfig
    {
        public uint ServiceType;
        public uint StartType;
        public uint ErrorControl;
        public IntPtr BinaryPath;
        public IntPtr LoadOrderGroup;
        public uint TagId;
        public IntPtr Dependencies;
        public IntPtr ServiceStartName;
        public IntPtr DisplayName;
    }

    private static int? ReadLivePort(string dataPath)
    {
        try
        {
            var file = new FileInfo(Path.Combine(dataPath, "postmaster.pid"));
            if (!file.Exists || file.Length > 4096) return null;
            var line = File.ReadLines(file.FullName).Skip(3).FirstOrDefault();
            return int.TryParse(line, out var port) && port is >= 1 and <= 65535 ? port : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Status
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceExitCode;
        public uint CheckPoint;
        public uint WaitHint;
    }

    private sealed class ServiceHandle() : SafeHandleZeroOrMinusOneIsInvalid(ownsHandle: true)
    {
        protected override bool ReleaseHandle() => CloseServiceHandle(handle);
    }

    [DllImport("advapi32.dll", EntryPoint = "OpenSCManagerW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern ServiceHandle OpenSCManager(string? machine, string? database, uint access);

    [DllImport("advapi32.dll", EntryPoint = "OpenServiceW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern ServiceHandle OpenService(ServiceHandle manager, string name, uint access);
    [DllImport("advapi32.dll", EntryPoint = "QueryServiceConfigW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceConfig(ServiceHandle service, IntPtr config, uint size, out uint required);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatus(ServiceHandle service, out Status status);

    [DllImport("advapi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr handle);
    [DllImport("shell32.dll", EntryPoint = "CommandLineToArgvW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CommandLineToArgv(string commandLine, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}
