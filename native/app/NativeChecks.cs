using System.IO;
using System.Security.Cryptography;
using System.Text.Json;

namespace Veilmark.Native;

internal static class NativeChecks
{
    public static async Task RunAsync(string[] args)
    {
        if (args.Length < 2) throw new ArgumentException("Falta la ruta del informe.");
        var temp = Path.Combine(Path.GetTempPath(), "VeilmarkNativeQA-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try
        {
            var checks = args[0] == "--smoke"
                ? await SmokeAsync(temp, args.Length > 2 ? args[2] : null)
                : VaultChecks(temp);
            await File.WriteAllTextAsync(args[1], JsonSerializer.Serialize(checks, WorkerClient.Json));
        }
        finally
        {
            var full = Path.GetFullPath(temp);
            if (Path.GetDirectoryName(full) == Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath()))
                && Path.GetFileName(full).StartsWith("VeilmarkNativeQA-", StringComparison.Ordinal))
                Directory.Delete(full, recursive: true);
        }
    }

    private static string[] VaultChecks(string temp)
    {
        var root = Path.Combine(temp, "vault-a");
        var input = Path.Combine(temp, "Texto privado.txt");
        var destination = Path.Combine(temp, "saved.txt");
        var backup = Path.Combine(temp, "private.veilmark-private");
        var sample = RandomNumberGenerator.GetBytes(2_150_100);
        File.WriteAllBytes(input, sample);
        Job job;
        JobOutput output;
        using (var vault = new JobStore(root))
        {
            job = vault.NewJob(input);
            Require(vault.Get(job.Id)?.Key == job.Key, "No se guardó la clave inicial antes del proceso.");
            Require(JobStore.ValidId(job.Id), "Identificador inválido.");
            output = new JobOutput(JobStore.NewId(), "Anonimizado-" + job.Id + ".txt", DateTimeOffset.Now, 1, 0,
                [], [], [new DetectionGroup("Nombre", 1)], "[NOMBRE 01]");
            vault.ProtectStage(output.StageId, input, default);
            job = job with { Anonymized = output, Capsule = "dummy_base64url_2" };
            vault.Put(job);
            vault.Export(backup, job);
            var diskRecord = File.ReadAllBytes(Directory.GetFiles(Path.Combine(root, "jobs"), "*.job").Single());
            Require(diskRecord.AsSpan().IndexOf(System.Text.Encoding.UTF8.GetBytes(job.Key)) < 0, "Clave clara en el historial.");
            var rawStage = File.ReadAllBytes(Directory.GetFiles(Path.Combine(root, "stages"), "*.stage").Single());
            Require(rawStage.AsSpan().IndexOf(sample.AsSpan(0, 64)) < 0, "Documento claro en el historial.");
        }

        using (var vault = new JobStore(root))
        {
            var found = vault.Get(job.Id);
            Require(found?.Anonymized?.StageId == output.StageId, "No se reabrió el trabajo.");
            var controller = new NativeController(vault, new WorkerClient());
            controller.Save(found!, output, false, destination, default);
            Require(sample.SequenceEqual(File.ReadAllBytes(destination)), "No hubo copia idéntica al Guardar como.");
            Require(JobStore.ReadCompanion(destination + ".veilmark")?.JobId == job.Id, "No se guardó el complemento.");
            Require(vault.Get(job.Id)?.Anonymized?.SavedPath == destination, "No se guardó la ruta real.");

            var sidecar = destination + ".veilmark";
            File.AppendAllText(sidecar, "\n  ");
            var previousSidecar = File.ReadAllBytes(sidecar);
            var stale = vault.Get(job.Id)!;
            var replacement = stale with { Capsule = "otro_mapa_de_prueba" };
            vault.Put(replacement);
            using (var locked = new FileStream(destination, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                try
                {
                    controller.Save(replacement, output, false, destination, default);
                    throw new InvalidOperationException("Se aceptó el reemplazo de un archivo bloqueado.");
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) {}
            }
            Require(previousSidecar.SequenceEqual(File.ReadAllBytes(sidecar)),
                "El archivo complementario no se revirtió a sus bytes anteriores.");
            Require(sample.SequenceEqual(File.ReadAllBytes(destination)), "Cambió el documento que estaba bloqueado.");
            vault.Put(stale);

            var stage = Directory.GetFiles(Path.Combine(root, "stages"), "*.stage").Single();
            using (var file = new FileStream(stage, FileMode.Open, FileAccess.ReadWrite))
            {
                file.Position = file.Length - 1;
                var last = file.ReadByte();
                file.Position--;
                file.WriteByte((byte)(last ^ 0xff));
            }
            try
            {
                controller.Save(found!, output, false, destination, default);
                throw new InvalidOperationException("Se aceptó una etapa alterada.");
            }
            catch (CryptographicException) {}
            Require(sample.SequenceEqual(File.ReadAllBytes(destination)), "Un guardado fallido truncó el archivo existente.");
            Require(previousSidecar.SequenceEqual(File.ReadAllBytes(sidecar)), "Un archivo alterado modificó el complemento existente.");
        }
        using (var imported = new JobStore(Path.Combine(temp, "vault-b")))
        {
            var importedJob = imported.Import(backup);
            Require(importedJob.Key == job.Key && importedJob.Capsule == job.Capsule && importedJob.Anonymized is null,
                "El respaldo no llevó la clave correcta o trasladó rutas del equipo.");
        }
        return ["DPAPI y AES-GCM", "persistencia antes de ejecutar", "cifrado multibloque",
            "reapertura del historial", "Guardado como byte por byte", "compañero público", "respaldo privado portable",
            "guardado atómico al detectar alteración", "revierte el complemento previo al fallar el reemplazo"];
    }

    private static async Task<string[]> SmokeAsync(string temp, string? packageRoot)
    {
        const string email = "persona.qa@ejemplo.test";
        const string second = "segundo.qa@ejemplo.test";
        var input = Path.Combine(temp, "documento.txt");
        var anonymized = Path.Combine(temp, "enviado.txt");
        await File.WriteAllTextAsync(input, $"Correo: {email}\nOtro correo: {second}\n");
        var root = Path.Combine(temp, "vault");
        var worker = new WorkerClient(packageRoot);
        string id;
        string pendingId;
        using (var vault = new JobStore(root))
        {
            var controller = new NativeController(vault, worker);
            Require((await controller.CapabilitiesAsync(default)).Contains("txt"), "El motor no ofrece TXT.");
            using var cancel = new CancellationTokenSource();
            try
            {
                await controller.AnonymizeAsync(input, new InlineProgress(_ => cancel.Cancel()), cancel.Token);
                throw new InvalidOperationException("La anonimización no canceló.");
            }
            catch (OperationCanceledException) {}
            var pending = vault.List(out _).Single();
            Require(pending.SourcePath == input && pending.Anonymized is null && pending.Pending is { Length: 1 },
                "No se persistió el trabajo interrumpido.");
            pendingId = pending.Id;
        }
        using (var vault = new JobStore(root))
        {
            var controller = new NativeController(vault, worker);
            var pending = vault.Get(pendingId)!;
            var job = await controller.ResumeAsync(pending, pending.Pending!.Single(), null, default);
            id = job.Id;
            Require(id == pendingId && job.Pending is { Length: 0 } && job.Anonymized is { Count: >= 2 },
                "La reanudación perdió el identificador o no detectó los dos correos.");
            controller.Save(job, job.Anonymized!, false, anonymized, default);
            var firstGroup = job.ReviewGroups!.First();
            var corrected = await controller.CorrectAsync(job, [firstGroup.Id!], null, default);
            Require(corrected.Id != pendingId && corrected.Pending is { Length: 0 }
                && corrected.Anonymized is { Count: 1 } && corrected.Exclusions!.Single() == firstGroup.Id,
                "La corrección perdió el trabajo publicado o excluyó el marcador incorrecto.");
            var correctedPath = Path.Combine(temp, "corrected.txt");
            controller.Save(corrected, corrected.Anonymized!, false, correctedPath, default);
            var revisionText = await File.ReadAllTextAsync(correctedPath);
            Require(revisionText.Contains(email) && !revisionText.Contains(second), "No se conservó exactamente el dato excluido.");
        }
        var text = await File.ReadAllTextAsync(anonymized);
        Require(!text.Contains(email) && !text.Contains(second), "El documento público contiene un correo original.");
        var markers = System.Text.RegularExpressions.Regex.Matches(text, @"\[[A-ZÁÉÍÓÚÑ]+ \d{2,}\]");
        Require(markers.Count == 2, "No hay dos marcadores de tipo [CORREO 01].");
        var translated = Path.Combine(temp, "translated.txt");
        await File.WriteAllTextAsync(translated, text.Replace("Correo", "Email").Replace(markers[1].Value, "referencia quitada"));
        if (File.Exists(anonymized + ".veilmark")) File.Copy(anonymized + ".veilmark", translated + ".veilmark");
        var restored = Path.Combine(temp, "restored.txt");
        var fullPath = Path.Combine(temp, "fully-restored.txt");
        using (var vault = new JobStore(root))
        {
            var controller = new NativeController(vault, worker);
            var inspected = await controller.InspectAsync(translated, null, default);
            using var cancel = new CancellationTokenSource();
            try
            {
                await controller.RestoreAsync(translated, vault.Get(id)!, inspected,
                    new InlineProgress(_ => cancel.Cancel()), cancel.Token);
                throw new InvalidOperationException("La restauración no canceló.");
            }
            catch (OperationCanceledException) {}
            Require(vault.Get(id)!.Pending is [{ Restoring: true }], "No se persistió la restauración interrumpida.");
        }
        using (var vault = new JobStore(root))
        {
            var controller = new NativeController(vault, worker);
            var fullInput = await controller.InspectAsync(anonymized, null, default);
            Require(fullInput.Matched?.Id == id, "El archivo anonimizado no aportó su identificador.");
            var complete = await controller.RestoreAsync(anonymized, fullInput.Matched!, fullInput, null, default);
            Require(complete.Restored is { Count: 2, MissingCount: 0 }, "No se revirtieron los dos marcadores.");
            var match = vault.Get(id)!;
            Require(match.Pending is [{ Restoring: true }], "El historial no conservó el trabajo pendiente.");
            var job = await controller.ResumeAsync(match, match.Pending!.Single(), null, default);
            Require(job.Restored is { Count: 1, MissingCount: 1, Missing.Length: 1 }, "No hubo resultado parcial con un dato pendiente.");
            job = controller.Save(job, job.Restored!, true, restored, default);
            Require(job.Restorations is [var earlier, var latest] && earlier.Count == 2 && latest.Count == 1
                && latest.SavedPath == restored, "El historial perdió la primera restauración.");
            controller.Save(job, job.Restorations![0], true, fullPath, default);
        }
        var clear = await File.ReadAllTextAsync(restored);
        var full = await File.ReadAllTextAsync(fullPath);
        Require(clear.Contains(email) && !clear.Contains(second) && clear.Contains("referencia quitada"), "El texto restaurado no coincide.");
        Require(full == await File.ReadAllTextAsync(input), "El archivo recuperado del historial no coincide con el original.");
        return ["motor CPython por stdio", "capabilities TXT", "anonimización real de dos correos",
            "marcadores legibles", "guardado", "reapertura", "restauración completa exacta",
            "restauración parcial guardable", "historial de dos restauraciones del mismo original",
            "anonimización interrumpida y reanudada", "restauración interrumpida y reanudada",
            "corrección por marcador conservando el trabajo anterior"];
    }

    private static void Require(bool passed, string message)
    {
        if (!passed) throw new InvalidOperationException(message);
    }
    private sealed class InlineProgress(Action<WorkerStatus> report) : IProgress<WorkerStatus>
    {
        public void Report(WorkerStatus value) => report(value);
    }
}
