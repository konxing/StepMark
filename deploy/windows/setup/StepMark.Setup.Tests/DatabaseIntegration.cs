using System.Globalization;
using Npgsql;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

public static class DatabaseIntegration
{
    private const string WizardDatabaseName = "setup_wizard_upgrade";
    private const string WizardAppRole = "setup_wizard_app";
    private const string WizardMigrationRole = "setup_wizard_migrator";
    private const string WizardEmail = "fixture-wizard-upgrade@example.test";
    private static readonly DateTime WizardHistoricalTimestamp = new(2025, 2, 3, 4, 5, 6);

    public static async Task RunAsync()
    {
        var ct = CancellationToken.None;
        var isolated = await GetIsolatedDatabaseAsync(ct);
        var scratch = isolated.Scratch;
        var root = Path.GetFullPath(Path.Combine(Environment.CurrentDirectory, "..", ".."));
        var node = Environment.GetEnvironmentVariable("STEPMARK_TEST_NODE") ?? throw new InvalidOperationException("Missing test node path.");
        var runtimePassword = "Setup-test:@/%$;?=+\\" + Guid.NewGuid().ToString("N");
        var migratePassword = "Migration-test:#&@_" + Guid.NewGuid().ToString("N");
        var first = DatabaseTarget.Local("127.0.0.1", isolated.Port, "setup_first", "setup_app", runtimePassword,
            "setup_migrator", migratePassword);
        var historical = DatabaseTarget.Local("127.0.0.1", isolated.Port, "setup_past", "setup_past_app", runtimePassword,
            "setup_past_migrator", migratePassword);
        Require((await DatabaseSetup.ProbeCreationAsync(first, isolated.AdminUser, isolated.AdminPassword, ct)).Code == "DB_NEW_AVAILABLE",
            "Read-only first plan did not detect available database/roles.");
        await DatabaseSetup.CreateAsync(first, isolated.AdminUser, isolated.AdminPassword, ct);
        await ExpectCode(() => DatabaseSetup.CreateAsync(first, isolated.AdminUser, isolated.AdminPassword, ct), "DB_NAME_EXISTS");
        var wrong = DatabaseTarget.Local("127.0.0.1", isolated.Port, first.Name, first.User, "wrong-password",
            "setup_migrator", migratePassword);
        Require((await DatabaseSetup.ProbeAsync(root, wrong, ct)).Code == "DB_AUTH", "Wrong password was not classified.");
        var initial = await DatabaseSetup.ProbeAsync(root, first, ct);
        Require(initial.Code == "DB_EMPTY" && initial.Pending > 0, $"Unexpected fresh database state: {initial.Code}");
        await DatabaseSetup.ApplyAsync(root, node, first, null, false, ct);
        var ready = await DatabaseSetup.ProbeAsync(root, first, ct);
        Require(ready.Ready && !ready.HasAccount && ready.Pending == 0, $"First install did not verify: {ready.Code}");
        const string email = "fixture-setup@example.test";
        await DatabaseSetup.AccountAsync(root, node, first, email, "synthetic-local-credential-1", ct);
        await DatabaseSetup.AccountAsync(root, node, first, email, "must-not-replace-original-1", ct);
        await ExpectCode(() => DatabaseSetup.AccountAsync(root, node, first, "second-setup@example.test",
            "synthetic-second-credential-1", ct), "DB_ACCOUNT_BOOTSTRAP_COMPLETE");
        Require((await DatabaseSetup.ProbeAsync(root, first, ct)).HasAccount, "Usable account was not confirmed.");
        await DatabaseSetup.ApplyAsync(root, node, first, null, false, ct);
        await using (var writer = Connection(isolated.Port, first.Name, "setup_migrator", migratePassword))
        {
            await writer.OpenAsync(ct);
            await ExecuteAsync(writer, "CREATE TABLE public.setup_unexpected (id integer)", ct);
            Require((await DatabaseSetup.ProbeAsync(root, first, ct)).Code == "DB_SCHEMA_DRIFT", "Unexpected object was not blocked.");
        }
        Console.WriteLine("PASS first install, second run, credential encoding, account existence, schema drift");

        await DatabaseSetup.CreateAsync(historical, isolated.AdminUser, isolated.AdminPassword, ct);
        await DeployHistoricalAsync(root, node, scratch, historical, ct);
        var pending = await DatabaseSetup.ProbeAsync(root, historical, ct);
        Require(pending.Code == "DB_UPGRADE" && pending.Pending == 1 && pending.Existing, $"Unexpected historical plan: {pending.Code}");
        var backup = Path.Combine(scratch, "backup");
        Directory.CreateDirectory(backup);
        var space = DatabaseSetup.MeasureBackupSpace(backup, 1);
        Require(space.IsEnough && space.RequiredBytes == 16L * 1024 * 1024 + 1, "Backup space preview did not include the verified safety margin.");
        Require(!DatabaseSetup.MeasureBackupSpace(backup, space.AvailableBytes + 1).IsEnough, "Insufficient backup space must be reported before a write.");
        var id = Guid.NewGuid();
        var updatedAt = new DateTime(2025, 1, 2, 3, 4, 5);
        await using (var writer = Connection(isolated.Port, historical.Name, historical.User, runtimePassword))
        {
            await writer.OpenAsync(ct);
            await using var insert = new NpgsqlCommand("""INSERT INTO public."User" (id,"updatedAt") VALUES (@id,@updatedAt)""", writer);
            insert.Parameters.AddWithValue("id", id);
            insert.Parameters.AddWithValue("updatedAt", updatedAt);
            await insert.ExecuteNonQueryAsync(ct);
            await ExecuteAsync(writer, "SELECT pg_advisory_lock_shared(1398033744,1397052501)", ct);
            await ExpectCode(() => DatabaseSetup.ApplyAsync(root, node, historical, backup, true, ct), "DB_BUSY");
            await ExecuteAsync(writer, "SELECT pg_advisory_unlock_shared(1398033744,1397052501)", ct);
            await ExpectCode(() => DatabaseSetup.ApplyAsync(root, node, historical, backup, true, ct), "DB_WRITERS_PRESENT");
        }
        await ExpectCode(() => DatabaseSetup.ApplyAsync(root, node, historical, null, false, ct), "DB_BACKUP_CONFIRM");
        await ExpectCode(() => DatabaseSetup.ApplyAsync(root, node, historical, Path.Combine(backup, "missing"), true, ct), "DB_BACKUP_PATH");
        Require((await DatabaseSetup.ProbeAsync(root, historical, ct)).Pending == 1, "Backup failure changed migration state.");
        var deliberateFailure = Path.Combine(Environment.SystemDirectory, "whoami.exe");
        await ExpectCode(() => DatabaseSetup.ApplyAsync(root, deliberateFailure, historical, backup, true, ct), "DB_MIGRATE_FAILED");
        var retained = Directory.GetFiles(backup, "database.dump", SearchOption.AllDirectories);
        Require(retained.Length == 1, "Failed migration did not retain its verified backup.");
        Require((await DatabaseSetup.ProbeAsync(root, historical, ct)).Pending == 1, "Failed process changed pending migrations.");
        await DatabaseSetup.ApplyAsync(root, node, historical, backup, true, ct);
        Require(Directory.GetFiles(backup, "database.dump", SearchOption.AllDirectories).Length == 2, "Retry must retain both operation backups.");
        Require(Directory.GetFiles(backup, "pgpass.private", SearchOption.AllDirectories).Length == 0, "Backup credentials were retained.");
        await DatabaseSetup.ApplyAsync(root, node, historical, backup, true, ct);
        Require(Directory.GetFiles(backup, "database.dump", SearchOption.AllDirectories).Length == 2, "Ready rerun made an additional backup.");
        Require((await DatabaseSetup.ProbeAsync(root, historical, ct)).Ready, "Upgraded DB did not verify.");
        await RequireHistoricalRowAsync(historical, runtimePassword, id, updatedAt, ct);
        var restored = DatabaseTarget.Local("127.0.0.1", isolated.Port, "setup_restore_drill", historical.User, runtimePassword,
            "setup_past_migrator", migratePassword);
        await RestoreHistoricalAsync(root, retained[0], historical, restored, isolated.AdminUser, isolated.AdminPassword, pending, ct);
        await RequireHistoricalRowAsync(restored, runtimePassword, id, updatedAt, ct);
        Require((await DatabaseSetup.ProbeAsync(root, historical, ct)).Ready, "Restore drill changed the upgraded source database.");
        Console.WriteLine($"PASS retained backup restored into separate scratch database, historical ID and value preserved, pre-upgrade schema {pending.CurrentMigration} verified");
        await using (var database = Connection(isolated.Port, historical.Name, "setup_past_migrator", migratePassword))
        {
            await database.OpenAsync(ct);
            await ExecuteAsync(database, """
                INSERT INTO public._prisma_migrations (id, checksum, migration_name)
                VALUES ('fixture-interrupted', 'fixture', 'fixture_interrupted')
                """, ct);
        }
        Require((await DatabaseSetup.ProbeAsync(root, historical, ct)).Code == "DB_HISTORY_FAILED",
            "An interrupted migration was not blocked on recheck.");
        await ExpectCode(() => DatabaseSetup.ApplyAsync(root, node, historical, backup, true, ct), "DB_HISTORY_FAILED");
        Console.WriteLine("PASS service lock, unmanaged writer detection, backup failure, migration failure and retained backup, upgrade and preserved historical ID, interrupted history");
    }

    public static async Task PrepareWizardUpgradeAsync(string releaseRoot)
    {
        var ct = CancellationToken.None;
        var isolated = await GetIsolatedDatabaseAsync(ct);
        var release = GetWizardUpgradeRelease(releaseRoot, isolated.Scratch);
        var config = release.Config;
        Require(!File.Exists(config.FilePath), "Wizard upgrade fixture requires a fresh release copy without configuration.");
        var source = Path.GetFullPath(Path.Combine(Environment.CurrentDirectory, "..", ".."));
        var node = Environment.GetEnvironmentVariable("STEPMARK_TEST_NODE") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        var appPassword = Configuration.NewSecret();
        var target = DatabaseTarget.Local("127.0.0.1", isolated.Port, WizardDatabaseName, WizardAppRole, appPassword,
            WizardMigrationRole, Configuration.NewSecret());
        await DatabaseSetup.CreateAsync(target, isolated.AdminUser, isolated.AdminPassword, ct);
        await DeployHistoricalAsync(source, node, isolated.Scratch, target, ct);
        await DatabaseSetup.AccountAsync(source, node, target, WizardEmail, "synthetic-wizard-upgrade-account-1", ct);

        Guid id;
        await using (var application = Connection(isolated.Port, target.Name, target.User, appPassword))
        {
            await application.OpenAsync(ct);
            await using var command = new NpgsqlCommand("""
                UPDATE public."User" u SET "updatedAt" = @updated
                FROM public."Credential" c WHERE c."userId" = u.id AND c.email = @email AND c."verifiedAt" IS NOT NULL
                RETURNING u.id
                """, application);
            command.Parameters.AddWithValue("updated", WizardHistoricalTimestamp);
            command.Parameters.AddWithValue("email", WizardEmail);
            id = await command.ExecuteScalarAsync(ct) is Guid accountId ? accountId
                : throw new InvalidOperationException("Wizard upgrade fixture did not create a usable synthetic account.");
        }

        var pending = await DatabaseSetup.ProbeAsync(source, target, ct);
        Require(pending.Code == "DB_UPGRADE" && pending.Pending == 1 && pending.Existing && pending.HasAccount,
            $"Unexpected wizard upgrade fixture plan: {pending.Code}.");
        var changes = new Dictionary<string, string?>
        {
            ["DATABASE_URL"] = target.DatabaseUrl, ["DIRECT_URL"] = target.DirectUrl,
            ["RATE_LIMIT_SECRET"] = Configuration.NewSecret(), ["AI_ASSISTANT_DIGEST_SECRET"] = Configuration.NewSecret(),
            ["APP_ORIGIN"] = "http://127.0.0.1:8080", ["AI_ASSISTANT_PROVIDER"] = "disabled", ["AI_HABIT_PROVIDER"] = "disabled"
        };
        // The isolated harness injects its own database before starting this test process.
        var inherited = changes.Keys.ToDictionary(key => key, Environment.GetEnvironmentVariable);
        try
        {
            foreach (var key in inherited.Keys) Environment.SetEnvironmentVariable(key, null);
            await config.SaveAsync(changes, ct);
        }
        finally
        {
            foreach (var (key, value) in inherited) Environment.SetEnvironmentVariable(key, value);
        }
        await File.WriteAllTextAsync(Path.Combine(isolated.Scratch, "wizard-upgrade-account-id"), id.ToString("D"), ct);
        Console.WriteLine($"PASS prepared isolated wizard upgrade from {pending.CurrentMigration} to {pending.TargetMigration}, pending={pending.Pending}");
    }

    public static async Task VerifyWizardUpgradeAsync(string releaseRoot)
    {
        var ct = CancellationToken.None;
        var isolated = await GetIsolatedDatabaseAsync(ct);
        var config = GetWizardUpgradeRelease(releaseRoot, isolated.Scratch).Config;
        var target = DatabaseTarget.Parse(config.Get("DATABASE_URL"), config.Get("DIRECT_URL"));
        Require(target.Host == "127.0.0.1" && target.Port == isolated.Port && target.Name == WizardDatabaseName &&
            target.User == WizardAppRole && target.DirectUrl is not null && Credentials(target.DirectUrl).User == WizardMigrationRole,
            "Wizard upgrade fixture connection no longer points to the isolated database and synthetic roles.");

        var source = Path.GetFullPath(Path.Combine(Environment.CurrentDirectory, "..", ".."));
        var complete = await DatabaseSetup.ProbeAsync(source, target, ct);
        Require(complete.Ready && complete.Pending == 0 && complete.Existing && complete.HasAccount &&
            complete.CurrentMigration == complete.TargetMigration, $"Wizard upgrade did not verify: {complete.Code}.");
        var expected = Guid.Parse(await File.ReadAllTextAsync(Path.Combine(isolated.Scratch, "wizard-upgrade-account-id"), ct));
        await using var application = Connection(isolated.Port, target.Name, target.User, Credentials(target.DatabaseUrl).Password);
        await application.OpenAsync(ct);
        await using var row = new NpgsqlCommand("""
            SELECT u.id FROM public."User" u JOIN public."Credential" c ON c."userId" = u.id
            WHERE u."updatedAt" = @updated AND c.email = @email AND c."verifiedAt" IS NOT NULL
            """, application);
        row.Parameters.AddWithValue("updated", WizardHistoricalTimestamp);
        row.Parameters.AddWithValue("email", WizardEmail);
        Require(await row.ExecuteScalarAsync(ct) is Guid id && id == expected,
            "Wizard upgrade changed the synthetic account's identity, verification or historical timestamp.");
        Console.WriteLine($"PASS isolated wizard upgrade verified at {complete.CurrentMigration}, historical account ID and timestamp preserved");
    }

    private static Installation GetWizardUpgradeRelease(string releaseRoot, string scratch)
    {
        var expected = Path.Combine(scratch, "wizard-upgrade-release");
        Require(string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(releaseRoot)), expected, StringComparison.OrdinalIgnoreCase),
            "Wizard upgrade fixture must be the designated disposable release directory under the isolated cluster root.");
        var release = Installation.Open(expected, "3.7.2");
        Require(release.IsRelease && release.NoLinks("config/.env") && Installation.NormalFile(release.At("stepmark-setup.json")) &&
            Installation.NormalFile(release.At("StepMark-Setup.exe")), "Wizard upgrade fixture requires an intact release and an ordinary config directory.");
        return release;
    }

    private static async Task<(int Port, string AdminUser, string AdminPassword, string Scratch)> GetIsolatedDatabaseAsync(CancellationToken ct)
    {
        var url = Environment.GetEnvironmentVariable("DATABASE_URL");
        var scratch = Environment.GetEnvironmentVariable("STEPMARK_ISOLATED_SCRATCH_ROOT");
        if (url is null || url != Environment.GetEnvironmentVariable("DIRECT_URL") || string.IsNullOrEmpty(scratch) ||
            !Uri.TryCreate(url, UriKind.Absolute, out var isolated) || isolated.Host != "127.0.0.1" ||
            isolated.Port is < 1024 or 5432 || isolated.AbsolutePath != "/postgres")
            throw new InvalidOperationException("Run only through the isolated PostgreSQL harness.");
        scratch = Path.TrimEndingDirectorySeparator(Path.GetFullPath(scratch));
        var (user, password) = Credentials(url);
        await using var admin = Connection(isolated.Port, "postgres", user, password);
        await admin.OpenAsync(ct);
        await using var check = new NpgsqlCommand("""
            SELECT current_database(), host(inet_server_addr()), inet_server_port(), current_setting('data_directory')
            """, admin);
        await using var row = await check.ExecuteReaderAsync(ct);
        Require(await row.ReadAsync(ct) && row.GetString(0) == "postgres" && row.GetString(1) == "127.0.0.1" &&
            row.GetInt32(2) == isolated.Port &&
            string.Equals(Path.GetFullPath(row.GetString(3)), Path.Combine(scratch, "data"), StringComparison.OrdinalIgnoreCase),
            "Isolated data directory identity mismatch.");
        return (isolated.Port, user, password, scratch);
    }

    private static (string User, string Password) Credentials(string url)
    {
        var fields = new Uri(url).UserInfo.Split(':', 2);
        Require(fields.Length == 2, "The isolated fixture connection is missing credentials.");
        return (Uri.UnescapeDataString(fields[0]), Uri.UnescapeDataString(fields[1]));
    }

    private static NpgsqlConnection Connection(int port, string database, string role, string key) =>
        new(new NpgsqlConnectionStringBuilder
        {
            Host = "127.0.0.1", Port = port, Database = database, Username = role, Password = key,
            Pooling = false, SslMode = SslMode.Disable, Timeout = 5, IncludeErrorDetail = false
        }.ConnectionString);

    private static async Task ExecuteAsync(NpgsqlConnection connection, string sql, CancellationToken ct)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(ct);
    }

    private static async Task RequireHistoricalRowAsync(DatabaseTarget target, string password, Guid id, DateTime updatedAt,
        CancellationToken ct)
    {
        await using var database = Connection(target.Port, target.Name, target.User, password);
        await database.OpenAsync(ct);
        await using var row = new NpgsqlCommand("""SELECT "updatedAt" FROM public."User" WHERE id=@id""", database);
        row.Parameters.AddWithValue("id", id);
        Require(await row.ExecuteScalarAsync(ct) is DateTime found && found == updatedAt,
            "Synthetic historical ID or its stored value changed.");
    }

    private static async Task RestoreHistoricalAsync(string root, string archive, DatabaseTarget source, DatabaseTarget destination,
        string adminUser, string adminPassword, DatabaseProbe beforeUpgrade, CancellationToken ct)
    {
        Require(destination.IsLocal && destination.Port == source.Port && destination.Name == "setup_restore_drill" &&
            destination.Name != source.Name, "Refusing a restore outside the separate scratch database.");
        await using (var admin = Connection(destination.Port, "postgres", adminUser, adminPassword))
        {
            await admin.OpenAsync(ct);
            await ExecuteAsync(admin, "CREATE DATABASE setup_restore_drill OWNER setup_past_migrator TEMPLATE template0", ct);
        }

        var pgBin = Environment.GetEnvironmentVariable("PG_BIN") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "PostgreSQL", "17", "bin");
        var restore = Path.GetFullPath(Path.Combine(pgBin, "pg_restore.exe"));
        Require(File.Exists(restore), "Missing pg_restore from the isolated cluster's PostgreSQL tool directory.");
        var environment = Environment.GetEnvironmentVariables().Keys.OfType<string>()
            .Where(key => key.StartsWith("PG", StringComparison.OrdinalIgnoreCase))
            .ToDictionary(key => key, _ => (string?)null, StringComparer.OrdinalIgnoreCase);
        environment["PGPASSWORD"] = adminPassword;
        environment["PGSSLMODE"] = "disable";
        environment["PGCONNECT_TIMEOUT"] = "5";
        var result = await ProcessRunner.RunAsync(restore, [
            "--host", "127.0.0.1", "--port", destination.Port.ToString(CultureInfo.InvariantCulture),
            "--username", adminUser, "--dbname", destination.Name, "--no-password", "--single-transaction", "--exit-on-error", archive
        ], Path.GetDirectoryName(archive)!, ct, environment: environment, timeout: TimeSpan.FromMinutes(2));
        Require(result.ExitCode == 0, $"Isolated pg_restore exited {result.ExitCode.ToString(CultureInfo.InvariantCulture)}.");

        var restored = await DatabaseSetup.ProbeAsync(root, destination, ct);
        Require(restored.Code == "DB_UPGRADE" && restored.Existing && restored.Pending == beforeUpgrade.Pending &&
            restored.CurrentMigration == beforeUpgrade.CurrentMigration && restored.TargetMigration == beforeUpgrade.TargetMigration,
            $"Restored database does not match the pre-upgrade schema/migration plan: {restored.Code}.");
    }

    private static async Task DeployHistoricalAsync(string root, string node, string scratch, DatabaseTarget target, CancellationToken ct)
    {
        var web = Path.Combine(root, "apps", "web");
        var prisma = Path.Combine(web, "prisma");
        var stage = Path.Combine(scratch, "historical-" + target.Name);
        var stagedMigrations = Path.Combine(stage, "migrations");
        Directory.CreateDirectory(stagedMigrations);
        File.Copy(Path.Combine(prisma, "schema.prisma"), Path.Combine(stage, "schema.prisma"));
        File.Copy(Path.Combine(prisma, "migrations", "migration_lock.toml"), Path.Combine(stagedMigrations, "migration_lock.toml"));
        var migrations = Directory.GetDirectories(Path.Combine(prisma, "migrations")).Order(StringComparer.Ordinal).ToArray();
        foreach (var migration in migrations.SkipLast(1))
        {
            var copy = Path.Combine(stagedMigrations, Path.GetFileName(migration));
            Directory.CreateDirectory(copy);
            File.Copy(Path.Combine(migration, "migration.sql"), Path.Combine(copy, "migration.sql"));
        }
        var config = Path.Combine(stage, "prisma.config.ts");
        await File.WriteAllTextAsync(config, """
            export default {
              schema: "schema.prisma",
              migrations: { path: "migrations" },
              datasource: { url: process.env.DIRECT_URL! }
            };
            """, ct);
        var result = await ProcessRunner.RunAsync(node, [
            Path.Combine(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy", "--config", config
        ], web, ct, environment: new Dictionary<string, string?>
        {
            ["DATABASE_URL"] = target.DatabaseUrl, ["DIRECT_URL"] = target.DirectUrl,
            ["CHECKPOINT_DISABLE"] = "1", ["NODE_OPTIONS"] = null, ["JITI_FS_CACHE"] = "false"
        }, timeout: TimeSpan.FromMinutes(2));
        Require(result.ExitCode == 0, $"Historical fixture migrate exited {result.ExitCode.ToString(CultureInfo.InvariantCulture)}.");
    }

    private static async Task ExpectCode(Func<Task> action, string code)
    {
        try { await action(); }
        catch (DatabaseSetupException e) when (e.Code == code) { return; }
        throw new InvalidOperationException($"Expected {code}.");
    }

    private static void Require(bool passed, string reason)
    {
        if (!passed) throw new InvalidOperationException(reason);
    }
}
