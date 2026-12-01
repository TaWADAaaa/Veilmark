using System.Buffers.Binary;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Veilmark.Native;

internal sealed record DetectionGroup(string Label, int Count, string? Id = null);
internal sealed record PendingRun(string Id, string InputPath, bool Restoring, DateTimeOffset StartedAt, string[] Exclusions);

internal sealed record JobOutput(
    string StageId, string DisplayName, DateTimeOffset CreatedAt, int Count, int MissingCount,
    string[] Missing, string[] Warnings, DetectionGroup[] Groups, string Preview, string? SavedPath = null);

internal sealed record Job(
    string Id, string Key, string OriginalName, string Extension, DateTimeOffset CreatedAt,
    string? Capsule = null, bool CapsuleEmbedded = false,
    JobOutput? Anonymized = null, JobOutput[]? Restorations = null,
    string? SourcePath = null, string? SourceHash = null, PendingRun[]? Pending = null,
    DetectionGroup[]? ReviewGroups = null, string[]? Exclusions = null)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public JobOutput? Restored => Restorations?.LastOrDefault();
}

internal sealed record Companion(int Version, string JobId, string Capsule);

internal sealed class JobStore : IDisposable
{
    private const int MaxRecordBytes = 48 * 1024 * 1024;
    private const int ChunkSize = 1024 * 1024;
    private const int TagSize = 16;
    private static readonly byte[] Entropy = "Veilmark Native Vault 2.0"u8.ToArray();
    private static readonly byte[] BackupMagic = "VMPRIV02"u8.ToArray();
    private static readonly byte[] StageMagic = "VMSTAGE2"u8.ToArray();
    private readonly string root;
    private readonly string history;
    private readonly string stages;
    private readonly string temp;
    private readonly byte[] master;

    public JobStore(string? directory = null)
    {
        root = Path.GetFullPath(directory ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Veilmark", "NativeVault"));
        history = Path.Combine(root, "jobs");
        stages = Path.Combine(root, "stages");
        temp = Path.Combine(root, "work");
        Directory.CreateDirectory(history);
        Directory.CreateDirectory(stages);
        Directory.CreateDirectory(temp);
        master = LoadMaster();
    }

    public static string NewId() => Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
    public static bool ValidId(string? value) => value is { Length: 32 } && value.All(char.IsAsciiHexDigitUpper);
    public static bool ValidCapsule(string? value) => value is { Length: > 0 and <= MaxRecordBytes }
        && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    public Job NewJob(string input, PendingRun? pending = null, Job? revision = null)
    {
        var key = RandomNumberGenerator.GetBytes(32);
        try
        {
            var job = new Job(NewId(), Convert.ToBase64String(key), Path.GetFileName(input),
                Path.GetExtension(input), DateTimeOffset.Now, SourcePath: Path.GetFullPath(input),
                SourceHash: revision?.SourceHash, Pending: pending is null ? null : [pending],
                ReviewGroups: revision?.ReviewGroups ?? revision?.Anonymized?.Groups);
            Put(job);
            return job;
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    public void Put(Job job)
    {
        Validate(job);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(job, WorkerClient.Json);
        try
        {
            if (bytes.Length > MaxRecordBytes) throw new VeilmarkException("Este trabajo supera el límite del historial cifrado.");
            var encoded = Encrypt(bytes, master, Aad("job", job.Id));
            AtomicFile.Write(RecordPath(job.Id), stream => stream.Write(encoded));
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public Job? Get(string id)
    {
        if (!ValidId(id)) return null;
        var path = RecordPath(id);
        if (!File.Exists(path)) return null;
        var bytes = ReadBounded(path, MaxRecordBytes + 28);
        var plain = Decrypt(bytes, master, Aad("job", id));
        try
        {
            var job = ReadJob(plain);
            if (job.Id != id) throw InvalidBackup();
            return job;
        }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    public Job Update(string id, Func<Job, Job> change)
    {
        using var guard = LockVault();
        var previous = Get(id) ?? throw new VeilmarkException("Este trabajo ya no está en el historial.");
        var updated = change(previous);
        Put(updated);
        return updated;
    }

    public IReadOnlyList<Job> List(out int unreadable)
    {
        var jobs = new List<Job>();
        unreadable = 0;
        foreach (var file in Directory.EnumerateFiles(history, "*.job"))
        {
            var id = Path.GetFileNameWithoutExtension(file);
            try { if (Get(id) is { } job) jobs.Add(job); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException or JsonException or VeilmarkException)
            { unreadable++; }
        }
        return jobs.OrderByDescending(j => j.Restored?.CreatedAt ?? j.Anonymized?.CreatedAt ?? j.CreatedAt).ToList();
    }

    public string NewWorkDirectory()
    {
        var directory = Path.Combine(temp, NewId());
        Directory.CreateDirectory(directory);
        return directory;
    }

    public void DeleteWork(string directory)
    {
        if (Path.GetDirectoryName(Path.GetFullPath(directory)) != temp || !ValidId(Path.GetFileName(directory))) return;
        foreach (var path in Directory.EnumerateFiles(directory))
            AtomicFile.TryDelete(path);
        try { Directory.Delete(directory); }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
    }

    public bool HasStage(JobOutput output) => File.Exists(StagePath(output.StageId));

    public void RemoveStage(JobOutput? output)
    {
        if (output is not null) AtomicFile.TryDelete(StagePath(output.StageId));
    }

    public void ProtectStage(string id, string input, CancellationToken cancel, Action<long, long>? report = null)
    {
        using var source = File.OpenRead(input);
        AtomicFile.Write(StagePath(id), stream => TransformStage(source, stream, id, encrypt: true, cancel, report));
    }

    public void SaveStage(JobOutput output, string destination, string jobId, Companion? desired,
        CancellationToken cancel, Action<long, long>? report = null)
    {
        using var source = File.OpenRead(StagePath(output.StageId));
        AtomicFile.Write(destination, stream => TransformStage(source, stream, output.StageId, encrypt: false, cancel, report),
            publish: temporary => CommitStage(temporary, destination, jobId, desired, cancel));
    }

    private static void CommitStage(string temporary, string destination, string jobId, Companion? desired, CancellationToken cancel)
    {
        var lockSuffix = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(destination.ToUpperInvariant())));
        using var guard = new Mutex(false, @"Local\Veilmark.Save." + lockSuffix);
        try
        {
            if (!guard.WaitOne(TimeSpan.FromSeconds(2)))
                throw new VeilmarkException("El archivo se está guardando desde otra ventana.");
        }
        catch (AbandonedMutexException) {}
        try
        {
            cancel.ThrowIfCancellationRequested();
            var path = destination + ".veilmark";
            var previous = File.Exists(path) ? ReadBounded(path, MaxRecordBytes + 128) : null;
            var current = previous is null ? null : DecodeCompanion(previous);
            if (current is not null && current.JobId != jobId)
                throw new VeilmarkException("Ya existe un archivo complementario de otro trabajo con ese nombre. Elegí otro nombre para guardar.");

            var changed = current != desired;
            if (changed)
            {
                if (desired is null) File.Delete(path);
                else AtomicFile.Write(path, stream => JsonSerializer.Serialize(stream, desired, WorkerClient.Json),
                    overwrite: previous is not null);
            }
            try { File.Move(temporary, destination, overwrite: true); }
            catch
            {
                if (changed)
                {
                    if (previous is null) File.Delete(path);
                    else AtomicFile.Write(path, stream => stream.Write(previous));
                }
                throw;
            }
        }
        finally { guard.ReleaseMutex(); }
    }

    public void Export(string path, Job job)
    {
        if (job.Capsule is null) throw new VeilmarkException("Este trabajo todavía no tiene un respaldo de recuperación.");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(RecoveryOnly(job), WorkerClient.Json);
        try
        {
            AtomicFile.Write(path, stream =>
            {
                stream.Write(BackupMagic);
                stream.Write(bytes);
            });
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public Job Import(string path)
    {
        var bytes = ReadBounded(path, MaxRecordBytes + BackupMagic.Length);
        try
        {
            if (bytes.Length <= BackupMagic.Length || !bytes.AsSpan(0, BackupMagic.Length).SequenceEqual(BackupMagic))
                throw InvalidBackup();
            var imported = RecoveryOnly(ReadJob(bytes.AsSpan(BackupMagic.Length)));
            if (!ValidCapsule(imported.Capsule)) throw InvalidBackup();
            using var guard = LockVault();
            var previous = Get(imported.Id);
            if (previous is not null)
            {
                if (previous.Key != imported.Key)
                    throw new VeilmarkException("Ya hay un trabajo con ese identificador y otra clave.");
                imported = previous with { Capsule = previous.Capsule ?? imported.Capsule };
            }
            Put(imported);
            return imported;
        }
        catch (JsonException) { throw InvalidBackup(); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public static Companion? ReadCompanion(string path)
    {
        if (!File.Exists(path)) return null;
        return DecodeCompanion(ReadBounded(path, MaxRecordBytes + 128));
    }

    private static Companion DecodeCompanion(ReadOnlySpan<byte> bytes)
    {
        try
        {
            if (bytes.StartsWith(new byte[] { 0xEF, 0xBB, 0xBF })) bytes = bytes[3..];
            var sidecar = JsonSerializer.Deserialize<Companion>(bytes, WorkerClient.Json);
            if (sidecar is null || sidecar.Version != 2 || !ValidId(sidecar.JobId) || !ValidCapsule(sidecar.Capsule))
                throw new VeilmarkException("El archivo complementario .veilmark no es válido.");
            return sidecar;
        }
        catch (JsonException) { throw new VeilmarkException("El archivo complementario .veilmark no es válido."); }
    }

    private static Job RecoveryOnly(Job job) => job with { Anonymized = null, Restorations = null,
        SourcePath = null, SourceHash = null, Pending = null, ReviewGroups = null, Exclusions = null };

    private byte[] LoadMaster()
    {
        var path = Path.Combine(root, "master.dpapi");
        using var guard = LockVault();
        if (File.Exists(path))
        {
            var unwrapped = ProtectedData.Unprotect(ReadBounded(path, 16_384), Entropy, DataProtectionScope.CurrentUser);
            if (unwrapped.Length == 32) return unwrapped;
            CryptographicOperations.ZeroMemory(unwrapped);
            throw new VeilmarkException("No se pudo abrir la clave del historial de Windows.");
        }
        var value = RandomNumberGenerator.GetBytes(32);
        try
        {
            var wrapped = ProtectedData.Protect(value, Entropy, DataProtectionScope.CurrentUser);
            AtomicFile.Write(path, stream => stream.Write(wrapped), overwrite: false);
            return value;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(value);
            throw;
        }
    }

    private FileStream LockVault()
    {
        var path = Path.Combine(root, ".lock");
        for (var attempt = 0; attempt < 80; attempt++)
        {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException e) when ((e.HResult & 0xffff) is 32 or 33) { Thread.Sleep(25); }
        }
        throw new VeilmarkException("El historial está en uso desde otra ventana.");
    }

    private void TransformStage(Stream source, Stream target, string id, bool encrypt,
        CancellationToken cancel, Action<long, long>? report)
    {
        Span<byte> header = stackalloc byte[24];
        if (encrypt)
        {
            StageMagic.CopyTo(header);
            BinaryPrimitives.WriteInt64LittleEndian(header[8..], source.Length);
            RandomNumberGenerator.Fill(header[16..]);
            target.Write(header);
        }
        else
        {
            source.ReadExactly(header);
            if (!header[..8].SequenceEqual(StageMagic)) throw new CryptographicException();
        }
        var length = BinaryPrimitives.ReadInt64LittleEndian(header[8..]);
        if (length < 0 || length > ChunkSize * (long)uint.MaxValue)
            throw new CryptographicException();
        var chunks = Math.Max(1, (length + ChunkSize - 1) / ChunkSize);
        if (!encrypt && source.Length - source.Position != length + chunks * TagSize)
            throw new CryptographicException();

        Span<byte> nonce = stackalloc byte[12];
        header[16..].CopyTo(nonce);
        Span<byte> tag = stackalloc byte[TagSize];
        var aad = Aad("stage", id).Concat(header.ToArray()).ToArray();
        var clear = new byte[ChunkSize];
        var cipher = new byte[ChunkSize];
        var stageKey = HMACSHA256.HashData(master, Aad("stage-key", id));
        using var aes = new AesGcm(stageKey, TagSize);
        try
        {
            for (uint part = 0; part < chunks; part++)
            {
                cancel.ThrowIfCancellationRequested();
                int count = (int)Math.Min(ChunkSize, length - part * (long)ChunkSize);
                BinaryPrimitives.WriteUInt32BigEndian(nonce[8..], part);
                if (encrypt)
                {
                    source.ReadExactly(clear.AsSpan(0, count));
                    aes.Encrypt(nonce, clear.AsSpan(0, count), cipher.AsSpan(0, count), tag, aad);
                    target.Write(tag);
                    target.Write(cipher.AsSpan(0, count));
                }
                else
                {
                    source.ReadExactly(tag);
                    source.ReadExactly(cipher.AsSpan(0, count));
                    aes.Decrypt(nonce, cipher.AsSpan(0, count), tag, clear.AsSpan(0, count), aad);
                    target.Write(clear.AsSpan(0, count));
                }
                report?.Invoke(part * (long)ChunkSize + count, length);
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(clear);
            CryptographicOperations.ZeroMemory(stageKey);
        }
    }

    private static byte[] Encrypt(ReadOnlySpan<byte> clear, byte[] key, byte[] aad)
    {
        var encoded = new byte[clear.Length + 28];
        RandomNumberGenerator.Fill(encoded.AsSpan(0, 12));
        using var aes = new AesGcm(key, TagSize);
        aes.Encrypt(encoded.AsSpan(0, 12), clear, encoded.AsSpan(28), encoded.AsSpan(12, 16), aad);
        return encoded;
    }

    private static byte[] Decrypt(ReadOnlySpan<byte> encoded, byte[] key, byte[] aad)
    {
        if (encoded.Length < 28) throw new CryptographicException();
        var clear = new byte[encoded.Length - 28];
        using var aes = new AesGcm(key, TagSize);
        try
        {
            aes.Decrypt(encoded[..12], encoded[28..], encoded.Slice(12, 16), clear, aad);
            return clear;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(clear);
            throw;
        }
    }

    private static byte[] ReadBounded(string path, int limit)
    {
        using var stream = File.OpenRead(path);
        if (stream.Length > limit) throw new VeilmarkException("El archivo de recuperación excede el tamaño admitido.");
        var bytes = new byte[(int)stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    private static void Validate(Job job)
    {
        Span<byte> key = stackalloc byte[32];
        try
        {
            if (!ValidId(job.Id) || !Convert.TryFromBase64String(job.Key ?? "", key, out var length) || length != 32
                || (job.Capsule is not null && !ValidCapsule(job.Capsule))
                || (job.Anonymized is not null && !ValidId(job.Anonymized.StageId))
                || (job.Restorations is not null && job.Restorations.Any(output => !ValidId(output.StageId))))
                throw InvalidBackup();
        }
        finally { CryptographicOperations.ZeroMemory(key); }
    }

    private static Job ReadJob(ReadOnlySpan<byte> clear)
    {
        var job = JsonSerializer.Deserialize<Job>(clear, WorkerClient.Json) ?? throw InvalidBackup();
        Validate(job);
        return job;
    }

    private string RecordPath(string id) => Path.Combine(history, id + ".job");
    private string StagePath(string id) => ValidId(id)
        ? Path.Combine(stages, id + ".stage") : throw new VeilmarkException("La salida guardada es inválida.");
    private static byte[] Aad(string kind, string id) => Encoding.UTF8.GetBytes("Veilmark Native 2/" + kind + "/" + id);
    private static VeilmarkException InvalidBackup() => new("El registro de recuperación no es válido.");
    public void Dispose() => CryptographicOperations.ZeroMemory(master);
}

internal static class AtomicFile
{
    public static void Write(string path, Action<FileStream> writer, bool overwrite = true, Action<string>? publish = null)
    {
        var fullPath = Path.GetFullPath(path);
        var temp = Path.Combine(Path.GetDirectoryName(fullPath)!, ".veilmark-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                       128 * 1024, FileOptions.WriteThrough))
            {
                writer(stream);
                stream.Flush(flushToDisk: true);
            }
            if (publish is null) File.Move(temp, fullPath, overwrite);
            else publish(temp);
        }
        finally { TryDelete(temp); }
    }

    public static void TryDelete(string path)
    {
        try { File.Delete(path); }
        catch (IOException) {}
        catch (UnauthorizedAccessException) {}
    }
}
