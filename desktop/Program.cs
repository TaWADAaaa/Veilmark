using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace Veilmark.Desktop;

internal static class Program
{
    internal const string Publisher = "Taboada";
    internal static readonly string Version = Assembly.GetExecutingAssembly().GetName().Version?.ToString(3) ?? "1.0.0";
    private static readonly Lazy<string?> Thumbprint = new(ReadCertificateThumbprint);
    internal static string? CertificateThumbprint => Thumbprint.Value;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--self-test"]) return TestStorage();
        ApplicationConfiguration.Initialize();
        using var app = new DesktopForm(Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Veilmark"));
        Application.Run(app);
        return 0;
    }

    private static string? ReadCertificateThumbprint()
    {
        if (Environment.ProcessPath is not { } path) return null;
        try
        {
#pragma warning disable SYSLIB0057
            using var certificate = X509Certificate.CreateFromSignedFile(path);
#pragma warning restore SYSLIB0057
            return certificate.GetCertHashString(HashAlgorithmName.SHA256);
        }
        catch (CryptographicException) { return null; }
        catch (IOException) { return null; }
    }

    private static int TestStorage()
    {
        var directory = Path.Combine(Path.GetTempPath(), "VeilmarkSelfTest-" + Guid.NewGuid().ToString("N"));
        var privateValue = "Sólo material sintético — " + Guid.NewGuid().ToString("N");
        const string key = "records/jobs/synthetic-account-test";
        try
        {
            string revision;
            using (var first = new DiskVault(directory))
            {
                if (first.Get(key).Value is not null) return 2;
                revision = first.Put(key, privateValue, requireRevision: false, null, onlyIfMissing: true);
                if (first.Get(key) != new DiskVault.Lookup(privateValue, revision)) return 3;
                if (first.Keys("records/jobs/") is not [key] || first.Keys("blobs/").Length != 0) return 4;
                try { first.Put(key, "inadmisible", false, null, true); return 5; }
                catch (BridgeError error) when (error.ErrorName == "ConstraintError") {}
                try { first.Put(key, "inadmisible", true, null, false); return 6; }
                catch (BridgeError error) when (error.ErrorName == "ConflictError") {}
            }
            using (var second = new DiskVault(directory))
            {
                if (second.Get(key) != new DiskVault.Lookup(privateValue, revision)) return 7;
                foreach (var file in Directory.EnumerateFiles(directory))
                {
                    var content = File.ReadAllBytes(file);
                    if (content.AsSpan().IndexOf(Encoding.UTF8.GetBytes(privateValue)) >= 0 ||
                        content.AsSpan().IndexOf(Encoding.UTF8.GetBytes(key)) >= 0) return 8;
                }
                var next = second.Put(key, "valor de prueba actualizado", true, revision, false);
                if (next == revision || second.Get(key).Revision != next) return 9;
                var encryptedFile = Directory.EnumerateFiles(directory, "*.vlt").Single();
                var original = File.ReadAllBytes(encryptedFile);
                var altered = original.ToArray();
                altered[^1] ^= 1;
                File.WriteAllBytes(encryptedFile, altered);
                try { second.Get(key); return 12; }
                catch (CryptographicException) {}
                finally { File.WriteAllBytes(encryptedFile, original); }
                if (!second.Delete(key, true, next) || second.Get(key).Value is not null) return 10;

                var digest = Convert.ToHexString(SHA256.HashData("Contenido sintético"u8)).ToLowerInvariant();
                var signed = second.SignDigest(DiskVault.ContentAlgorithm, 123, digest);
                var signature = Convert.FromBase64String(signed.Signature);
                var publicKey = Convert.FromBase64String(signed.PublicKey);
                var verification = second.VerifyDigest(DiskVault.ContentAlgorithm, 123, digest, signature, publicKey);
                if (!verification.Valid || !verification.LocalSigner || verification.KeyFingerprint != signed.KeyFingerprint ||
                    second.VerifyDigest(DiskVault.ContentAlgorithm, 124, digest, signature, publicKey).Valid) return 11;
            }
            return 0;
        }
        catch (Exception) { return 1; }
        finally
        {
            // This directory was generated exclusively for this invocation.
            try { if (Directory.Exists(directory)) Directory.Delete(directory, recursive: true); }
            catch (IOException) {}
            catch (UnauthorizedAccessException) {}
        }
    }
}
