using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace StepMark.Setup.Core;

public sealed class InstallState
{
    private sealed record StateFile(int Version, string Product, Dictionary<string, StepRecord> Steps);
    public sealed record StepRecord(StepState State, string Code, string? Fingerprint, DateTimeOffset Time);
    private readonly string file;
    private readonly StateFile state;
    public string DirectoryPath { get; }

    public InstallState(string root, string product, string? stateBase = null)
    {
        var identity = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)).ToUpperInvariant())));
        stateBase ??= Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StepMark", "Setup");
        DirectoryPath = Path.Combine(stateBase, identity);
        file = Path.Combine(DirectoryPath, "state.json");
        if (File.Exists(file) && new FileInfo(file).Length < 512 * 1024)
        {
            try
            {
                var saved = JsonSerializer.Deserialize<StateFile>(File.ReadAllText(file));
                if (saved is { Version: 1, Steps: not null })
                {
                    state = saved with { Product = product };
                    return;
                }
            }
            catch (JsonException) { }
            catch (IOException) { }
        }
        state = new(1, product, []);
    }

    public StepRecord? Get(string id) => state.Steps.GetValueOrDefault(id);

    public IDisposable Acquire()
    {
        Directory.CreateDirectory(DirectoryPath);
        try { return new FileStream(Path.Combine(DirectoryPath, "install.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException) { throw new SetupFailure("INSTALL_BUSY", "这个安装位置正在执行另一项操作。请等它结束后重试。"); }
    }

    public async Task RecordAsync(string id, StepState status, string code, string? fingerprint = null)
    {
        state.Steps[id] = new(status, code, fingerprint, DateTimeOffset.UtcNow);
        Directory.CreateDirectory(DirectoryPath);
        var temp = Path.Combine(DirectoryPath, "state.pending.json");
        await using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            await JsonSerializer.SerializeAsync(stream, state);
            stream.Flush(flushToDisk: true);
        }
        File.Move(temp, file, overwrite: true);
    }
}
