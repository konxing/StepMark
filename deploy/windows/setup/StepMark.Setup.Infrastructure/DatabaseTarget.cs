using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using Npgsql;

namespace StepMark.Setup.Infrastructure;

public sealed class DatabaseSetupException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

public sealed class DatabaseTarget
{
    internal sealed record Connection(string Url, string Host, int Port, string Name, string User, string Password, string Ssl)
    {
        public bool IsLocal => Host is "127.0.0.1" or "::1" or "localhost";

        public NpgsqlConnection Open(string applicationName, string? name = null, string? user = null, string? password = null)
        {
            var settings = new NpgsqlConnectionStringBuilder
            {
                Host = Host,
                Port = Port,
                Database = name ?? Name,
                Username = user ?? User,
                Password = password ?? Password,
                SslMode = Ssl switch
                {
                    "verify-full" => SslMode.VerifyFull,
                    "verify-ca" => SslMode.VerifyCA,
                    "require" => SslMode.Require,
                    "prefer" => SslMode.Prefer,
                    _ => SslMode.Disable
                },
                ApplicationName = applicationName,
                SearchPath = "public",
                Pooling = false,
                Timeout = 4,
                CommandTimeout = 10,
                IncludeErrorDetail = false,
                LogParameters = false
            };
            return new NpgsqlConnection(settings.ConnectionString);
        }
    }

    private DatabaseTarget(Connection runtime, Connection migration, string? directUrl)
    {
        Runtime = runtime;
        Migration = migration;
        DirectUrl = directUrl;
    }

    internal Connection Runtime { get; }
    internal Connection Migration { get; }
    public string DatabaseUrl => Runtime.Url;
    public string? DirectUrl { get; }
    public string Host => Runtime.Host;
    public int Port => Runtime.Port;
    public string Name => Runtime.Name;
    public string User => Runtime.User;
    public bool IsLocal => Runtime.IsLocal;

    public static DatabaseTarget Parse(string databaseUrl, string? directUrl = null)
    {
        var runtime = ParseConnection(databaseUrl);
        var migration = string.IsNullOrEmpty(directUrl) ? runtime : ParseConnection(directUrl);
        if (runtime.Host != migration.Host || runtime.Port != migration.Port || runtime.Name != migration.Name)
            throw new DatabaseSetupException("DB_TARGET_MISMATCH", "运行与迁移配置必须指向同一个已核对的主机、端口和数据库。");
        if (runtime.User == migration.User && runtime.Password != migration.Password)
            throw new DatabaseSetupException("DB_ROLE_CONFLICT", "同一数据库角色在运行与迁移配置中使用了不同密码。");
        return new(runtime, migration, directUrl);
    }

    public static DatabaseTarget Local(string host, int port, string name, string user, string password,
        string? migrationUser = null, string? migrationPassword = null) =>
        FromFields(host, port, name, user, password, migrationUser, migrationPassword);

    public static DatabaseTarget FromFields(string host, int port, string name, string user, string password,
        string? migrationUser = null, string? migrationPassword = null)
    {
        if (port is < 1 or > 65535 || string.IsNullOrWhiteSpace(host) || host != host.Trim())
            throw InvalidUrl();
        host = host.Trim('[', ']').ToLowerInvariant();
        var address = IPAddress.TryParse(host, out var ip) ? ip : null;
        if (host.Contains('%') || (address is null && Uri.CheckHostName(host) != UriHostNameType.Dns))
            throw InvalidUrl();
        var local = host is "localhost" or "127.0.0.1" or "::1";
        var urlHost = host.Contains(':') ? $"[{host}]" : host;
        string Url(string role, string key) =>
            $"postgresql://{Uri.EscapeDataString(role)}:{Uri.EscapeDataString(key)}@{urlHost}:{port.ToString(CultureInfo.InvariantCulture)}/{Uri.EscapeDataString(name)}?sslmode={(local ? "disable" : "verify-full")}";
        return Parse(Url(user, password), string.IsNullOrWhiteSpace(migrationUser) ? null : Url(migrationUser, migrationPassword ?? ""));
    }

    private static Connection ParseConnection(string url)
    {
        if (url.Length > 4096 || url != url.Trim() || Regex.IsMatch(url, @"%(?![0-9A-Fa-f]{2})") ||
            !Uri.TryCreate(url, UriKind.Absolute, out var parsed) ||
            parsed.Scheme is not ("postgres" or "postgresql") || parsed.Fragment.Length != 0 ||
            string.IsNullOrEmpty(parsed.Host))
            throw InvalidUrl();
        var auth = parsed.GetComponents(UriComponents.UserInfo, UriFormat.UriEscaped).Split(':', 2);
        if (auth.Length != 2)
            throw InvalidUrl();
        var name = Uri.UnescapeDataString(parsed.AbsolutePath.TrimStart('/'));
        var user = Uri.UnescapeDataString(auth[0]);
        var password = Uri.UnescapeDataString(auth[1]);
        if (!Identity(name) || !Identity(user) || password.Length is < 1 or > 1024 ||
            password.Any(char.IsControl) || password != password.Trim())
            throw InvalidUrl();
        var host = parsed.IdnHost.Trim('[', ']').ToLowerInvariant();
        if (host is "0.0.0.0" or "::" || host.EndsWith(".localhost", StringComparison.Ordinal) || host.Contains('%'))
            throw InvalidUrl();
        var local = host is "localhost" or "127.0.0.1" or "::1";
        var options = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var option in parsed.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var pair = option.Split('=', 2);
            if (pair.Length != 2 || !options.TryAdd(pair[0], Uri.UnescapeDataString(pair[1])))
                throw InvalidUrl();
        }
        if (options.Any(pair => pair.Key is not ("sslmode" or "schema")) ||
            (options.TryGetValue("schema", out var schema) && schema != "public"))
            throw new DatabaseSetupException("DB_URL_OPTIONS", "向导支持 public schema 和明确的 TLS 模式。请使用直接连接地址。");
        var ssl = options.GetValueOrDefault("sslmode") ?? (local ? "prefer" : "");
        if (ssl is not ("verify-full" or "verify-ca" or "require") &&
            !(local && ssl is "disable" or "prefer"))
            throw new DatabaseSetupException("DB_TLS_REQUIRED", "远程数据库必须配置 TLS。");
        if (parsed.Port is 0 or > 65535)
            throw InvalidUrl();
        return new(url, host, parsed.Port < 0 ? 5432 : parsed.Port, name, user, password, ssl);
    }

    internal static bool Identity(string value) =>
        value.Length > 0 && value == value.Trim() && System.Text.Encoding.UTF8.GetByteCount(value) <= 63 &&
        value.All(ch => !char.IsControl(ch) && ch is not ('/' or '\\'));

    private static DatabaseSetupException InvalidUrl() =>
        new("DB_URL_INVALID", "数据库地址、库名、账号或密码格式有误。");
}
