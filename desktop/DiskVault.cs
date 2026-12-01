using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Veilmark.Desktop;

internal sealed class BridgeError(string name, string message) : Exception(message)
{
    public string ErrorName { get; } = name;
}

internal sealed class DiskVault(string root) : IDisposable
{
    public const int MaxEntryBytes = 32 * 1024 * 1024;
    public const int MaxKeyBytes = 768;
    private const int MaxIndexEntries = 65_536;
    private const int MaxMetadataBytes = 6144;
    private const int NonceBytes = 12;
    private const int TagBytes = 16;
    private static readonly byte[] Magic = "VMVAULT1"u8.ToArray();
    private static readonly byte[] VaultEntropy = "Veilmark Vault AES-GCM v1"u8.ToArray();
    private static readonly byte[] SigningEntropy = "Veilmark Desktop ECDSA v1"u8.ToArray();
    internal const string ContentAlgorithm = "SHA256-BLOCKS-4M-V1";
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly string directory = Path.GetFullPath(root);
    private readonly object gate = new();
    private byte[]? masterKey;

    internal sealed record Lookup(string? Value, string? Revision);
    private sealed record Metadata(string Key, string Revision);
    private sealed record OpenRecord(Metadata Metadata, string Slug);
    internal sealed record Signer(string Algorithm, string PublicKey, string KeyFingerprint);
    internal sealed record Signed(string Algorithm, string PublicKey, string KeyFingerprint, string Signature);
    internal sealed record Verification(bool Valid, bool LocalSigner, string KeyFingerprint);

    public object Status() => Exclusive(() => new
    {
        available = true,
        encrypted = true,
        path = directory,
        provider = "dpapi-aes-gcm",
        scope = "current-user",
        maxEntryBytes = MaxEntryBytes,
        maxMessageBytes = DesktopForm.MaxMessageCharacters,
        version = 1,
        publisher = Program.Publisher,
        appVersion = Program.Version,
        certificateThumbprint = Program.CertificateThumbprint,
    });

    public Lookup Get(string key) => Exclusive(() =>
    {
        var slug = KeySlug(key);
        using var stream = OpenForRead(RecordPath(slug));
        if (stream is null) return new Lookup(null, null);

        var record = ReadMetadata(stream, slug, key);
        var length = ReadLength(stream, MaxEntryBytes);
        if (stream.Length - stream.Position != length + NonceBytes + TagBytes) throw InvalidVault();
        var plain = ReadEncrypted(stream, length, DataAad(record));
        try
        {
            return new Lookup(Utf8.GetString(plain), record.Metadata.Revision);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plain);
        }
    });

    public string Put(string key, string value, bool requireRevision, string? expectedRevision, bool onlyIfMissing)
    {
        var slug = KeySlug(key);
        if (Utf8.GetByteCount(value) > MaxEntryBytes)
            throw new BridgeError("QuotaExceededError", "Este bloque supera el tamaño admitido por el almacenamiento local.");

        return Exclusive(() =>
        {
            var path = RecordPath(slug);
            if (requireRevision || onlyIfMissing)
            {
                using var current = OpenForRead(path);
                var prior = current is null ? null : ReadMetadata(current, slug, key).Metadata.Revision;
                if (onlyIfMissing && prior is not null)
                    throw new BridgeError("ConstraintError", "Ya hay un registro para esa clave.");
                if (requireRevision && !string.Equals(prior, expectedRevision, StringComparison.Ordinal))
                    throw new BridgeError("ConflictError", "Cambió el registro guardado. Volvé a cargarlo antes de editar.");
            }

            var revision = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
            var record = new OpenRecord(new Metadata(key, revision), slug);
            var metadata = JsonSerializer.SerializeToUtf8Bytes(record.Metadata, Json);
            var content = Utf8.GetBytes(value);
            try
            {
                AtomicWrite(path, stream =>
                {
                    stream.Write(Magic);
                    WriteLength(stream, metadata.Length);
                    WriteEncrypted(stream, metadata, MetadataAad(slug));
                    WriteLength(stream, content.Length);
                    WriteEncrypted(stream, content, DataAad(record));
                });
            }
            finally
            {
                CryptographicOperations.ZeroMemory(metadata);
                CryptographicOperations.ZeroMemory(content);
            }
            return revision;
        });
    }

    public bool Delete(string key, bool requireRevision, string? expectedRevision) => Exclusive(() =>
    {
        var slug = KeySlug(key);
        var path = RecordPath(slug);
        bool exists;
        using (var stream = OpenForRead(path))
        {
            exists = stream is not null;
            if (requireRevision)
            {
                var revision = stream is null ? null : ReadMetadata(stream, slug, key).Metadata.Revision;
                if (!string.Equals(revision, expectedRevision, StringComparison.Ordinal))
                    throw new BridgeError("ConflictError", "Cambió el registro guardado. Volvé a cargarlo antes de editar.");
            }
        }
        if (exists) File.Delete(path);
        return exists;
    });

    public string[] Keys(string prefix) => Exclusive(() =>
    {
        ValidateTextKey(prefix, emptyAllowed: true);
        var keys = new List<string>();
        foreach (var path in Directory.EnumerateFiles(directory, "*.vlt"))
        {
            var slug = Path.GetFileNameWithoutExtension(path);
            if (slug.Length != 64 || !slug.All(char.IsAsciiHexDigitLower)) continue;
            using var stream = OpenForRead(path);
            if (stream is null) continue;
            var key = ReadMetadata(stream, slug).Metadata.Key;
            if (!key.StartsWith(prefix, StringComparison.Ordinal)) continue;
            if (keys.Count >= MaxIndexEntries)
                throw new BridgeError("QuotaExceededError", "La lista de registros es demasiado grande. Usá un prefijo más específico.");
            keys.Add(key);
        }
        keys.Sort(StringComparer.Ordinal);
        return keys.ToArray();
    });

    public Signer SignatureInfo() => Exclusive(() =>
    {
        using var signer = OpenSigner(create: true)!;
        return DescribeSigner(signer.ExportSubjectPublicKeyInfo());
    });

    public Signed SignDigest(string algorithm, long bytes, string digest) => Exclusive(() =>
    {
        using var signer = OpenSigner(create: true)!;
        var info = DescribeSigner(signer.ExportSubjectPublicKeyInfo());
        var signature = signer.SignHash(BindDigest(algorithm, bytes, digest), DSASignatureFormat.Rfc3279DerSequence);
        return new Signed(info.Algorithm, info.PublicKey, info.KeyFingerprint, Convert.ToBase64String(signature));
    });

    public Verification VerifyDigest(string algorithm, long bytes, string digest, byte[] signature, byte[]? publicKey) => Exclusive(() =>
    {
        using var signer = ECDsa.Create();
        using var local = OpenSigner(create: false);
        var localKey = local?.ExportSubjectPublicKeyInfo();
        var supplied = publicKey ?? localKey;
        if (supplied is null)
            throw new BridgeError("NotFoundError", "Este perfil de Windows todavía no tiene una llave de firma local.");
        signer.ImportSubjectPublicKeyInfo(supplied, out var consumed);
        if (consumed != supplied.Length || signer.KeySize != 256 || signer.ExportParameters(false).Curve.Oid.Value != "1.2.840.10045.3.1.7")
            throw new BridgeError("DataError", "La llave pública no corresponde a una firma ECDSA P-256.");
        var valid = signer.VerifyHash(BindDigest(algorithm, bytes, digest), signature, DSASignatureFormat.Rfc3279DerSequence);
        return new Verification(valid, localKey is not null && CryptographicOperations.FixedTimeEquals(supplied, localKey),
            DescribeSigner(supplied).KeyFingerprint);
    });

    private static byte[] BindDigest(string algorithm, long bytes, string digest)
    {
        if (algorithm != ContentAlgorithm || bytes is < 0 or > 10_000_000_000L || digest.Length != 64 || !digest.All(char.IsAsciiHexDigit))
            throw new BridgeError("DataError", "La huella o el tamaño del archivo no son válidos.");
        var statement = algorithm + "\n" + bytes.ToString(CultureInfo.InvariantCulture) + "\n" + digest.ToLowerInvariant();
        return SHA256.HashData(Utf8.GetBytes(statement));
    }

    private static Signer DescribeSigner(byte[] publicKey) =>
        new("ECDSA-P256-SHA256", Convert.ToBase64String(publicKey), Convert.ToHexString(SHA256.HashData(publicKey)).ToLowerInvariant());

    private ECDsa? OpenSigner(bool create)
    {
        var path = Path.Combine(directory, "signer.dpapi");
        if (!create && !File.Exists(path)) return null;
        var pkcs8 = ReadOrCreateSecret(path, SigningEntropy, () =>
        {
            using var fresh = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            return fresh.ExportPkcs8PrivateKey();
        });
        try
        {
            var signer = ECDsa.Create();
            try
            {
                signer.ImportPkcs8PrivateKey(pkcs8, out var consumed);
                if (consumed != pkcs8.Length || signer.KeySize != 256) throw InvalidVault();
                return signer;
            }
            catch
            {
                signer.Dispose();
                throw;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pkcs8);
        }
    }

    private byte[] GetMasterKey()
    {
        if (masterKey is null)
        {
            var key = ReadOrCreateSecret(Path.Combine(directory, "master.dpapi"), VaultEntropy,
                () => RandomNumberGenerator.GetBytes(32));
            if (key.Length != 32)
            {
                CryptographicOperations.ZeroMemory(key);
                throw InvalidVault();
            }
            masterKey = key;
        }
        return masterKey;
    }

    private byte[] ReadOrCreateSecret(string path, byte[] entropy, Func<byte[]> create)
    {
        using var stream = OpenForRead(path);
        if (stream is not null)
        {
            if (stream.Length is <= 0 or > 16_384) throw InvalidVault();
            var bytes = new byte[(int)stream.Length];
            stream.ReadExactly(bytes);
            return ProtectedData.Unprotect(bytes, entropy, DataProtectionScope.CurrentUser);
        }

        var value = create();
        try
        {
            var wrapped = ProtectedData.Protect(value, entropy, DataProtectionScope.CurrentUser);
            AtomicWrite(path, target => target.Write(wrapped));
            return value;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(value);
            throw;
        }
    }

    private OpenRecord ReadMetadata(FileStream stream, string slug, string? expected = null)
    {
        Span<byte> magic = stackalloc byte[Magic.Length];
        stream.ReadExactly(magic);
        if (!magic.SequenceEqual(Magic)) throw InvalidVault();
        var length = ReadLength(stream, MaxMetadataBytes);
        var clear = ReadEncrypted(stream, length, MetadataAad(slug));
        try
        {
            var metadata = JsonSerializer.Deserialize<Metadata>(clear, Json) ?? throw InvalidVault();
            if (metadata.Key is null || metadata.Revision is null || metadata.Revision.Length != 32 ||
                !metadata.Revision.All(char.IsAsciiHexDigitLower) || !string.Equals(KeySlug(metadata.Key), slug, StringComparison.Ordinal) ||
                (expected is not null && !string.Equals(metadata.Key, expected, StringComparison.Ordinal)))
                throw InvalidVault();
            return new OpenRecord(metadata, slug);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(clear);
        }
    }

    private byte[] ReadEncrypted(FileStream stream, int length, byte[] aad)
    {
        Span<byte> nonce = stackalloc byte[NonceBytes];
        Span<byte> tag = stackalloc byte[TagBytes];
        var ciphertext = new byte[length];
        stream.ReadExactly(nonce);
        stream.ReadExactly(tag);
        stream.ReadExactly(ciphertext);
        var plaintext = new byte[length];
        using var cipher = new AesGcm(GetMasterKey(), TagBytes);
        try
        {
            cipher.Decrypt(nonce, ciphertext, tag, plaintext, aad);
            return plaintext;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(plaintext);
            throw;
        }
    }

    private void WriteEncrypted(FileStream stream, ReadOnlySpan<byte> plaintext, byte[] aad)
    {
        Span<byte> nonce = stackalloc byte[NonceBytes];
        Span<byte> tag = stackalloc byte[TagBytes];
        RandomNumberGenerator.Fill(nonce);
        var ciphertext = new byte[plaintext.Length];
        using var cipher = new AesGcm(GetMasterKey(), TagBytes);
        cipher.Encrypt(nonce, plaintext, ciphertext, tag, aad);
        stream.Write(nonce);
        stream.Write(tag);
        stream.Write(ciphertext);
    }

    private static byte[] MetadataAad(string slug) => Utf8.GetBytes("veilmark/vault/v1/header/" + slug);
    private static byte[] DataAad(OpenRecord record) => Utf8.GetBytes("veilmark/vault/v1/data/" + record.Slug + "/" + record.Metadata.Revision);

    private string RecordPath(string slug) => Path.Combine(directory, slug + ".vlt");
    private static string KeySlug(string key)
    {
        ValidateTextKey(key, emptyAllowed: false);
        return Convert.ToHexString(SHA256.HashData(Utf8.GetBytes(key))).ToLowerInvariant();
    }

    private static void ValidateTextKey(string key, bool emptyAllowed)
    {
        if ((!emptyAllowed && key.Length == 0) || key.Any(char.IsControl) || Utf8.GetByteCount(key) > MaxKeyBytes)
            throw new BridgeError("DataError", "La clave de almacenamiento no es válida.");
    }

    private static int ReadLength(Stream stream, int bound)
    {
        Span<byte> bytes = stackalloc byte[sizeof(int)];
        stream.ReadExactly(bytes);
        var result = BinaryPrimitives.ReadInt32LittleEndian(bytes);
        if (result < 0 || result > bound) throw InvalidVault();
        return result;
    }

    private static void WriteLength(Stream stream, int value)
    {
        Span<byte> bytes = stackalloc byte[sizeof(int)];
        BinaryPrimitives.WriteInt32LittleEndian(bytes, value);
        stream.Write(bytes);
    }

    private static FileStream? OpenForRead(string path)
    {
        try { return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read); }
        catch (FileNotFoundException) { return null; }
    }

    private static void AtomicWrite(string path, Action<FileStream> writer)
    {
        var temporary = Path.Combine(Path.GetDirectoryName(path)!, "." + Guid.NewGuid().ToString("N") + ".pending");
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65_536, FileOptions.WriteThrough))
            {
                writer(stream);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, path, overwrite: true);
        }
        finally
        {
            try { File.Delete(temporary); }
            catch (IOException) {}
            catch (UnauthorizedAccessException) {}
        }
    }

    private T Exclusive<T>(Func<T> action)
    {
        lock (gate)
        {
            Directory.CreateDirectory(directory);
            using var processLock = AcquireFileLock(Path.Combine(directory, ".lock"));
            return action();
        }
    }

    private static FileStream AcquireFileLock(string path)
    {
        for (var attempt = 0; attempt < 100; attempt++)
        {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException error) when ((error.HResult & 0xffff) is 32 or 33) { Thread.Sleep(25); }
        }
        throw new BridgeError("InvalidStateError", "El almacenamiento está en uso desde otra ventana.");
    }

    private static BridgeError InvalidVault() => new("DataError", "El almacenamiento cifrado está incompleto o dañado.");

    public void Dispose()
    {
        lock (gate)
        {
            if (masterKey is not null) CryptographicOperations.ZeroMemory(masterKey);
            masterKey = null;
        }
    }
}
