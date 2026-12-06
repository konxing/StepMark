using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class SetupHandoff
{
    public string Root { get; private set; }
    public string Node { get; private set; }
    public string Receipt { get; private set; }
    public bool Start { get; private set; }
    public bool Public { get; private set; }

    public static SetupHandoff Parse(string[] arguments)
    {
        var result = new SetupHandoff();
        for (int index = 0; index < arguments.Length; index++) {
            switch (arguments[index]) {
                case "--root":
                    if (result.Root != null) return null;
                    result.Root = ReadPath(arguments, ref index);
                    if (result.Root == null || !Directory.Exists(result.Root)) return null;
                    break;
                case "--node":
                    if (result.Node != null) return null;
                    result.Node = ReadPath(arguments, ref index);
                    if (result.Node == null || !File.Exists(result.Node) ||
                        !String.Equals(Path.GetFileName(result.Node), "node.exe", StringComparison.OrdinalIgnoreCase)) return null;
                    break;
                case "--receipt":
                    if (result.Receipt != null) return null;
                    result.Receipt = ReadPath(arguments, ref index);
                    if (result.Receipt == null || !IsReceiptPath(result.Receipt)) return null;
                    break;
                case "--start":
                    if (result.Start) return null;
                    result.Start = true;
                    break;
                case "--public":
                    if (result.Public) return null;
                    result.Public = true;
                    break;
                default: return null;
            }
        }
        if ((result.Start || result.Receipt != null || result.Node != null) && result.Root == null) return null;
        if (result.Receipt != null && !result.Start) return null;
        return result;
    }

    private static string ReadPath(string[] arguments, ref int index)
    {
        if (++index >= arguments.Length) return null;
        string path = arguments[index];
        if (!Regex.IsMatch(path, @"^[A-Za-z]:[\\/][^\x00-\x1f:<>""|?*]+$")) return null;
        try { return Path.GetFullPath(path); }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (PathTooLongException) { return null; }
    }

    private static bool IsReceiptPath(string path)
    {
        string baseDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StepMark", "Setup");
        if (!path.StartsWith(baseDirectory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
            !Regex.IsMatch(Path.GetFileName(path), @"^handoff-[0-9a-f]{32}\.json$") || File.Exists(path)) return false;
        var directory = new DirectoryInfo(Path.GetDirectoryName(path));
        try {
            // Refuse a Windows junction/symlink that could redirect the receipt write.
            while (directory != null) {
                if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0) return false;
                if (String.Equals(directory.FullName, baseDirectory, StringComparison.OrdinalIgnoreCase)) return true;
                directory = directory.Parent;
            }
        } catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return false;
    }

    public void Complete(string state, string code)
    {
        if (Receipt == null) return;
        string temp = Path.Combine(Path.GetDirectoryName(Receipt), Guid.NewGuid().ToString("N") + ".tmp");
        try {
            if (!IsReceiptPath(Receipt)) return;
            string json = new JavaScriptSerializer().Serialize(new { version = 1, state = state, code = code });
            using (var output = new StreamWriter(new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None), new UTF8Encoding(false))) {
                output.Write(json);
            }
            File.Move(temp, Receipt);
        } catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        finally {
            try { if (File.Exists(temp)) File.Delete(temp); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    public static Mutex CreateRootLock(string directory)
    {
        string normalized = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant();
        using (var hash = SHA256.Create()) {
            string name = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(normalized))).Replace("-", "");
            // Port ownership and the PostgreSQL runtime fence cover other sessions and roots.
            return new Mutex(false, @"Local\StepMark-Services-" + name);
        }
    }

    [DllImport("iphlpapi.dll")]
    private static extern int GetExtendedTcpTable(IntPtr table, ref int size, [MarshalAs(UnmanagedType.Bool)] bool order,
        int addressFamily, int tableClass, uint reserved);

    public static bool OwnsLoopbackListener(int processId, int port)
    {
        if (processId < 1) return false;
        const int ipv4 = 2, listeners = 3, needMoreBuffer = 122, rowBytes = 24;
        int size = 0;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (size < 4) GetExtendedTcpTable(IntPtr.Zero, ref size, false, ipv4, listeners, 0);
            if (size < 4 || size > 16 * 1024 * 1024) return false;
            int allocated = size;
            IntPtr buffer = Marshal.AllocHGlobal(allocated);
            try {
                int status = GetExtendedTcpTable(buffer, ref size, false, ipv4, listeners, 0);
                if (status == needMoreBuffer) continue;
                if (status != 0) return false;
                int rows = Marshal.ReadInt32(buffer);
                if (rows < 0 || rows > (allocated - 4) / rowBytes) return false;
                for (int index = 0; index < rows; index++) {
                    int offset = 4 + rowBytes * index;
                    int rawPort = Marshal.ReadInt32(buffer, offset + 8);
                    int localPort = ((rawPort & 255) << 8) | ((rawPort >> 8) & 255);
                    if (Marshal.ReadInt32(buffer, offset + 4) == 0x0100007F && localPort == port &&
                        Marshal.ReadInt32(buffer, offset + 20) == processId) return true;
                }
                return false;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        return false;
    }
}
