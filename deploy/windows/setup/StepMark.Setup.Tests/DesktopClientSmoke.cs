using System.Text.Json;
using StepMark.Setup.Core;
using StepMark.Setup.Infrastructure;

namespace StepMark.Setup.Tests;

internal static class DesktopClientSmoke
{
    internal static async Task RunAsync(string root)
    {
        var ct = CancellationToken.None;
        Directory.CreateDirectory(Path.Combine(root, "client"));
        var manifest = Path.Combine(root, "stepmark-setup.json");
        await File.WriteAllTextAsync(manifest, "{}");
        var release = Installation.Open(root, "3.7.1");
        if (await DesktopClient.ReadAsync(release, "", ct) is not null)
            throw new InvalidOperationException("A distribution without client metadata cannot identify an installed desktop client.");

        var installed = Path.Combine(root, "fixture-installed.exe");
        await File.WriteAllTextAsync(installed, "installed client fixture bytes");
        var executableSha256 = await Installation.DigestAsync(installed, ct);
        var descriptor = release.At(DesktopClient.MetadataPath);
        var installer = release.At(DesktopClient.InstallerPath);
        await File.WriteAllTextAsync(installer, "packaged installer fixture bytes");

        async Task<string> Seal(string serverOrigin)
        {
            await File.WriteAllTextAsync(descriptor, JsonSerializer.Serialize(new
            {
                schemaVersion = 1,
                productVersion = "0.3.2",
                serverOrigin,
                executableSha256
            }));
            var files = new Dictionary<string, string>
            {
                [DesktopClient.MetadataPath] = await Installation.DigestAsync(descriptor, ct),
                [DesktopClient.InstallerPath] = await Installation.DigestAsync(installer, ct)
            };
            await File.WriteAllTextAsync(manifest, JsonSerializer.Serialize(new { files }));
            return await Installation.DigestAsync(manifest, ct);
        }

        var pin = await Seal("http://127.0.0.1:8080");
        var client = await DesktopClient.ReadAsync(release, pin, ct);
        if (client?.ProductVersion != "0.3.2" || !await client.MatchesInstalledAsync(installed, ct))
            throw new InvalidOperationException("The pinned local descriptor must recognize the same installed binary.");
        await release.VerifyExecutableAsync(DesktopClient.InstallerPath, pin, ct);
        await File.WriteAllTextAsync(installed, "different version fixture bytes");
        if (await client.MatchesInstalledAsync(installed, ct))
            throw new InvalidOperationException("An executable at the expected path must still match the trusted hash.");

        await File.AppendAllTextAsync(descriptor, " ");
        await ExpectFailure("RELEASE_METADATA", () => DesktopClient.ReadAsync(release, pin, ct));
        await File.AppendAllTextAsync(installer, " ");
        await ExpectFailure("RELEASE_EXECUTABLE", () => release.VerifyExecutableAsync(DesktopClient.InstallerPath, pin, ct));
        var publicPin = await Seal("https://stepmark.xin");
        await ExpectFailure("CLIENT_METADATA", () => DesktopClient.ReadAsync(release, publicPin, ct));
        Console.WriteLine("PASS same-build desktop client, local origin, and tampered metadata/installer checks.");
    }

    private static async Task ExpectFailure(string code, Func<Task> run)
    {
        try { await run(); }
        catch (SetupFailure error) when (error.Code == code) { return; }
        throw new InvalidOperationException($"Expected the desktop check to fail with {code}.");
    }
}
