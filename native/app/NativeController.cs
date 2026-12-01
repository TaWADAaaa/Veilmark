using System.Buffers;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Veilmark.Native;

internal sealed record InspectResult(Job? Matched, Companion? Sidecar, string? JobId, string[] Warnings);

internal sealed partial class NativeController(JobStore store, WorkerClient worker)
{
    [GeneratedRegex(@"(?<![A-Fa-f0-9])[A-Fa-f0-9]{32}(?![A-Fa-f0-9])", RegexOptions.CultureInvariant)]
    private static partial Regex IdInName();

    public async Task<string[]> CapabilitiesAsync(CancellationToken cancel)
    {
        var reply = await worker.RunAsync(new { action = "capabilities" }, null, cancel);
        return reply.Items("formats")
            .Where(item => item.ValueKind == JsonValueKind.String)
            .Select(item => item.GetString()!.TrimStart('.').ToLowerInvariant())
            .Where(extension => extension.Length is > 0 and <= 15 && extension.All(char.IsAsciiLetterOrDigit))
            .Distinct().Order().ToArray();
    }

    public async Task<Job> AnonymizeAsync(string input, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        var source = CheckInput(input);
        cancel.ThrowIfCancellationRequested();
        var run = NewRun(source, false, []);
        var job = store.NewJob(source, run);
        return await ProcessAsync(job, run, null, [], progress, cancel);
    }

    public async Task<Job> CorrectAsync(Job original, string[] exclusions, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        if (original.SourcePath is null || original.SourceHash is null)
            throw new VeilmarkException("Este trabajo no conserva una copia verificable del original. Abrí el archivo original de nuevo.");
        var source = CheckInput(original.SourcePath);
        var groups = original.ReviewGroups ?? original.Anonymized?.Groups ?? [];
        var known = groups.Select(group => group.Id).ToHashSet(StringComparer.Ordinal);
        if (exclusions.Any(id => !known.Contains(id)))
            throw new VeilmarkException("La revisión contiene un marcador de otro documento.");
        cancel.ThrowIfCancellationRequested();
        var run = NewRun(source, false, exclusions);
        var job = store.NewJob(source, run, original);
        return await ProcessAsync(job, run, null, [], progress, cancel);
    }

    public async Task<Job> ResumeAsync(Job job, PendingRun pending, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        CheckInput(pending.InputPath);
        if (!pending.Restoring) return await ProcessAsync(job, pending, null, [], progress, cancel);
        var inspected = await InspectAsync(pending.InputPath, progress, cancel);
        CheckAssociation(job, inspected);
        return await ProcessAsync(job, pending, inspected.Sidecar?.Capsule ?? job.Capsule, inspected.Warnings, progress, cancel);
    }

    public async Task<InspectResult> InspectAsync(string input, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        var source = CheckInput(input);
        var reply = await worker.RunAsync(new { action = "inspect", input = source }, MapProgress(progress, 0, 5), cancel);
        var id = reply.String("jobId");
        if (id is not null && !JobStore.ValidId(id))
            throw new VeilmarkException("El documento contiene un identificador de recuperación inválido.");

        Companion? sidecar = null;
        if (id is null || !JobStore.ValidCapsule(reply.String("capsule")))
        {
            sidecar = JobStore.ReadCompanion(source + ".veilmark");
            if (id is not null && sidecar is not null && sidecar.JobId != id)
                throw new VeilmarkException("El archivo complementario corresponde a otro trabajo.");
        }
        var match = IdInName().Match(Path.GetFileNameWithoutExtension(source));
        id ??= sidecar?.JobId ?? (match.Success ? match.Value.ToUpperInvariant() : null);
        var warnings = TextItems(reply, "warnings");
        return new InspectResult(id is null ? null : store.Get(id), sidecar, id, warnings);
    }

    public async Task<Job> RestoreAsync(string input, Job job, InspectResult inspected, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        var source = CheckInput(input);
        CheckAssociation(job, inspected);
        cancel.ThrowIfCancellationRequested();
        var run = NewRun(source, true, []);
        job = store.Update(job.Id, record => record with { Pending = [.. record.Pending ?? [], run] });
        return await ProcessAsync(job, run, inspected.Sidecar?.Capsule ?? job.Capsule, inspected.Warnings, progress, cancel);
    }

    private async Task<Job> ProcessAsync(Job job, PendingRun run, string? capsule,
        string[] inspectWarnings, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        var source = run.InputPath;
        bool restoring = run.Restoring;
        using var sourceGuard = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read,
            bufferSize: 128 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        string? digest = null;
        if (!restoring)
        {
            digest = await HashSourceAsync(sourceGuard, progress, cancel);
            if (job.SourceHash is not null && digest != job.SourceHash)
                throw new VeilmarkException("El archivo original cambió. Abrilo otra vez para analizar esta versión.");
        }
        var work = store.NewWorkDirectory();
        var extension = Path.GetExtension(source).ToLowerInvariant();
        var displayName = (restoring ? "Restaurado-" : "Anonimizado-") + job.Id + extension;
        var output = Path.Combine(work, displayName);
        var stageId = JobStore.NewId();
        JobOutput? newlyStaged = null;
        try
        {
            object request = restoring
                ? new { action = "restore", input = source, output, jobId = job.Id, job.Key, capsule }
                : new { action = "anonymize", input = source, output, jobId = job.Id, job.Key, markerStyle = "labels", exclude = run.Exclusions };
            var reply = await worker.RunAsync(request, MapProgress(progress, 5, 92), cancel);
            if (reply.String("jobId") is { } responseId && responseId != job.Id)
                throw new VeilmarkException("El motor devolvió el identificador de otro trabajo.");
            if (!File.Exists(output))
                throw new VeilmarkException("La operación no generó el archivo esperado.");

            var responseCapsule = reply.String("capsule");
            if (!restoring && reply.Int("count") > 0 && !JobStore.ValidCapsule(responseCapsule))
                throw new VeilmarkException("El motor no entregó el registro de recuperación.");

            var text = reply.String("preview") ?? "";
            var warnings = inspectWarnings.Concat(TextItems(reply, "warnings")).Distinct().ToArray();
            var groups = reply.Items("groups").Where(item => item.ValueKind == JsonValueKind.Object)
                .Select(item => new DetectionGroup(item.String("label") ?? "Dato", item.Int("count"), item.String("id"))).ToArray();
            var missing = TextItems(reply, "missing");
            newlyStaged = new JobOutput(stageId, displayName, DateTimeOffset.Now, reply.Int("count"),
                Math.Max(reply.Int("missingCount"), missing.Length), missing, warnings, groups,
                text.Length > 20_000 ? text[..20_000] : text);
            const string saving = "Guardando en el historial cifrado…";
            progress?.Report(new WorkerStatus(92, saving));
            await Task.Run(() => store.ProtectStage(stageId, output, cancel, ByteProgress(progress, 92, 99, saving)), cancel);
            cancel.ThrowIfCancellationRequested();
            var produced = newlyStaged;
            var updated = store.Update(job.Id, latest =>
            {
                if (latest.Pending is null || latest.Pending.All(item => item.Id != run.Id))
                    throw new VeilmarkException("Este trabajo ya terminó en otra ventana.");
                var remaining = latest.Pending.Where(item => item.Id != run.Id).ToArray();
                return restoring
                    ? latest with { Restorations = [.. latest.Restorations ?? [], produced],
                        Capsule = latest.Capsule ?? capsule ?? responseCapsule, Pending = remaining }
                    : latest with { Anonymized = produced, Capsule = responseCapsule,
                        CapsuleEmbedded = reply.IsTrue("capsuleEmbedded"), SourceHash = digest, Pending = remaining,
                        ReviewGroups = groups.Concat(latest.ReviewGroups ?? []).Where(group => group.Id is not null).DistinctBy(group => group.Id).ToArray(),
                        Exclusions = run.Exclusions };
            });
            newlyStaged = null;
            progress?.Report(new WorkerStatus(100, saving));
            return updated;
        }
        finally
        {
            store.RemoveStage(newlyStaged);
            store.DeleteWork(work);
        }
    }

    public Job Save(Job job, JobOutput output, bool restoring, string chosen, CancellationToken cancel,
        IProgress<WorkerStatus>? progress = null)
    {
        var destination = Path.GetFullPath(chosen);
        if (!Path.GetExtension(destination).Equals(Path.GetExtension(output.DisplayName), StringComparison.OrdinalIgnoreCase))
            throw new VeilmarkException("Conservá la extensión " + Path.GetExtension(output.DisplayName) + " al guardar.");

        var latest = store.Get(job.Id) ?? throw new VeilmarkException("Este trabajo ya no está en el historial.");
        var current = restoring ? latest.Restorations?.SingleOrDefault(item => item.StageId == output.StageId) : latest.Anonymized;
        if (current?.StageId != output.StageId)
            throw new VeilmarkException("Este trabajo cambió desde otra ventana. Volvé a abrirlo en el historial.");

        var companion = !restoring && !latest.CapsuleEmbedded && latest.Capsule is { } capsule
            ? new Companion(2, latest.Id, capsule) : null;
        const string saving = "Guardando el documento…";
        store.SaveStage(output, destination, latest.Id, companion, cancel, ByteProgress(progress, 0, 99, saving));

        var saved = output with { SavedPath = destination };
        var updated = store.Update(job.Id, record => restoring
            ? record with { Restorations = record.Restorations?.Select(item => item.StageId == saved.StageId ? saved : item).ToArray() }
            : record with { Anonymized = saved });
        progress?.Report(new WorkerStatus(100, saving));
        return updated;
    }

    private static string CheckInput(string path)
    {
        var full = Path.GetFullPath(path);
        if (!File.Exists(full)) throw new VeilmarkException("El archivo seleccionado ya no está disponible.");
        return full;
    }

    private static PendingRun NewRun(string source, bool restoring, string[] exclusions) =>
        new(JobStore.NewId(), source, restoring, DateTimeOffset.Now, exclusions);

    private static async Task<string> HashSourceAsync(FileStream source, IProgress<WorkerStatus>? progress, CancellationToken cancel)
    {
        const string phase = "Verificando el archivo original…";
        progress?.Report(new WorkerStatus(0, phase));
        var update = ByteProgress(progress, 0, 5, phase);
        var bytes = ArrayPool<byte>.Shared.Rent(1024 * 1024);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        try
        {
            long received = 0;
            int count;
            while ((count = await source.ReadAsync(bytes.AsMemory(), cancel)) > 0)
            {
                hash.AppendData(bytes, 0, count);
                received += count;
                update?.Invoke(received, source.Length);
            }
            return Convert.ToHexString(hash.GetHashAndReset());
        }
        finally { ArrayPool<byte>.Shared.Return(bytes, clearArray: true); }
    }

    private static IProgress<WorkerStatus>? MapProgress(IProgress<WorkerStatus>? target, int from, int to) =>
        target is null ? null : new MappedProgress(target, from, to);

    private static Action<long, long>? ByteProgress(IProgress<WorkerStatus>? target, int from, int to, string phase)
    {
        if (target is null) return null;
        int last = -1;
        return (done, total) =>
        {
            var percent = total == 0 ? to : from + (int)((to - from) * done / total);
            if (percent == last) return;
            last = percent;
            target.Report(new WorkerStatus(percent, phase));
        };
    }

    private sealed class MappedProgress(IProgress<WorkerStatus> target, int from, int to) : IProgress<WorkerStatus>
    {
        public void Report(WorkerStatus status) => target.Report(status with { Progress = from + (to - from) * status.Progress / 100 });
    }

    private static void CheckAssociation(Job job, InspectResult inspected)
    {
        if (inspected.JobId is not null && inspected.JobId != job.Id)
            throw new VeilmarkException("El documento está asociado a otro trabajo.");
    }

    private static string[] TextItems(JsonElement reply, string property) =>
        reply.Items(property).Select(item => item.ValueKind switch
        {
            JsonValueKind.String => item.GetString(),
            JsonValueKind.Object => item.String("marker") ?? item.String("token") ?? item.String("reference")
                ?? item.String("message") ?? DescribeMissing(item),
            _ => null,
        }).Where(text => !string.IsNullOrWhiteSpace(text)).Select(text => text!).ToArray();

    private static string? DescribeMissing(JsonElement item)
    {
        if (item.String("id") is not { } id || item.String("label") is not { } label) return null;
        var reason = item.String("reason") switch
        {
            "label" => "etiqueta cambiada",
            "duplicate" => "repetido",
            _ => "faltante",
        };
        var count = item.Int("count");
        return $"[{label.ToUpperInvariant()} {id}]  ·  {reason}" + (count > 1 ? $" ({count})" : "");
    }
}
