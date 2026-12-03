using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

internal static class ManagerOwnershipHarness
{
    private static ProcessStartInfo Launcher(string node, string script, string directory)
    {
        return new ProcessStartInfo(node, "\"" + script + "\" \"" + directory + "\" block") {
            WorkingDirectory = directory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
    }

    private static int Main(string[] args)
    {
        if (args.Length != 3) return 2;
        bool passed = true;
        using (var owner = new OwnedServiceProcess())
        {
            for (int generation = 1; generation <= 2; generation++) {
                string directory = Path.Combine(args[2], "generation-" + generation);
                Directory.CreateDirectory(directory);
                bool first = owner.Start(Launcher(args[0], args[1], directory), null, null);
                string ready = Path.Combine(directory, "ready.json");
                int pid = owner.ProcessId;
                for (int waited = 0; first && !File.Exists(ready) && waited < 8000; waited += 20)
                    Thread.Sleep(20);
                if (!File.Exists(ready)) {
                    Console.Error.WriteLine("fixture did not become ready");
                    return 3;
                }
                Console.WriteLine("OWNED_TREE " + File.ReadAllText(ready));
                bool duplicate = owner.Start(Launcher(args[0], args[1], directory), null, null);
                bool samePid = pid > 0 && pid == owner.ProcessId;
                bool stopped;
                if (generation == 1) {
                    stopped = owner.StopAsync(150, 3000).GetAwaiter().GetResult();
                } else {
                    owner.Dispose();
                    stopped = owner.ProcessId == -1;
                }
                passed &= first && !duplicate && samePid && stopped;
                Console.WriteLine("OWNER_RESULT generation=" + generation + " first=" + first +
                    " duplicate=" + duplicate + " samePid=" + samePid + " stopped=" + stopped);
            }
            return passed ? 0 : 4;
        }
    }
}
