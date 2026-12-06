using System.Collections;
using System.Globalization;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace StepMark.Setup.Infrastructure;

public sealed record DatabaseBackupSpace(long AvailableBytes, long RequiredBytes)
{
    public bool IsEnough => AvailableBytes >= RequiredBytes;
}

public static partial class DatabaseSetup
{
    private static string SeedJournal(string root, Observed observed) => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StepMark", "Setup", "database",
        Digest(root.ToUpperInvariant() + "\n" + observed.Identity) + ".initial-catalog");

    private static bool HasSeedJournal(string root, Observed observed) => File.Exists(SeedJournal(root, observed));

    private static void SetSeedJournal(string root, Observed observed)
    {
        var path = SeedJournal(root, observed);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (File.Exists(path)) return;
        using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
        file.WriteByte(1);
        file.Flush(flushToDisk: true);
    }

    private static async Task<ProcessResult> RunNodeAsync(string root, string node, DatabaseTarget target,
        IReadOnlyList<string> args, CancellationToken ct, string? input = null, TimeSpan? timeout = null)
    {
        var state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StepMark", "Setup", "database");
        Directory.CreateDirectory(state);
        var privatePath = PrivateChildDirectory(state, ".runtime-");
        var envPath = Path.Combine(privatePath, "database.env");
        try
        {
            await File.WriteAllTextAsync(envPath, $"DATABASE_URL={CanonicalUrl(target.Runtime)}\nDIRECT_URL={CanonicalUrl(target.Migration)}\n",
                new UTF8Encoding(false), ct);
            var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
                if (entry.Key is string key && (key.StartsWith("PRISMA_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) || key.StartsWith("PG", StringComparison.OrdinalIgnoreCase)))
                    environment[key] = null;
            foreach (var key in new[] { "DATABASE_URL", "DIRECT_URL", "DEBUG", "STEPMARK_DIAGNOSTICS" })
                environment[key] = null;
            environment["CHECKPOINT_DISABLE"] = "1";
            environment["PRISMA_HIDE_UPDATE_MESSAGE"] = "1";
            // Prisma loads its TypeScript config through jiti. Keep compiled code out of the sealed installation.
            environment["JITI_FS_CACHE"] = "false";
            environment["NO_COLOR"] = "1";
            environment["CI"] = "1";
            return await ProcessRunner.RunAsync(node, [$"--env-file={envPath}", .. args],
                Path.Combine(root, "apps", "web"), ct, input, environment, timeout ?? TimeSpan.FromSeconds(45));
        }
        finally { File.Delete(envPath); Directory.Delete(privatePath); }
    }

    private static string CanonicalUrl(DatabaseTarget.Connection target)
    {
        var host = target.Host.Contains(':') ? $"[{target.Host}]" : target.Host;
        var credential = Uri.EscapeDataString(target.User);
        if (target.Password.Length > 0) credential += ":" + Uri.EscapeDataString(target.Password);
        return $"postgresql://{credential}@{host}:{target.Port.ToString(CultureInfo.InvariantCulture)}/{Uri.EscapeDataString(target.Name)}?sslmode={target.Ssl}";
    }

    private static async Task BackupAsync(DatabaseTarget target, string directory, int version, long needed,
        CancellationToken ct)
    {
        var tools = await FindBackupToolsAsync(version, ct);
        string? destination = null;
        string? passwordPath = null;
        try
        {
            if (!MeasureBackupSpace(directory, needed).IsEnough)
                throw Fail("DB_BACKUP_SPACE", "备份需要的空间大于当前可用空间，请重新选择备份目录。");
            directory = Path.GetFullPath(directory);
            destination = PrivateChildDirectory(directory, $"StepMark-backup-{DateTime.Now:yyyyMMdd-HHmmss}-");
            passwordPath = Path.Combine(destination, "pgpass.private");
            var backup = Path.Combine(destination, "database.dump");
            var role = target.Migration;
            static string Escape(string value) => value.Replace("\\", "\\\\", StringComparison.Ordinal).Replace(":", "\\:", StringComparison.Ordinal);
            var password = string.Join(':', new[] { role.Host, role.Port.ToString(CultureInfo.InvariantCulture), role.Name, role.User, role.Password }
                .Select(Escape));
            await File.WriteAllTextAsync(passwordPath, password + "\n", new UTF8Encoding(false), ct);
            var pgEnvironment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
                if (entry.Key is string key && key.StartsWith("PG", StringComparison.OrdinalIgnoreCase))
                    pgEnvironment[key] = null;
            pgEnvironment["PGPASSFILE"] = passwordPath;
            pgEnvironment["PGSSLMODE"] = role.Ssl;
            pgEnvironment["PGCONNECT_TIMEOUT"] = "5";
            pgEnvironment["PGAPPNAME"] = AppName;
            var dumped = await ProcessRunner.RunAsync(tools.Dump, [
                "--dbname", CanonicalUrl(role with { Password = "" }),
                "--no-password", "--format=custom", "--file", backup
            ], destination, ct, environment: pgEnvironment, timeout: TimeSpan.FromMinutes(25));
            if (dumped.ExitCode != 0 || !File.Exists(backup) || new FileInfo(backup).Length < 16)
                throw Fail("DB_BACKUP_FAILED", "数据库备份失败，未执行迁移。请核对磁盘权限与备份角色。");
            var verified = await ProcessRunner.RunAsync(tools.Restore, ["--list", backup], destination, ct,
                timeout: TimeSpan.FromMinutes(2));
            if (verified.ExitCode != 0 || !verified.Stdout.Contains("TABLE", StringComparison.Ordinal))
                throw Fail("DB_BACKUP_UNREADABLE", "无法读取备份目录清单，未执行迁移。");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or TimeoutException)
        {
            throw Fail("DB_BACKUP_FAILED", "数据库备份失败，未执行迁移。请核对磁盘权限、空间及备份工具。");
        }
        finally
        {
            if (passwordPath is not null) File.Delete(passwordPath);
            if (destination is not null && !Directory.EnumerateFileSystemEntries(destination).Any())
                Directory.Delete(destination);
        }
    }

    public static DatabaseBackupSpace MeasureBackupSpace(string directory, long databaseBytes)
    {
        const long reserve = 16L * 1024 * 1024;
        try
        {
            if (!Path.IsPathFullyQualified(directory) || Path.GetPathRoot(directory) is not { Length: 3 } root || root[1] != ':' || !Directory.Exists(directory))
                throw Fail("DB_BACKUP_PATH", "请选择已存在的本机备份文件夹。");
            for (DirectoryInfo? item = new(directory); item is not null; item = item.Parent)
                if (item.Attributes.HasFlag(FileAttributes.ReparsePoint))
                    throw Fail("DB_BACKUP_PATH", "备份目录包含重解析路径，请选择磁盘上的实际文件夹。");
            var drive = new DriveInfo(root);
            if (drive.DriveType is not (DriveType.Fixed or DriveType.Removable) || drive.DriveFormat is not ("NTFS" or "ReFS"))
                throw Fail("DB_BACKUP_PATH", "请选择支持 Windows 访问控制的本机 NTFS 或 ReFS 磁盘。");
            return new(drive.AvailableFreeSpace, checked(databaseBytes + reserve));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or OverflowException)
        {
            throw Fail("DB_BACKUP_PATH", "无法读取备份目录或磁盘可用空间，请检查路径与权限。");
        }
    }

    private static async Task<(string Dump, string Restore)> FindBackupToolsAsync(int version, CancellationToken ct)
    {
        if (!OperatingSystem.IsWindows()) throw Fail("DB_BACKUP_TOOLS", "此向导需要 Windows PostgreSQL 备份工具。");
        var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var postgresql = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\PostgreSQL\Installations");
        if (postgresql is not null)
        {
            foreach (var id in postgresql.GetSubKeyNames())
            {
                using var instance = postgresql.OpenSubKey(id);
                if (instance?.GetValue("Base Directory") is string path && Path.IsPathFullyQualified(path))
                    directories.Add(Path.Combine(path, "bin"));
            }
        }
        var programFiles = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "PostgreSQL");
        if (Directory.Exists(programFiles))
            foreach (var path in Directory.EnumerateDirectories(programFiles))
                directories.Add(Path.Combine(path, "bin"));
        foreach (var directory in directories.OrderDescending(StringComparer.OrdinalIgnoreCase))
        {
            var dump = Path.Combine(directory, "pg_dump.exe");
            var restore = Path.Combine(directory, "pg_restore.exe");
            if (!File.Exists(dump) || !File.Exists(restore)) continue;
            var result = await ProcessRunner.RunAsync(dump, ["--version"], directory, ct, timeout: TimeSpan.FromSeconds(10));
            var match = Regex.Match(result.Stdout, @"^pg_dump \(PostgreSQL\) (\d+)\.", RegexOptions.CultureInvariant);
            if (result.ExitCode == 0 && match.Success && int.TryParse(match.Groups[1].Value, out var major) && major >= version / 10000)
                return (dump, restore);
        }
        throw Fail("DB_BACKUP_TOOLS", "未安装与目标 PostgreSQL 主版本相同或更新的 pg_dump 和 pg_restore。");
    }

    private static string PrivateChildDirectory(string parent, string prefix)
    {
        if (!OperatingSystem.IsWindows()) throw Fail("DB_ACL", "需要 Windows ACL 才能保存数据库凭据或备份。");
        var path = Path.Combine(parent, prefix + Guid.NewGuid().ToString("N"));
        var drive = new DriveInfo(Path.GetPathRoot(path)!);
        if (drive.DriveFormat is not ("NTFS" or "ReFS"))
            throw Fail("DB_ACL", "数据库凭据和备份只能存放在支持 Windows ACL 的 NTFS 或 ReFS 磁盘。");
        using var user = WindowsIdentity.GetCurrent();
        var sid = user.User ?? throw Fail("DB_ACL", "无法确定当前 Windows 用户，未写入数据库凭据。");
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        acl.SetOwner(sid);
        acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        new DirectoryInfo(path).Create(acl);
        return path;
    }
}
