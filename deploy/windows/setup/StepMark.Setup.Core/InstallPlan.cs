namespace StepMark.Setup.Core;

public enum StepState { NotChecked, Ready, NeedsAction, NeedsUpgrade, Running, Verified, SkippedVerified, Failed, Blocked, Cancelled }

public sealed record Probe(StepState State, string Code, string Detail, string? Fingerprint = null)
{
    public bool IsReady => State is StepState.Ready or StepState.Verified or StepState.SkippedVerified;
    public static Probe Ready(string detail, string? fingerprint = null) => new(StepState.Ready, "OK", detail, fingerprint);
    public static Probe Needs(string code, string detail) => new(StepState.NeedsAction, code, detail);
    public static Probe Blocked(string code, string detail) => new(StepState.Blocked, code, detail);
}

public sealed record InstallStep(string Id, string Name, Func<CancellationToken, Task<Probe>> DetectAsync,
    Func<CancellationToken, Task> ApplyAsync, bool FinishBeforeCancel = false)
{
    public Task<Probe> VerifyAsync(CancellationToken cancellationToken) => DetectAsync(cancellationToken);
}

public sealed record PlanItem(string Id, string Name, Probe Probe);

public sealed class SetupFailure(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

public sealed class InstallPlan(IReadOnlyList<InstallStep> steps)
{
    public async Task<IReadOnlyList<PlanItem>> DetectAsync(CancellationToken ct)
    {
        var items = new List<PlanItem>();
        foreach (var step in steps)
        {
            ct.ThrowIfCancellationRequested();
            items.Add(new(step.Id, step.Name, await step.DetectAsync(ct)));
        }
        return items;
    }

    public async Task RunAsync(InstallState state, IProgress<PlanItem> progress, CancellationToken ct, IReadOnlySet<string>? approvedWrites = null)
    {
        foreach (var step in steps)
        {
            var started = false;
            try
            {
                ct.ThrowIfCancellationRequested();
                var before = await step.DetectAsync(ct);
                if (before.State == StepState.Blocked) throw new SetupFailure(before.Code, before.Detail);
                if (before.IsReady)
                {
                    progress.Report(new(step.Id, step.Name, before with { State = StepState.SkippedVerified }));
                    continue;
                }

                if (approvedWrites is not null && !approvedWrites.Contains(step.Id))
                    throw new SetupFailure("PLAN_CHANGED", "安装状态在确认后发生变化。请重新检查并确认更新后的计划。");

                await state.RecordAsync(step.Id, StepState.Running, before.Code, before.Fingerprint);
                started = true;
                progress.Report(new(step.Id, step.Name, before with { State = StepState.Running }));
                var operationToken = step.FinishBeforeCancel ? CancellationToken.None : ct;
                await step.ApplyAsync(operationToken);
                var after = await step.VerifyAsync(operationToken);
                if (!after.IsReady) throw new SetupFailure(after.Code, after.Detail);
                await state.RecordAsync(step.Id, StepState.Verified, after.Code, after.Fingerprint);
                progress.Report(new(step.Id, step.Name, after with { State = StepState.Verified }));
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                if (started) await state.RecordAsync(step.Id, StepState.Cancelled, "CANCELLED");
                progress.Report(new(step.Id, step.Name, new(StepState.Cancelled, "CANCELLED", "已停止。再次执行前会重新检查。")));
                throw;
            }
            catch (Exception error)
            {
                var failure = error as SetupFailure ?? new SetupFailure("STEP_FAILED", "执行失败。请检查权限、磁盘空间和环境后重试。");
                if (started) await state.RecordAsync(step.Id, StepState.Failed, failure.Code);
                progress.Report(new(step.Id, step.Name, new(StepState.Failed, failure.Code, failure.Message)));
                throw failure;
            }
        }
        ct.ThrowIfCancellationRequested();
    }
}
