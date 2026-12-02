using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;

namespace Veilmark.Native;

internal sealed class VeilmarkException(string message) : Exception(message);

internal sealed record WorkerStatus(int Progress, string Phase);

internal sealed class WorkerClient(string? packageRoot = null)
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };

    private readonly string root = Path.GetFullPath(packageRoot ?? AppContext.BaseDirectory);
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private const int MaxEventChars = 48 * 1024 * 1024;

    public async Task<JsonElement> RunAsync(
        object request,
        IProgress<WorkerStatus>? progress,
        CancellationToken cancel = default)
    {
        var python = Path.Combine(root, "engine", "python", "python.exe");
        var script = Path.Combine(root, "worker", "worker.py");
        if (!File.Exists(python) || !File.Exists(script))
            throw new VeilmarkException("Falta el motor local de Veilmark. Volvé a instalar la aplicación completa.");

        using var process = new Process
        {
            StartInfo = new ProcessStartInfo(python)
            {
                WorkingDirectory = root,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = Utf8,
                StandardOutputEncoding = Utf8,
                StandardErrorEncoding = Utf8
            }
        };
        process.StartInfo.ArgumentList.Add("-I");
        process.StartInfo.ArgumentList.Add(script);
        cancel.ThrowIfCancellationRequested();
        process.Start();
        using var registration = cancel.Register(() => Stop(process));
        var errorDrain = process.StandardError.BaseStream.CopyToAsync(Stream.Null, cancel);
        try
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(request, Json);
            try
            {
                await process.StandardInput.BaseStream.WriteAsync(bytes, cancel);
                await process.StandardInput.BaseStream.WriteAsync(new byte[] { (byte)'\n' }, cancel);
            }
            finally
            {
                System.Security.Cryptography.CryptographicOperations.ZeroMemory(bytes);
                process.StandardInput.Close();
            }

            JsonElement? result = null;
            string? error = null;
            while (await process.StandardOutput.ReadLineAsync(cancel) is { } line)
            {
                if (line.Length > MaxEventChars)
                    throw new VeilmarkException("La respuesta del motor supera el tamaño admitido.");
                using var message = JsonDocument.Parse(line);
                var payload = message.RootElement;
                switch (payload.String("event"))
                {
                    case "progress":
                        progress?.Report(new WorkerStatus(Math.Clamp(payload.Int("progress"), 0, 100),
                            payload.String("phase") ?? "Procesando…"));
                        break;
                    case "result":
                        result = payload.Clone();
                        break;
                    case "error":
                        error = payload.String("message");
                        break;
                }
            }

            await process.WaitForExitAsync(cancel);
            await errorDrain;
            if (error is not null) throw new VeilmarkException(error);
            if (process.ExitCode != 0 || result is null || result.Value.IsFalse("ok"))
                throw new VeilmarkException("El motor no pudo terminar la operación.");
            return result.Value;
        }
        finally
        {
            Stop(process);
            await process.WaitForExitAsync(CancellationToken.None);
            try { await errorDrain; }
            catch (OperationCanceledException) {}
        }
    }

    private static void Stop(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) {}
        catch (System.ComponentModel.Win32Exception) {}
    }
}

internal static class WorkerJson
{
    public static string? String(this JsonElement value, string key) =>
        value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.String ? item.GetString() : null;

    public static int Int(this JsonElement value, string key) =>
        value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out var count) ? count : 0;

    public static bool IsTrue(this JsonElement value, string key) =>
        value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.True;

    public static bool IsFalse(this JsonElement value, string key) =>
        value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.False;

    public static IEnumerable<JsonElement> Items(this JsonElement value, string key) =>
        value.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.Array
            ? item.EnumerateArray()
            : [];
}
