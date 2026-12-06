using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class PostgreSqlServiceIdentitySmoke
{
    internal static async Task RunAsync()
    {
        const string name = "postgresql-x64-17";
        const string controlPath = @"C:\Program Files\PostgreSQL\17\bin\pg_ctl.exe";
        const string dataDirectory = @"D:\数据库 测试\pg17";
        var arguments = $"runservice -N \"{name}\" -D \"{dataDirectory}\"";
        var standard = $"\"{controlPath}\" {arguments} -w";
        Require(Matches(standard), "The PostgreSQL 17 installer service command must match, including Unicode directories.");
        Require(Matches($"\"{controlPath}\" {arguments} -e \"PostgreSQL 17\" -w -t 90 -s"),
            "The documented pg_ctl administrative switches must work without changing instance identity.");
        Require(Matches($"\"{controlPath.ToLowerInvariant()}\" runservice -D \"{dataDirectory}\" -N {name.ToUpperInvariant()}"),
            "Windows path and service name comparisons should be case-insensitive.");

        Require(!Matches($"C:\\Windows\\System32\\svchost.exe {arguments}"), "A stale registry entry cannot authorize another executable.");
        Require(!Matches($"{controlPath} {arguments}"), "An unquoted executable path containing spaces must be rejected.");
        Require(!Matches($"\"{controlPath}\" {arguments.Replace(name, "other-service", StringComparison.Ordinal)}"), "The SCM service name must match.");
        Require(!Matches($"\"{controlPath}\" {arguments.Replace(dataDirectory, @"D:\Other\data", StringComparison.Ordinal)}"), "The configured PostgreSQL data directory must match.");
        Require(!Matches($"\"{controlPath}\" runservice -N {name} -D data"), "A relative directory does not identify the target cluster.");
        Require(!Matches($"\"{controlPath}\" runservice -N {name} -D \"\\\\server\\share\\pg17\""), "A network directory does not identify a local target cluster.");
        Require(!Matches($"\"{controlPath}\" runservice -N {name} -e \"-D {dataDirectory}\""), "A quoted label cannot masquerade as the data directory argument.");
        Require(!Matches($"\"{controlPath}\" start -N {name} -D \"{dataDirectory}\""), "The command must run as a registered PostgreSQL service.");
        Require(!Matches(standard + $" -D \"{dataDirectory}\""), "Repeated options make the effective PostgreSQL invocation ambiguous.");
        Require(!Matches(standard + " -o \"-D D:\\Other\\data\""), "Postgres options cannot redirect the agreed cluster.");
        Require(!Matches(standard + " -p C:\\other\\postgres.exe"), "An alternate postgres executable cannot be approved by pg_ctl's path.");

        var approved = new LocalPostgreSqlService(name, "17.11", "Stopped", null, dataDirectory, controlPath)
        {
            ConfigurationFingerprint = "fixture-command-digest"
        };
        Require(DatabaseEnvironment.SameIdentity(approved, approved with { Status = "Running", LivePort = 5432 }),
            "A concurrent valid service start should keep the approved identity.");
        Require(!DatabaseEnvironment.SameIdentity(approved, approved with { ConfigurationFingerprint = "different-command" }),
            "A changed SCM command must invalidate the previous consent.");
        Require(!DatabaseEnvironment.SameIdentity(approved, approved with { DataDirectory = @"D:\Other\data" }),
            "A changed registry data directory must invalidate consent.");
        Require(!DatabaseEnvironment.SameIdentity(approved, approved with { ControlPath = @"C:\Other\pg_ctl.exe" }),
            "A changed registry executable path must invalidate consent.");

        var unregistered = approved with { ServiceName = $"StepMark-fixture-{Guid.NewGuid():N}" };
        try
        {
            await DatabaseEnvironment.StartAsync(unregistered, CancellationToken.None);
            throw new InvalidOperationException("An unregistered service must fail before elevation.");
        }
        catch (DatabaseSetupException error) when (error.Code == "DB_SERVICE_IDENTITY") { }
        Console.WriteLine("PASS PostgreSQL Windows service identity and approval guard.");

        bool Matches(string line) => DatabaseEnvironment.ServiceCommandMatches(line, name, controlPath, dataDirectory);
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
