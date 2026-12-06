using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using StepMark.Setup.Core;

namespace StepMark.Setup.Infrastructure;

public static class PostgreSqlInstaller
{
    public const string Version = "17.12-1";
    public const string Publisher = "EnterpriseDB Corporation";
    public const string FileName = "postgresql-" + Version + "-windows-x64.exe";
    public const string Download = "https://get.enterprisedb.com/postgresql/" + FileName;
    private const long Size = 416_659_176;
    private const string Sha256 = "23bc416a9fee380f0d9ba1969647e374b43c4f37ce8ae5762f2ea59350f49fbc";

    public static async Task VerifyAsync(string file, CancellationToken ct)
    {
        if (!Installation.NormalFile(file)) throw new SetupFailure("PG_INSTALLER_FILE", "请选用保存在本机的 EDB 安装包。");
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, useAsync: true);
        if (stream.Length != Size || Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct)) != Sha256)
            throw new SetupFailure("PG_INSTALLER_HASH", $"文件大小或 SHA-256 不匹配。请重新下载 PostgreSQL {Version} Windows x64 安装包。");
        ct.ThrowIfCancellationRequested();
        if (!HasWindowsTrust(file) || !HasExpectedPublisher(file))
            throw new SetupFailure("PG_INSTALLER_SIGNATURE", $"Windows 未能验证 {Publisher} 的签名。请通过官方安装步骤重新获取文件并检查数字签名详情。");
    }

    private static bool HasExpectedPublisher(string file)
    {
        try
        {
            // The loader parses raw certificates. Windows extracts the signer from the verified PE file.
#pragma warning disable SYSLIB0057
            using var embedded = X509Certificate.CreateFromSignedFile(file);
#pragma warning restore SYSLIB0057
            using var signer = X509CertificateLoader.LoadCertificate(embedded.GetRawCertData());
            return signer.GetNameInfo(X509NameType.SimpleName, forIssuer: false) == Publisher;
        }
        catch (CryptographicException) { return false; }
    }

    private static bool HasWindowsTrust(string file)
    {
        var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        var filePointer = Marshal.AllocHGlobal(Marshal.SizeOf<TrustFile>());
        var path = IntPtr.Zero;
        try
        {
            path = Marshal.StringToCoTaskMemUni(file);
            Marshal.StructureToPtr(new TrustFile { Size = (uint)Marshal.SizeOf<TrustFile>(), Path = path }, filePointer, false);
            var policy = new TrustData
            {
                Size = (uint)Marshal.SizeOf<TrustData>(), Ui = 2, Choice = 1, File = filePointer,
                ProviderFlags = 0x1000 | 0x10 // Use cached Windows trust information, with no network retrieval.
            };
            return WinVerifyTrust(new IntPtr(-1), ref action, ref policy) == 0;
        }
        finally
        {
            Marshal.FreeHGlobal(filePointer);
            Marshal.FreeCoTaskMem(path);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustFile
    {
        public uint Size;
        public IntPtr Path, Handle, Subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        public uint Size;
        public IntPtr PolicyCallbackData, SipClientData;
        public uint Ui, RevocationChecks, Choice;
        public IntPtr File;
        public uint StateAction;
        public IntPtr StateData, UrlReference;
        public uint ProviderFlags, UiContext;
        public IntPtr SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);
}
