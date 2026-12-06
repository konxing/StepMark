using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Npgsql;

namespace StepMark.Setup.Infrastructure;

public sealed record DatabaseProbe(string Code, string Message, int Pending = 0, bool Existing = false,
    bool Ready = false, bool HasAccount = false, int? ServerVersion = null, long? BackupBytes = null,
    string? CurrentMigration = null, string? TargetMigration = null);

public static partial class DatabaseSetup
{
    // This lock is database-scoped. The Windows launcher holds a shared lock for
    // its entire Web and Worker lifetime. Independent install roots still contend.
    private const string Lock = "1398033744, 1397052501";
    private const string AppName = "stepmark-setup";
    private sealed record Expected(string Name, string SqlSha256, string SchemaSha256, string RawSha256);
    private sealed record Baseline(string Query, string Empty, Expected[] Migrations);
    private sealed record Observed(int Version, long Size, string Identity, int Applied, int Pending, bool HasAccount,
        bool MayMigrate, bool EmptyCatalog, string? Current, string Target);

    public static async Task<DatabaseProbe> ProbeAsync(string root, DatabaseTarget target, CancellationToken ct)
    {
        try
        {
            var baseline = LoadBaseline(root);
            await using var connection = target.Migration.Open(AppName);
            await connection.OpenAsync(ct);
            var observed = await InspectAsync(connection, target, baseline, ct);
            if (observed.Pending > 0 && !observed.MayMigrate)
                return Describe("DB_MIGRATION_PERMISSION", "迁移角色需要拥有现有 StepMark 对象及 public schema 的创建权限。", observed);
            if (observed.Applied == 0)
                return Describe("DB_EMPTY", "这是空数据库，可初始化。", observed);
            if (observed.Pending > 0)
                return Describe("DB_UPGRADE", "已有 StepMark 数据库需要升级。请先停止写入并确认备份。", observed);
            if (HasSeedJournal(root, observed))
                return Describe("DB_SEED_PENDING", "迁移已完成，首次安装的公开题库初始化需要继续。", observed);
            return Describe("DB_READY", "连接、迁移历史、数据库结构和运行角色权限均已核验。", observed, ready: true);
        }
        catch (DatabaseSetupException e) { return new(e.Code, e.Message); }
        catch (NpgsqlException e) { var safe = ConnectionFailure(e); return new(safe.Code, safe.Message); }
        catch (TimeoutException) { return new("DB_TIMEOUT", "数据库连接或检查超时。"); }
        catch (IOException) { return new("DB_BASELINE", "无法读取同版本数据库迁移或结构校验文件。"); }
        catch (UnauthorizedAccessException) { return new("DB_BASELINE", "无法读取同版本数据库迁移或结构校验文件。"); }
    }

    private static DatabaseProbe Describe(string code, string message, Observed observed, bool ready = false) =>
        new(code, message, observed.Pending, observed.Applied > 0, ready, observed.HasAccount, observed.Version,
            observed.Size, observed.Current, observed.Target);

    public static async Task<DatabaseProbe> ProbeCreationAsync(DatabaseTarget target, string adminUser, string adminPassword,
        CancellationToken ct)
    {
        try
        {
            ValidateCreation(target, adminUser, adminPassword);
            await using var admin = target.Runtime.Open(AppName, "postgres", adminUser, adminPassword);
            await admin.OpenAsync(ct);
            var version = await RequireCreationAsync(admin, target, ct);
            return new("DB_NEW_AVAILABLE", "连接和管理员权限已验证。数据库及目标角色名称可用。", ServerVersion: version);
        }
        catch (DatabaseSetupException e) { return new(e.Code, e.Message); }
        catch (NpgsqlException e) { var safe = ConnectionFailure(e); return new(safe.Code, safe.Message); }
        catch (TimeoutException) { return new("DB_TIMEOUT", "数据库连接或检查超时。"); }
    }

    private static void ValidateCreation(DatabaseTarget target, string adminUser, string adminPassword)
    {
        if (!target.IsLocal) throw Fail("DB_CREATE_LOCAL_ONLY", "向导只在明确指定的本机 PostgreSQL 中创建新库。");
        if (!DatabaseTarget.Identity(adminUser) || string.IsNullOrWhiteSpace(adminPassword) ||
            adminUser == target.User || adminUser == target.Migration.User)
            throw Fail("DB_ADMIN_DISTINCT", "请填写与应用角色、迁移角色不同的 PostgreSQL 管理员凭据。");
        if (target.Name is "postgres" or "template0" or "template1" ||
            target.User.StartsWith("pg_", StringComparison.OrdinalIgnoreCase) ||
            target.Migration.User.StartsWith("pg_", StringComparison.OrdinalIgnoreCase))
            throw Fail("DB_NAME_RESERVED", "请为新数据库及其角色指定非系统名称。");
        if (!ScramCompatible(target.Runtime.Password) || !ScramCompatible(target.Migration.Password))
            throw Fail("DB_ROLE_PASSWORD", "新角色密码含有数据库驱动之间处理方式不同的空格或不可见字符。请使用生成的密码或更换密码。");
    }

    private static async Task<int> RequireCreationAsync(NpgsqlConnection admin, DatabaseTarget target, CancellationToken ct)
    {
        var version = (int)(await ScalarAsync(admin, "SELECT current_setting('server_version_num')::integer", ct))!;
        if (version < 150000) throw Fail("DB_VERSION", "请使用 PostgreSQL 15 或以上版本。");
        if (await ScalarAsync(admin, "SELECT rolsuper FROM pg_roles WHERE rolname=current_user", ct) is not true)
            throw Fail("DB_CREATE_PERMISSION", "自动创建需要本机 PostgreSQL 的管理员账号，应用与迁移仍使用独立角色。");
        if (await ScalarAsync(admin, "SELECT EXISTS (SELECT FROM pg_database WHERE datname=@name)", ct,
                ("name", target.Name)) is true)
            throw Fail("DB_NAME_EXISTS", "数据库已存在，请改名，或返回选择使用已有数据库。");
        foreach (var role in new[] { target.User, target.Migration.User }.Distinct(StringComparer.Ordinal))
        {
            if (await ScalarAsync(admin, "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname=@name)", ct, ("name", role)) is true)
                throw Fail("DB_ROLE_EXISTS", "目标角色已存在，请指定新角色，或返回使用已配置的数据库。");
        }
        return version;
    }

    public static async Task CreateAsync(DatabaseTarget target, string adminUser, string adminPassword, CancellationToken ct)
    {
        ValidateCreation(target, adminUser, adminPassword);
        try
        {
            await using var admin = target.Runtime.Open(AppName, "postgres", adminUser, adminPassword);
            await admin.OpenAsync(ct);
            const string createLock = "SELECT pg_try_advisory_lock(1398033744, hashtext(@name))";
            if (await ScalarAsync(admin, createLock, ct, ("name", target.Name)) is not true)
                throw Fail("DB_CREATE_BUSY", "已有向导正在处理同名数据库。");
            var roles = new[] { target.Runtime, target.Migration }.DistinctBy(item => item.User).ToArray();
            await RequireCreationAsync(admin, target, ct);
            await using (var transaction = await admin.BeginTransactionAsync(ct))
            {
                foreach (var role in roles)
                {
                    // PostgreSQL DDL cannot bind PASSWORD directly. Bind both values
                    // to format() and use a SCRAM verifier so plaintext never enters SQL.
                    var sql = (string)(await ScalarAsync(admin, """
                        SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
                          @role, @verifier)
                        """, ct, ("role", role.User), ("verifier", ScramVerifier(role.Password))))!;
                    await ExecuteAsync(admin, sql, ct);
                }
                await transaction.CommitAsync(ct);
            }
            var database = Identifier(target.Name);
            var owner = Identifier(target.Migration.User);
            var runtime = Identifier(target.User);
            await ExecuteAsync(admin, $"CREATE DATABASE {database} OWNER {owner} TEMPLATE template0 ENCODING 'UTF8'", ct);
            await ExecuteAsync(admin, $"REVOKE CONNECT, TEMPORARY ON DATABASE {database} FROM PUBLIC; GRANT CONNECT ON DATABASE {database} TO {runtime}", ct);
            await using var migration = target.Migration.Open(AppName);
            await migration.OpenAsync(ct);
            await ExecuteAsync(migration, "REVOKE CREATE ON SCHEMA public FROM PUBLIC", ct);
            if (target.Migration.User != target.User)
            {
                await ExecuteAsync(migration, $"""
                    GRANT USAGE ON SCHEMA public TO {runtime};
                    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {runtime};
                    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO {runtime}
                    """, ct);
            }
        }
        catch (PostgresException e) when (e.SqlState is "42P04" or "42710")
        {
            throw Fail("DB_CREATE_COLLISION", "创建时发现同名数据库或角色。请核对当前状态后使用已有库或改名。");
        }
        catch (NpgsqlException e) { throw ConnectionFailure(e); }
    }

    public static async Task ApplyAsync(string root, string nodePath, DatabaseTarget target, string? backupDirectory,
        bool approvedExistingMigration, CancellationToken ct)
    {
        try
        {
            var baseline = LoadBaseline(root);
            await using var connection = target.Migration.Open(AppName);
            await connection.OpenAsync(ct);
            var before = await InspectAsync(connection, target, baseline, ct);
            if (before.Pending == 0 && !HasSeedJournal(root, before)) return;
            if (await ScalarAsync(connection, $"SELECT pg_try_advisory_lock({Lock})", ct) is not true)
                throw Fail("DB_BUSY", "数据库由 StepMark 服务或其他向导占用。请先停止目标服务再重试。");
            // Re-read after taking the lock so the confirmed plan cannot race another setup.
            var current = await InspectAsync(connection, target, baseline, ct);
            if (current.Current != before.Current || current.Pending != before.Pending)
                throw Fail("DB_PLAN_CHANGED", "迁移状态已变化，请返回重新检查并确认。");
            if (current.Pending > 0 && !current.MayMigrate)
                throw Fail("DB_MIGRATION_PERMISSION", "迁移角色不具备目标 schema 或对象的所有权。");
            await RequireNoWritersAsync(connection, ct);
            if (current.Pending > 0 && current.Applied > 0)
            {
                if (!approvedExistingMigration || string.IsNullOrWhiteSpace(backupDirectory))
                    throw Fail("DB_BACKUP_CONFIRM", "已有数据库迁移前必须确认目标和备份目录。");
                await BackupAsync(target, backupDirectory, current.Version, current.Size, ct);
                await RequireNoWritersAsync(connection, ct);
            }
            if (current.Applied == 0) SetSeedJournal(root, current);
            if (current.Pending > 0)
            {
                ct.ThrowIfCancellationRequested();
                var result = await RunNodeAsync(root, nodePath, target, [
                    Path.Combine(root, "node_modules", "prisma", "build", "index.js"), "migrate", "deploy"
                ], CancellationToken.None, timeout: TimeSpan.FromMinutes(30));
                if (result.ExitCode != 0)
                    throw Fail("DB_MIGRATE_FAILED", "迁移未完成，数据库结构可能已变化。已保留备份。重新检查迁移状态后方可继续。");
            }
            var after = await InspectAsync(connection, target, baseline, CancellationToken.None);
            if (after.Pending != 0)
                throw Fail("DB_MIGRATE_UNVERIFIED", "未能验证所有迁移，请保留备份并核对迁移状态。");
            if (HasSeedJournal(root, after))
            {
                if (target.Migration.User != target.User)
                    await ExecuteAsync(connection,
                        $"REVOKE ALL ON public._prisma_migrations FROM {Identifier(target.User)}", CancellationToken.None);
                if (after.EmptyCatalog)
                {
                    var result = await RunNodeAsync(root, nodePath, target, ["--import", "tsx", "prisma/seed.ts"],
                        CancellationToken.None, timeout: TimeSpan.FromMinutes(2));
                    if (result.ExitCode != 0)
                        throw Fail("DB_SEED_FAILED", "公开内置题目初始化失败。请核对公开题库后重试。");
                    after = await InspectAsync(connection, target, baseline, CancellationToken.None);
                    if (after.EmptyCatalog) throw Fail("DB_SEED_UNVERIFIED", "未能验证公开内置题目。");
                }
                File.Delete(SeedJournal(root, after));
            }
        }
        catch (NpgsqlException e) { throw ConnectionFailure(e); }
        catch (TimeoutException) { throw Fail("DB_TIMEOUT", "数据库操作超时。请先重新检查实际迁移状态。"); }
    }

    public static async Task AccountAsync(string root, string nodePath, DatabaseTarget target, string? email,
        string? password, CancellationToken ct)
    {
        try
        {
            await using var connection = target.Runtime.Open(AppName);
            await connection.OpenAsync(ct);
            if (await ScalarAsync(connection, $"SELECT pg_try_advisory_lock_shared({Lock})", ct) is not true)
                throw Fail("DB_BUSY", "数据库正在维护。维护完成后可继续处理账号。");
            object? exists;
            if (string.IsNullOrWhiteSpace(email))
            {
                exists = await ScalarAsync(connection, HasAccountSql + ")", ct);
                if (exists is true) return;
                throw Fail("DB_ACCOUNT_REQUIRED", "数据库尚无可用本机邮箱账号。请建立一个账号，或配置正式登录方式。");
            }
            email = email.Trim().ToLowerInvariant();
            exists = await ScalarAsync(connection, HasAccountSql + """ AND c."email" = @email)""", ct, ("email", email));
            if (exists is true) return;
            if (!target.IsLocal)
                throw Fail("DB_ACCOUNT_LOCAL_ONLY", "本机建号仅支持本机 PostgreSQL。请联系远程站点的管理员。");
            if (string.IsNullOrEmpty(password) || password.Length is < 12 or > 128 || password.Any(char.IsControl))
                throw Fail("DB_ACCOUNT_PASSWORD", "请输入 12 到 128 字符的密码。");
            var result = await RunNodeAsync(root, nodePath, target,
                ["--import", "tsx", "scripts/create-local-account.ts", "--setup-stdin"], ct,
                JsonSerializer.Serialize(new { email, password }));
            if (result.ExitCode != 0)
            {
                if (result.Stderr.Trim() == "ACCOUNT_EXISTS")
                    throw Fail("DB_ACCOUNT_EXISTS", "该账号已存在，请使用原账号登录。");
                if (result.Stderr.Trim() == "BOOTSTRAP_ALREADY_COMPLETE")
                    throw Fail("DB_ACCOUNT_BOOTSTRAP_COMPLETE", "已有可用邮箱账号。请由管理员在网站「账户与设置」添加用户。");
                if (result.Stderr.Trim() is "INVALID_INPUT" or "INVALID_PASSWORD")
                    throw Fail("DB_ACCOUNT_INPUT", "请输入有效邮箱和符合要求的密码。");
                throw Fail("DB_ACCOUNT_FAILED", "账号创建失败。请核对数据库状态和账号配置。");
            }
            if (await ScalarAsync(connection, HasAccountSql + """ AND c."email" = @email)""", ct, ("email", email)) is not true)
                throw Fail("DB_ACCOUNT_UNVERIFIED", "未在目标数据库验证到可用账号。");
        }
        catch (NpgsqlException e) { throw ConnectionFailure(e); }
    }

    private const string HasAccountSql = """
        SELECT EXISTS (
          SELECT FROM public."Credential" c
          JOIN public."User" u ON u.id = c."userId"
          WHERE c."verifiedAt" IS NOT NULL AND u."deletedAt" IS NULL AND length(c."passwordHash") > 0
        """;

    private const string CanReadAccountSql = """
        SELECT NOT EXISTS (
          SELECT FROM (VALUES ('public."Credential"', 'userId'), ('public."Credential"', 'verifiedAt'),
            ('public."Credential"', 'passwordHash'), ('public."User"', 'id'), ('public."User"', 'deletedAt')) AS required(relation, column_name)
          WHERE NOT EXISTS (
            SELECT FROM pg_attribute a WHERE a.attrelid=to_regclass(required.relation) AND a.attname=required.column_name
              AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(a.attrelid, a.attnum, 'SELECT')
          )
        )
        """;

    private static async Task<Observed> InspectAsync(NpgsqlConnection migration, DatabaseTarget target, Baseline baseline,
        CancellationToken ct)
    {
        var (version, size, migrationIdentity) = await ReadIdentityAsync(migration, target, ct);
        await using var runtime = target.Runtime.Open(AppName);
        await runtime.OpenAsync(ct);
        var (_, _, runtimeIdentity) = await ReadIdentityAsync(runtime, target, ct);
        if (runtimeIdentity != migrationIdentity)
            throw Fail("DB_TARGET_MISMATCH", "运行和迁移连接指向不同的实际数据库。");
        await RequireSameInstanceAsync(migration, runtime, ct);
        if (await ScalarAsync(runtime, """
            WITH RECURSIVE memberships(role) AS (
              SELECT oid FROM pg_roles WHERE rolname=current_user
              UNION SELECT m.roleid FROM pg_auth_members m JOIN memberships x ON x.role=m.member
            )
            SELECT EXISTS (SELECT FROM pg_roles WHERE oid IN (SELECT role FROM memberships)
              AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
            """, ct) is true)
            throw Fail("DB_APP_ROLE_ADMIN", "应用运行账号拥有数据库管理员权限。请提供独立的低权限运行角色。");
        var expected = baseline.Migrations;
        var applied = 0;
        if (await ScalarAsync(migration, "SELECT to_regclass('public._prisma_migrations') IS NOT NULL", ct) is true)
        {
            await using var history = new NpgsqlCommand("""
                SELECT migration_name, checksum, finished_at IS NOT NULL
                FROM public._prisma_migrations WHERE rolled_back_at IS NULL ORDER BY started_at, id
                """, migration);
            await using var rows = await history.ExecuteReaderAsync(ct);
            while (await rows.ReadAsync(ct))
            {
                if (!rows.GetBoolean(2))
                    throw Fail("DB_HISTORY_FAILED", "存在失败或未完成的迁移记录。请先核对数据库和备份。");
                if (applied >= expected.Length || rows.GetString(0) != expected[applied].Name)
                    throw Fail("DB_HISTORY_MISMATCH", "数据库迁移历史不属于当前版本的连续前缀。请核对目标数据库和软件版本。");
                var checksum = rows.GetString(1);
                if (!checksum.Equals(expected[applied].SqlSha256, StringComparison.OrdinalIgnoreCase) &&
                    !checksum.Equals(expected[applied].RawSha256, StringComparison.OrdinalIgnoreCase))
                    throw Fail("DB_HISTORY_CHECKSUM", "已有迁移文件的校验值与数据库历史不一致。请核对发布来源。");
                applied++;
            }
        }
        var fingerprint = Digest((string)(await ScalarAsync(migration, baseline.Query, ct))!);
        if (fingerprint != (applied == 0 ? baseline.Empty : expected[applied - 1].SchemaSha256))
            throw Fail(applied == 0 ? "DB_NOT_STEPMARK" : "DB_SCHEMA_DRIFT",
                applied == 0 ? "目标库含有无法识别的对象，不能将其作为空 StepMark 库初始化。" : "数据库对象与已应用的迁移历史不一致。请先处理结构差异。");
        var pending = expected.Length - applied;
        var emptyCatalog = false;
        if (pending == 0)
        {
            await RequireRuntimePermissionsAsync(runtime, ct);
            emptyCatalog = await ScalarAsync(runtime,
                """SELECT NOT EXISTS (SELECT FROM public."Task" WHERE "constructCode"='reasoning.logic')""", ct) is true;
        }
        // A verified migration prefix can already contain compatible local accounts.
        // Check only the columns this Boolean query needs before reading a historical schema.
        var hasAccount = applied > 0 && (pending == 0 || await ScalarAsync(runtime, CanReadAccountSql, ct) is true)
            && await ScalarAsync(runtime, HasAccountSql + ")", ct) is true;
        var mayMigrate = pending == 0 || await ScalarAsync(migration, """
            SELECT has_schema_privilege('public', 'CREATE') AND NOT EXISTS (
              SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relkind IN ('r','p','S') AND NOT pg_has_role(c.relowner, 'USAGE')
            )
            """, ct) is true;
        return new(version, size, migrationIdentity, applied, pending, hasAccount, mayMigrate, emptyCatalog,
            applied == 0 ? null : expected[applied - 1].Name, expected[^1].Name);
    }

    private static async Task<(int Version, long Size, string Identity)> ReadIdentityAsync(NpgsqlConnection connection,
        DatabaseTarget target, CancellationToken ct)
    {
        await using var command = new NpgsqlCommand("""
            SELECT current_database(), current_setting('server_version_num')::integer,
              pg_database_size(current_database()), oid::text, host(inet_server_addr()), inet_server_port(),
              pg_is_in_recovery(), current_setting('transaction_read_only')
            FROM pg_database WHERE datname=current_database()
            """, connection);
        await using var row = await command.ExecuteReaderAsync(ct);
        if (!await row.ReadAsync(ct) || row.GetString(0) != target.Name)
            throw Fail("DB_TARGET_MISMATCH", "连接返回的数据库名与配置不一致。");
        var version = row.GetInt32(1);
        if (version < 150000) throw Fail("DB_VERSION", "请使用 PostgreSQL 15 或以上版本。");
        if (row.GetBoolean(6) || row.GetString(7) != "off")
            throw Fail("DB_READ_ONLY", "数据库连接落在只读实例。请提供可写的主实例地址。");
        return (version, row.GetInt64(2), $"{row.GetString(4)}:{row.GetInt32(5)}/{row.GetString(3)}");
    }

    private static async Task RequireRuntimePermissionsAsync(NpgsqlConnection connection, CancellationToken ct)
    {
        if (await ScalarAsync(connection, """
            SELECT has_schema_privilege('public', 'USAGE') AND NOT EXISTS (
              SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relname <> '_prisma_migrations'
                AND CASE WHEN c.relkind IN ('r','p') THEN
                  NOT has_table_privilege(c.oid,'SELECT') OR NOT has_table_privilege(c.oid,'INSERT')
                  OR NOT has_table_privilege(c.oid,'UPDATE') OR NOT has_table_privilege(c.oid,'DELETE')
                ELSE false END
            ) AND NOT EXISTS (
              SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public'
                AND CASE WHEN c.relkind='S' THEN NOT has_sequence_privilege(c.oid,'USAGE') ELSE false END
            )
            """, ct) is not true)
            throw Fail("DB_RUNTIME_PERMISSION", "应用运行角色的 schema、表或序列权限不足。");
    }

    private static async Task RequireNoWritersAsync(NpgsqlConnection connection, CancellationToken ct)
    {
        const string query = """
            SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid())
                OR EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
            """;
        if (await ScalarAsync(connection, query, ct) is not true) return;
        // The read-only runtime probe has just closed its session; allow the
        // server to observe that close before treating a connection as a writer.
        await Task.Delay(200, ct);
        if (await ScalarAsync(connection, query, ct) is true)
            throw Fail("DB_WRITERS_PRESENT", "目标数据库仍有连接或预备事务。请先停止相关服务和客户端。");
    }

    private static async Task RequireSameInstanceAsync(NpgsqlConnection migration, NpgsqlConnection runtime, CancellationToken ct)
    {
        // Host names, ports, and catalog OIDs can coincide on different clusters.
        // Match a fresh transaction-scoped lock through the second connection.
        var first = RandomNumberGenerator.GetInt32(1, int.MaxValue);
        var second = RandomNumberGenerator.GetInt32(1, int.MaxValue);
        await using var transaction = await migration.BeginTransactionAsync(ct);
        var acquired = await ScalarAsync(migration, "SELECT pg_try_advisory_xact_lock(@first, @second)", ct,
            ("first", first), ("second", second));
        var visible = await ScalarAsync(runtime, """
            SELECT EXISTS (
              SELECT FROM pg_locks
              WHERE locktype='advisory' AND granted AND objsubid=2
                AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                AND classid=CAST(@first AS oid) AND objid=CAST(@second AS oid)
            )
            """, ct, ("first", first), ("second", second));
        await transaction.RollbackAsync(ct);
        if (acquired is not true || visible is not true)
            throw Fail("DB_TARGET_MISMATCH", "无法确认运行和迁移连接位于同一数据库实例。请使用直接连接地址。");
    }

    private static Baseline LoadBaseline(string root)
    {
        try
        {
            var files = Path.Combine(root, "deploy", "windows", "setup");
            var query = File.ReadAllText(Path.Combine(files, "database-schema.sql"));
            using var document = JsonDocument.Parse(File.ReadAllText(Path.Combine(files, "database-schema.json")));
            var data = document.RootElement;
            if (data.GetProperty("version").GetInt32() != 1) throw new InvalidDataException();
            var empty = data.GetProperty("empty").GetString()!;
            var migrations = Path.Combine(root, "apps", "web", "prisma", "migrations");
            var actual = Directory.EnumerateDirectories(migrations).Select(Path.GetFileName).Order(StringComparer.Ordinal).ToArray();
            var expected = data.GetProperty("migrations").EnumerateObject().Select(entry =>
            {
                var sql = File.ReadAllText(Path.Combine(migrations, entry.Name, "migration.sql"));
                var sqlHash = Digest(sql.Replace("\r\n", "\n", StringComparison.Ordinal));
                if (sqlHash != entry.Value.GetProperty("sqlSha256").GetString()) throw new InvalidDataException();
                var windowsHash = Digest(sql.Replace("\r\n", "\n", StringComparison.Ordinal).Replace("\n", "\r\n", StringComparison.Ordinal));
                return new Expected(entry.Name, sqlHash, entry.Value.GetProperty("schemaSha256").GetString()!, windowsHash);
            }).OrderBy(item => item.Name, StringComparer.Ordinal).ToArray();
            if (expected.Length == 0 || !actual.SequenceEqual(expected.Select(item => item.Name))) throw new InvalidDataException();
            return new(query, empty, expected);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or KeyNotFoundException
            or InvalidOperationException or InvalidDataException or ArgumentException)
        {
            throw Fail("DB_BASELINE", "数据库迁移清单或结构校验文件缺失、已修改或与当前版本不匹配。");
        }
    }

    private static async Task<object?> ScalarAsync(NpgsqlConnection connection, string sql, CancellationToken ct,
        params (string Name, object Value)[] parameters)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        return await command.ExecuteScalarAsync(ct);
    }

    private static async Task ExecuteAsync(NpgsqlConnection connection, string sql, CancellationToken ct)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync(ct);
    }

    private static string Identifier(string name) => "\"" + name.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";

    private static string ScramVerifier(string password)
    {
        var salt = RandomNumberGenerator.GetBytes(16);
        var key = Rfc2898DeriveBytes.Pbkdf2(password.Normalize(NormalizationForm.FormKC), salt, 4096, HashAlgorithmName.SHA256, 32);
        try
        {
            var client = HMACSHA256.HashData(key, "Client Key"u8);
            var stored = SHA256.HashData(client);
            var server = HMACSHA256.HashData(key, "Server Key"u8);
            CryptographicOperations.ZeroMemory(client);
            return $"SCRAM-SHA-256$4096:{Convert.ToBase64String(salt)}${Convert.ToBase64String(stored)}:{Convert.ToBase64String(server)}";
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    // Both production drivers apply NFKC. Keep new passwords compatible with
    // libpq and pg when either would additionally map invisible characters.
    private static bool ScramCompatible(string password) =>
        !Regex.IsMatch(password, @"[\u00A0\u1680\u2000-\u200D\u202F\u205F\u3000\u00AD\u034F\u1806\u180B-\u180D\u2060\uFE00-\uFE0F\uFEFF]");

    private static string Digest(string text) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    private static DatabaseSetupException Fail(string code, string message) => new(code, message);

    private static DatabaseSetupException ConnectionFailure(NpgsqlException e) =>
        (e as PostgresException)?.SqlState switch
        {
            "28P01" or "28000" => Fail("DB_AUTH", "数据库认证失败。请检查账号、密码和实例的认证设置。"),
            "3D000" => Fail("DB_MISSING", "目标数据库不存在。可选择已有库或明确创建新库。"),
            "42501" => Fail("DB_PERMISSION", "数据库连接角色缺少所需权限。"),
            "25006" => Fail("DB_READ_ONLY", "目标数据库为只读实例。"),
            "57P03" or "57P01" => Fail("DB_OFFLINE", "目标 PostgreSQL 正在启动或关闭。"),
            "53300" => Fail("DB_CONNECTION_LIMIT", "目标 PostgreSQL 连接数已达上限。"),
            "42P01" or "42703" => Fail("DB_SCHEMA_INVALID", "数据库缺少预期结构。请核对目标及迁移版本。"),
            "57014" => Fail("DB_TIMEOUT", "数据库检查或操作超时。"),
            not null => Fail("DB_SQL_CHECK", "PostgreSQL 拒绝数据库检查或操作。请核对数据库版本、目标与角色权限。"),
            _ when e.InnerException is TimeoutException => Fail("DB_TIMEOUT", "数据库连接或检查超时。"),
            _ when e.InnerException is System.Security.Authentication.AuthenticationException =>
                Fail("DB_TLS", "数据库 TLS 验证失败。请核对地址和证书。"),
            _ => Fail("DB_OFFLINE", "无法连接目标 PostgreSQL。请检查服务状态、主机和端口。")
        };
}
