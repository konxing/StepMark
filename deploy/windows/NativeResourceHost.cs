using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class NativeResourceHost
{
    private const int BasicAndIoAccounting = 8;
    private const int ExtendedLimitInformation = 9;
    private const int AssociateCompletionPort = 7;
    private const uint MemoryLimitMessage = 10;
    private const uint ProcessLimitMessage = 3;
    private const uint LimitActiveProcess = 0x00000008;
    private const uint LimitJobMemory = 0x00000200;
    private const uint LimitDieOnUnhandledException = 0x00000400;
    private const uint LimitKillOnJobClose = 0x00002000;
    private const uint StillRunning = 258;
    private const uint ProcessTerminate = 0x0001;
    private const uint ProcessSetQuota = 0x0100;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x00100000;
    private const uint StartUseStandardHandles = 0x100;
    private const uint ExtendedStartupInfo = 0x00080000;
    private const uint CreateNoWindow = 0x08000000;
    private const int HandleListAttribute = 0x00020002;
    private const int JobListAttribute = 0x0002000D;
    private const int Megabyte = 1024 * 1024;
    private const int MaxFrameBytes = 8 * Megabyte + 1;
    private const int MaxEngineStderrBytes = 64 * 1024;
    private const int MemoryFault = 10;
    private const int ProcessLimitFault = 11;
    private const int PipeFault = 12;
    private const int MonitorFault = 13;
    private const int EngineFault = 14;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit
    {
        internal long PerProcessUserTimeLimit;
        internal long PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal UIntPtr MinimumWorkingSetSize;
        internal UIntPtr MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass;
        internal uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperationCount;
        internal ulong WriteOperationCount;
        internal ulong OtherOperationCount;
        internal ulong ReadTransferCount;
        internal ulong WriteTransferCount;
        internal ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit
    {
        internal BasicLimit BasicLimitInformation;
        internal IoCounters IoInfo;
        internal UIntPtr ProcessMemoryLimit;
        internal UIntPtr JobMemoryLimit;
        internal UIntPtr PeakProcessMemoryUsed;
        internal UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicAccounting
    {
        internal long TotalUserTime;
        internal long TotalKernelTime;
        internal long ThisPeriodTotalUserTime;
        internal long ThisPeriodTotalKernelTime;
        internal uint TotalPageFaultCount;
        internal uint TotalProcesses;
        internal uint ActiveProcesses;
        internal uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobAccounting
    {
        internal BasicAccounting BasicInfo;
        internal IoCounters IoInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobCompletion
    {
        internal IntPtr Key;
        internal IntPtr Port;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal int Size;
        internal IntPtr Reserved;
        internal IntPtr Desktop;
        internal IntPtr Title;
        internal uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        internal ushort ShowWindow, ReservedBytes;
        internal IntPtr ReservedData;
        internal IntPtr StdInput;
        internal IntPtr StdOutput;
        internal IntPtr StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo Startup;
        internal IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr Process;
        internal IntPtr Thread;
        internal uint ProcessId;
        internal uint ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessBasicInformation
    {
        internal IntPtr ExitStatus, PebAddress, Affinity, BasePriority, UniqueId, ParentId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, IntPtr returnedBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existingPort, IntPtr key, uint threads);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr data, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int pid);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int kind, out ProcessBasicInformation data, int size, IntPtr returnedBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int id);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr bytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr data,
        IntPtr bytes, IntPtr previous, IntPtr returnedBytes);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string currentDirectory,
        ref StartupInfoEx startup, out ProcessInformation process);

    private sealed class Job : IDisposable
    {
        internal readonly IntPtr Handle;
        private readonly IntPtr port;
        private readonly IntPtr limitsBuffer;
        private readonly IntPtr accountingBuffer;
        private readonly uint processLimit;
        private bool disposed;

        internal Job(long memoryBytes, uint processLimit)
        {
            this.processLimit = processLimit;
            Handle = CreateJobObject(IntPtr.Zero, null);
            try
            {
                if (Handle == IntPtr.Zero) throw new InvalidOperationException();
                port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
                if (port == IntPtr.Zero) throw new InvalidOperationException();
                limitsBuffer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ExtendedLimit)));
                accountingBuffer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JobAccounting)));
                Write(AssociateCompletionPort, new JobCompletion { Port = port, Key = new IntPtr(1) }, limitsBuffer);
                SetBudget(memoryBytes);
            }
            catch
            {
                Dispose();
                throw;
            }
        }

        private void Write<T>(int kind, T value, IntPtr buffer)
        {
            Marshal.StructureToPtr(value, buffer, false);
            if (!SetInformationJobObject(Handle, kind, buffer, Marshal.SizeOf(typeof(T))))
                throw new InvalidOperationException();
        }

        internal void SetBudget(long bytes)
        {
            var limits = new ExtendedLimit();
            limits.BasicLimitInformation.LimitFlags =
                LimitActiveProcess | LimitJobMemory | LimitDieOnUnhandledException | LimitKillOnJobClose;
            limits.BasicLimitInformation.ActiveProcessLimit = processLimit;
            limits.JobMemoryLimit = (UIntPtr)(ulong)bytes;
            // The input thread may change the cap while the main thread reads accounting.
            lock (this)
            {
                if (disposed) throw new ObjectDisposedException("Job");
                Write(ExtendedLimitInformation, limits, limitsBuffer);
            }
        }

        private T Read<T>(int kind, IntPtr buffer)
        {
            if (!QueryInformationJobObject(Handle, kind, buffer, Marshal.SizeOf(typeof(T)), IntPtr.Zero))
                throw new InvalidOperationException();
            return (T)Marshal.PtrToStructure(buffer, typeof(T));
        }

        internal string Sample()
        {
            ExtendedLimit usage;
            lock (this) usage = Read<ExtendedLimit>(ExtendedLimitInformation, limitsBuffer);
            var accounting = Read<JobAccounting>(BasicAndIoAccounting, accountingBuffer);
            return ((ulong)usage.PeakJobMemoryUsed).ToString() + " " +
                (accounting.BasicInfo.TotalKernelTime + accounting.BasicInfo.TotalUserTime).ToString();
        }

        internal int Poll(uint milliseconds)
        {
            uint message;
            IntPtr key, data;
            if (!GetQueuedCompletionStatus(port, out message, out key, out data, milliseconds))
            {
                if (Marshal.GetLastWin32Error() != StillRunning) throw new InvalidOperationException();
                return -1;
            }
            if (message == MemoryLimitMessage) return MemoryFault;
            if (message == ProcessLimitMessage) return ProcessLimitFault;
            return 0;
        }

        internal void Reap()
        {
            // Only the process tree in this unnamed, non-inheritable Job can be terminated.
            TerminateJobObject(Handle, 1);
            for (int attempt = 0; attempt < 40; attempt++)
            {
                if (Read<JobAccounting>(BasicAndIoAccounting, accountingBuffer).BasicInfo.ActiveProcesses == 0)
                    break;
                Thread.Sleep(5);
            }
        }

        public void Dispose()
        {
            lock (this)
            {
                if (disposed) return;
                disposed = true;
                // Closing the last Job handle is the OS fallback if explicit reaping failed.
                Release(Handle);
                Release(port);
                if (limitsBuffer != IntPtr.Zero) Marshal.FreeHGlobal(limitsBuffer);
                if (accountingBuffer != IntPtr.Zero) Marshal.FreeHGlobal(accountingBuffer);
            }
        }
    }

    private static void Release(IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != new IntPtr(-1)) CloseHandle(handle);
    }

    private static IntPtr OpenOwner(int expectedPid, bool forService)
    {
        ProcessBasicInformation info;
        if (NtQueryInformationProcess(GetCurrentProcess(), 0, out info,
            Marshal.SizeOf(typeof(ProcessBasicInformation)), IntPtr.Zero) != 0 ||
            info.ParentId.ToInt64() != expectedPid) return IntPtr.Zero;
        uint access = Synchronize | ProcessQueryLimitedInformation;
        if (forService) access |= ProcessSetQuota | ProcessTerminate;
        IntPtr owner = OpenProcess(access, false, expectedPid);
        long parentTime, selfTime, unused;
        if (owner != IntPtr.Zero &&
            GetProcessTimes(owner, out parentTime, out unused, out unused, out unused) &&
            GetProcessTimes(GetCurrentProcess(), out selfTime, out unused, out unused, out unused) &&
            parentTime <= selfTime && WaitForSingleObject(owner, 0) == StillRunning) return owner;
        Release(owner);
        return IntPtr.Zero;
    }

    // CreateProcessW with a separate executable path and normal MS CRT argument quoting.
    private static string Quote(string value)
    {
        var result = new StringBuilder();
        result.Append('"');
        int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\') { slashes++; continue; }
            if (character == '"') result.Append('\\', slashes * 2 + 1);
            else result.Append('\\', slashes);
            slashes = 0;
            result.Append(character);
        }
        result.Append('\\', slashes * 2);
        return result.Append('"').ToString();
    }

    private static ProcessInformation StartEngine(Job job, string[] args, IntPtr input, IntPtr diagnostics)
    {
        string binary = args[4];
        var command = new StringBuilder(Quote(binary));
        for (int index = 5; index < args.Length; index++) command.Append(' ').Append(Quote(args[index]));
        IntPtr listSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref listSize);
        if (listSize == IntPtr.Zero) throw new InvalidOperationException();
        IntPtr list = IntPtr.Zero, stdHandles = IntPtr.Zero, jobHandle = IntPtr.Zero;
        bool initialized = false;
        try
        {
            list = Marshal.AllocHGlobal(listSize);
            stdHandles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            jobHandle = Marshal.AllocHGlobal(IntPtr.Size);
            initialized = InitializeProcThreadAttributeList(list, 2, 0, ref listSize);
            IntPtr stdout = GetStdHandle(-11);
            if (!initialized || !SetHandleInformation(stdout, 1, 1)) throw new InvalidOperationException();
            Marshal.WriteIntPtr(stdHandles, 0, input);
            Marshal.WriteIntPtr(stdHandles, IntPtr.Size, stdout);
            Marshal.WriteIntPtr(stdHandles, IntPtr.Size * 2, diagnostics);
            Marshal.WriteIntPtr(jobHandle, job.Handle);
            if (!UpdateProcThreadAttribute(list, 0, new IntPtr(HandleListAttribute), stdHandles,
                new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero) ||
                !UpdateProcThreadAttribute(list, 0, new IntPtr(JobListAttribute), jobHandle,
                new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new InvalidOperationException();

            var startup = new StartupInfoEx { Attributes = list };
            startup.Startup.Size = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.Startup.Flags = StartUseStandardHandles;
            startup.Startup.StdInput = input;
            startup.Startup.StdOutput = stdout;
            startup.Startup.StdError = diagnostics;
            ProcessInformation child;
            // The kernel assigns the Job in CreateProcess, before the engine can run or fork.
            if (!CreateProcess(binary, command, IntPtr.Zero, IntPtr.Zero, true,
                ExtendedStartupInfo | CreateNoWindow, IntPtr.Zero, Path.GetDirectoryName(binary),
                ref startup, out child)) throw new InvalidOperationException();
            Release(child.Thread);
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (stdHandles != IntPtr.Zero) Marshal.FreeHGlobal(stdHandles);
            if (jobHandle != IntPtr.Zero) Marshal.FreeHGlobal(jobHandle);
        }
    }

    private sealed class RunControl
    {
        private int status = -1;
        internal int Status { get { return Volatile.Read(ref status); } }
        internal void End(int result) { Interlocked.CompareExchange(ref status, result, -1); }
    }

    private static void Background(ThreadStart action)
    {
        var thread = new Thread(action) { IsBackground = true };
        thread.Start();
    }

    private static void ForwardInput(Job job, AnonymousPipeServerStream target, bool oneShot, RunControl control)
    {
        int status = 0;
        try
        {
            using (var reader = new BinaryReader(Console.OpenStandardInput()))
            {
                var buffer = new byte[8192];
                while (true)
                {
                    int first = reader.BaseStream.ReadByte();
                    if (first < 0) break;
                    int budget = first | reader.ReadByte() << 8 | reader.ReadByte() << 16 | reader.ReadByte() << 24;
                    int remaining = reader.ReadInt32();
                    if (budget < 16 || budget > 65536 || remaining < 2 || remaining > MaxFrameBytes)
                        throw new InvalidDataException();
                    job.SetBudget((long)budget * Megabyte);
                    while (remaining > 0)
                    {
                        int count = reader.Read(buffer, 0, Math.Min(remaining, buffer.Length));
                        if (count == 0) throw new EndOfStreamException();
                        target.Write(buffer, 0, count);
                        remaining -= count;
                    }
                    if (!oneShot) continue;
                    target.Dispose();
                    if (reader.BaseStream.ReadByte() >= 0) status = PipeFault;
                    break;
                }
            }
        }
        catch (IOException) { status = PipeFault; }
        catch (InvalidOperationException) { status = MonitorFault; }
        finally
        {
            target.Dispose();
            control.End(status);
        }
    }

    private static void DrainEngineStderr(Stream stderr, RunControl control)
    {
        try
        {
            var buffer = new byte[4096];
            int count = 0, read;
            while ((read = stderr.Read(buffer, 0, buffer.Length)) > 0)
            {
                count += read;
                if (count <= MaxEngineStderrBytes) continue;
                control.End(PipeFault);
                return;
            }
        }
        catch (IOException) { control.End(PipeFault); }
        catch (ObjectDisposedException) { }
    }

    private static int WaitForTree(Job job, IntPtr owner, IntPtr engine, RunControl control, TextWriter report)
    {
        var nextSample = System.Diagnostics.Stopwatch.StartNew();
        while (true)
        {
            int notice = job.Poll(25);
            if (notice > 0) return notice;
            if (WaitForSingleObject(owner, 0) != StillRunning) return 0;
            if (engine != IntPtr.Zero && WaitForSingleObject(engine, 0) != StillRunning)
            {
                // Queue notifications before reading the exit status, including allocation failures.
                do { notice = job.Poll(0); } while (notice == 0);
                if (notice > 0) return notice;
                uint noticeCode;
                return GetExitCodeProcess(engine, out noticeCode) && noticeCode == 0 ? 0 : EngineFault;
            }
            if (control.Status >= 0) return control.Status;
            if (nextSample.ElapsedMilliseconds >= 100)
            {
                report.WriteLine(job.Sample());
                nextSample.Restart();
            }
        }
    }

    private static int RunNative(string[] args, IntPtr owner, long memoryBytes)
    {
        bool once = args[3] == "once";
        using (var job = new Job(memoryBytes, 4))
        using (var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable))
        using (var diagnostics = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
        {
            var engine = StartEngine(job, args, input.ClientSafePipeHandle.DangerousGetHandle(),
                diagnostics.ClientSafePipeHandle.DangerousGetHandle());
            try
            {
                input.DisposeLocalCopyOfClientHandle();
                diagnostics.DisposeLocalCopyOfClientHandle();
                var control = new RunControl();
                Background(() => ForwardInput(job, input, once, control));
                Background(() => DrainEngineStderr(diagnostics, control));
                Console.Error.WriteLine(job.Sample());
                Console.Error.WriteLine("ready " + engine.ProcessId);
                int status = WaitForTree(job, owner, engine.Process, control, Console.Error);
                if (status == MemoryFault || status == ProcessLimitFault)
                    Console.Error.WriteLine("fault " + status);
                Console.Error.WriteLine(job.Sample());
                return status;
            }
            finally
            {
                try { job.Reap(); }
                finally { Release(engine.Process); }
            }
        }
    }

    private static int RunService(IntPtr owner, long memoryBytes)
    {
        using (var job = new Job(memoryBytes, 16))
        {
            if (!AssignProcessToJobObject(job.Handle, owner)) return MonitorFault;
            try
            {
                var control = new RunControl();
                Background(() =>
                {
                    try { while (Console.ReadLine() != null) { } }
                    catch (IOException) { }
                    finally { control.End(0); }
                });
                Console.WriteLine(job.Sample());
                return WaitForTree(job, owner, IntPtr.Zero, control, Console.Out);
            }
            finally { job.Reap(); }
        }
    }

    internal static int Main(string[] args)
    {
        bool native = args.Length >= 5 && args[0] == "--native";
        int pid;
        long memoryBytes;
        if ((!native && args.Length != 2) ||
            !int.TryParse(args[native ? 1 : 0], out pid) || pid <= 0 ||
            !long.TryParse(args[native ? 2 : 1], out memoryBytes) ||
            memoryBytes < 16 * Megabyte || memoryBytes > 65536L * Megabyte ||
            (native && (args[3] != "once" && args[3] != "session" || !Path.IsPathRooted(args[4]))))
            return MonitorFault;
        IntPtr owner = OpenOwner(pid, !native);
        if (owner == IntPtr.Zero) return MonitorFault;
        try { return native ? RunNative(args, owner, memoryBytes) : RunService(owner, memoryBytes); }
        catch (Exception) { return MonitorFault; }
        finally { Release(owner); }
    }
}
