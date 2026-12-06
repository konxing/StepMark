using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class MatchingReleaseSmoke
{
    internal static async Task RunAsync(CancellationToken ct = default)
    {
        const string version = "3.7.1";
        var scratch = Directory.CreateTempSubdirectory("StepMark 源码 校验 ").FullName;
        try
        {
            var sourceRoot = Path.Combine(scratch, "源码 ZIP 无 Git");
            var releaseRoot = Path.Combine(scratch, "预构建包");
            Directory.CreateDirectory(sourceRoot);
            Directory.CreateDirectory(releaseRoot);
            var lockFile = CreateFile(sourceRoot, "package-lock.json", "{\r\n}\r\n");
            CreateFile(sourceRoot, "package.json", "{\"name\":\"stepmark\"}");
            CreateFile(sourceRoot, "apps/web/prisma/schema.prisma", "");
            CreateFile(sourceRoot, "deploy/windows/start-site.mjs", "");
            CreateFile(sourceRoot, "packages/core/native-research/Cargo.lock", "");
            CreateFile(sourceRoot, "apps/web/src/index.ts", "export {};\r\n");
            var png = Path.Combine(sourceRoot, "apps/web/src/sample.png");
            File.WriteAllBytes(png, [0x0d, 0x0a, 0x81]);
            CreateFile(sourceRoot, "apps/web/src/generated/prisma/client.ts", "different checkout output");
            var sources = new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["package-lock.json"] = TextHash("{\n}\n"),
                ["apps/web/src/index.ts"] = TextHash("export {};\n"),
                ["apps/web/src/sample.png"] = ByteHash([0x0d, 0x0a, 0x81])
            };
            var payload = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var name in new[] { "stepmark-runtime.json", "runtime/node/node.exe", "StepMark-Server-Manager.exe",
                "apps/web/.next/BUILD_ID", "apps/web/prisma/schema.prisma", "apps/web/prisma.config.ts", "node_modules/prisma/build/index.js" })
            {
                CreateFile(releaseRoot, name, "fixture");
                payload.Add(name, TextHash("fixture"));
            }
            var manifest = JsonSerializer.Serialize(new
            {
                version = 1, productVersion = version, sourceFormat = "utf8-crlf-v1", sourceRoots = new[] { "package-lock.json", "apps/web/src" },
                sourceTextExtensions = new[] { ".json", ".ts" }, sourceFiles = sources,
                sourceFingerprint = TextHash(string.Concat(sources.Select(pair => $"{pair.Value}  {pair.Key}\n"))), files = payload
            });
            CreateFile(releaseRoot, "stepmark-setup.json", manifest);
            var pin = TextHash(manifest);
            var source = Installation.Open(sourceRoot, version);
            var release = Installation.Open(releaseRoot, version);
            var match = await MatchingRelease.VerifyAsync(source, release, pin, ct);
            Verify(match.IsReady, "The read-only verifier must accept normalized checkout newlines.");
            Verify((await MatchingRelease.VerifyAsync(source, release, string.Empty, ct)).Code == "SOURCE_PACKAGE_UNAVAILABLE",
                "The wizard requires a known manifest pin.");

            var extra = CreateFile(sourceRoot, "apps/web/src/extra-route.ts", "export {};");
            Verify((await MatchingRelease.VerifyAsync(source, release, pin, ct)).Code == "SOURCE_PACKAGE_MISMATCH",
                "Extra source inputs must reject the package.");
            File.Delete(extra);
            File.WriteAllText(lockFile, "{\"changed\":true}");
            Verify((await MatchingRelease.VerifyAsync(source, release, pin, ct)).Code == "SOURCE_PACKAGE_MISMATCH",
                "Changed source inputs must reject the package.");
            File.WriteAllText(lockFile, "{\r\n}\r\n");
            File.WriteAllBytes(png, [0x0a, 0x81]);
            Verify((await MatchingRelease.VerifyAsync(source, release, pin, ct)).Code == "SOURCE_PACKAGE_MISMATCH",
                "Binary source files must match byte-for-byte.");
            File.WriteAllBytes(png, [0x0d, 0x0a, 0x81]);
            CreateFile(releaseRoot, "StepMark-Server-Manager.exe", "modified");
            Verify((await MatchingRelease.VerifyAsync(source, release, pin, ct)).Code == "RELEASE_INTEGRITY",
                "Source equality alone must never authorize a damaged release.");
        }
        finally { Directory.Delete(scratch, recursive: true); }

        Console.WriteLine("PASS matching source ZIP, checkout newlines, exact inventory, manifest trust and payload integrity");
    }

    private static string CreateFile(string root, string relative, string content)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
        return path;
    }

    private static string TextHash(string text) => ByteHash(Encoding.UTF8.GetBytes(text));
    private static string ByteHash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    private static void Verify(bool ready, string message) { if (!ready) throw new InvalidOperationException(message); }
}
