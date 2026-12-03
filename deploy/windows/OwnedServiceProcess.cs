using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

/// <summary>
/// Owns only the launcher process this manager started. Stop sends its graceful
/// control line, then falls back to killing that root; NativeResourceHost reaps
/// the root's Job Object. No operation searches for or kills processes by name.
/// </summary>
internal sealed class OwnedServiceProcess : IDisposable
{
    private Process process;

    public bool IsRunning
    {
        get
        {
            Process child;
            lock (this) child = process;
            if (child == null) return false;
            try { return !child.HasExited; }
            catch (InvalidOperationException) { return false; }
        }
    }

    public int ProcessId
    {
        get
        {
            Process child;
            lock (this) child = process;
            if (child == null) return -1;
            try { return child.HasExited ? -1 : child.Id; }
            catch (InvalidOperationException) { return -1; }
        }
    }

    public bool Start(
        ProcessStartInfo startInfo,
        DataReceivedEventHandler onOutput,
        DataReceivedEventHandler onError)
    {
        lock (this)
        {
            if (IsRunning) return false;
            ReleaseExitedUnsafe();
            var child = new Process { StartInfo = startInfo };
            if (onOutput != null) child.OutputDataReceived += onOutput;
            if (onError != null) child.ErrorDataReceived += onError;
            try
            {
                if (!child.Start()) throw new InvalidOperationException("The owned service did not start.");
                process = child;
                if (startInfo.RedirectStandardOutput) child.BeginOutputReadLine();
                if (startInfo.RedirectStandardError) child.BeginErrorReadLine();
                return true;
            }
            catch
            {
                if (process == child) process = null;
                try {
                    if (!child.HasExited) child.Kill();
                    child.WaitForExit(3000);
                } catch { }
                child.Dispose();
                throw;
            }
        }
    }

    public bool TryTakeExitCode(out int exitCode)
    {
        Process child;
        lock (this) child = process;
        if (child == null) { exitCode = 0; return false; }
        try
        {
            if (!child.HasExited) { exitCode = 0; return false; }
            exitCode = child.ExitCode;
            lock (this) if (process == child) process = null;
            child.Dispose();
            return true;
        }
        catch (InvalidOperationException)
        {
            exitCode = 0;
            return false;
        }
    }

    public async Task<bool> StopAsync(int gracefulMilliseconds, int fallbackMilliseconds)
    {
        Process child;
        lock (this) child = process;
        if (child == null) return true;
        RequestGracefulStop(child);
        if (!await Task.Run(() => child.WaitForExit(gracefulMilliseconds)))
        {
            try { if (!child.HasExited) child.Kill(); }
            catch (InvalidOperationException) { }
        }
        bool exited = await Task.Run(() => child.WaitForExit(fallbackMilliseconds));
        if (!exited) return false;
        lock (this) if (process == child) process = null;
        child.Dispose();
        return true;
    }

    public bool StopSynchronously(int gracefulMilliseconds, int fallbackMilliseconds)
    {
        Process child;
        lock (this) child = process;
        if (child == null) return true;
        RequestGracefulStop(child);
        bool exited = child.WaitForExit(gracefulMilliseconds);
        if (!exited)
        {
            try { if (!child.HasExited) child.Kill(); }
            catch (InvalidOperationException) { }
            exited = child.WaitForExit(fallbackMilliseconds);
        }
        if (!exited) return false;
        lock (this) if (process == child) process = null;
        child.Dispose();
        return true;
    }

    private static void RequestGracefulStop(Process child)
    {
        try
        {
            child.StandardInput.WriteLine("stop");
            child.StandardInput.Flush();
        }
        catch (IOException) { }
        catch (InvalidOperationException) { }
    }

    private void ReleaseExitedUnsafe()
    {
        if (process == null) return;
        try
        {
            if (process.HasExited)
            {
                process.Dispose();
                process = null;
            }
        }
        catch (InvalidOperationException)
        {
            process.Dispose();
            process = null;
        }
    }

    public void Dispose()
    {
        bool stopped = StopSynchronously(1500, 3000);
        Process child;
        lock (this) child = process;
        if (!stopped && child != null) {
            // Disposing a Process object alone would abandon a live owned tree.
            // Kill only this root and keep the final confirmation bounded too.
            try {
                if (!child.HasExited) child.Kill();
                stopped = child.WaitForExit(3000);
            } catch (InvalidOperationException) { stopped = true; }
        }
        if (stopped) {
            lock (this) if (process == child) process = null;
            if (child != null) child.Dispose();
        }
    }
}