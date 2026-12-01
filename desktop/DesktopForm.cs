using System.Security.Cryptography;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Veilmark.Desktop;

internal sealed class DesktopForm : Form
{
    internal const int MaxMessageCharacters = 64 * 1024 * 1024;
    private const string LocalHost = "appassets.veilmark.local";
    private const string PageUrl = "https://" + LocalHost + "/Veilmark.html";
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly string applicationData;
    private readonly DiskVault vault;
    private readonly WebView2 browser;
    private readonly SemaphoreSlim requestSlots = new(4, 4);
    private readonly string nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
    private CoreWebView2? web;

    public DesktopForm(string applicationData)
    {
        this.applicationData = applicationData;
        vault = new DiskVault(Path.Combine(applicationData, "Vault"));
        Text = "Veilmark";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1050, 768);
        MinimumSize = new Size(640, 520);
        BackColor = Color.FromArgb(247, 247, 245);
        Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath ?? Application.ExecutablePath);
        browser = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor, Visible = false };
        var waiting = new Label
        {
            Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "Abriendo Veilmark…",
            Font = new Font(Font.FontFamily, 13), ForeColor = Color.FromArgb(46, 46, 46),
        };
        Controls.Add(browser);
        Controls.Add(waiting);
        Shown += async (_, _) =>
        {
            try
            {
                await Initialize();
                waiting.Dispose();
                browser.Visible = true;
                browser.BringToFront();
            }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                var issue = error is WebView2RuntimeNotFoundException
                    ? "Esta PC necesita Microsoft Edge WebView2 Runtime para abrir Veilmark."
                    : error is FileNotFoundException
                        ? "Falta un archivo de Veilmark. Volvé a ejecutar el instalador para repararlo."
                        : "No se pudo abrir Veilmark. Revisá que Microsoft Edge WebView2 Runtime y el almacenamiento local de Windows estén disponibles.";
                waiting.Text = issue;
                MessageBox.Show(this, issue, "Veilmark", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        };
    }

    private async Task Initialize()
    {
        var assets = Path.Combine(AppContext.BaseDirectory, "assets");
        if (!File.Exists(Path.Combine(assets, "Veilmark.html"))) throw new FileNotFoundException();
        Directory.CreateDirectory(applicationData);
        var options = new CoreWebView2EnvironmentOptions(
            "--disable-background-networking --disable-sync --no-pings --disable-background-mode " +
            "--proxy-server=http://127.0.0.1:1 --proxy-bypass-list=<-loopback> " +
            "--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE " + LocalHost + "\"");
        var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(applicationData, "WebViewProfile"), options);
        await browser.EnsureCoreWebView2Async(environment);
        var core = browser.CoreWebView2;
        web = core;
        core.SetVirtualHostNameToFolderMapping(LocalHost, assets, CoreWebView2HostResourceAccessKind.Deny);
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.NavigationStarting += (_, eventArgs) => eventArgs.Cancel = !IsPage(eventArgs.Uri);
        core.FrameNavigationStarting += (_, eventArgs) => eventArgs.Cancel = true;
        core.NewWindowRequested += (_, eventArgs) => eventArgs.Handled = true;
        core.PermissionRequested += (_, eventArgs) =>
        {
            eventArgs.SavesInProfile = false;
            var selectedFile = eventArgs.PermissionKind == CoreWebView2PermissionKind.FileReadWrite &&
                IsPage(core.Source) && Uri.TryCreate(eventArgs.Uri, UriKind.Absolute, out var origin) && IsMapped(origin);
            eventArgs.State = selectedFile ? CoreWebView2PermissionState.Default : CoreWebView2PermissionState.Deny;
        };
        core.BasicAuthenticationRequested += (_, eventArgs) => eventArgs.Cancel = true;
        core.LaunchingExternalUriScheme += (_, eventArgs) => eventArgs.Cancel = true;
        core.ServerCertificateErrorDetected += (_, eventArgs) => eventArgs.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, eventArgs) =>
        {
            if (IsLocalResource(eventArgs.Request.Uri)) return;
            eventArgs.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "Cache-Control: no-store\r\n");
        };
        core.WebMessageReceived += Receive;
        var nonceLiteral = JsonSerializer.Serialize(nonce, Wire);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(
            "if(window.top===window && location.origin==='https://" + LocalHost + "' && location.pathname==='/Veilmark.html')" +
            "{Object.defineProperty(window,'VeilmarkDesktop',{value:Object.freeze({version:1,nonce:" + nonceLiteral +
            "}),configurable:false,writable:false});}");
        core.Navigate(PageUrl);
    }

    private static bool IsMapped(Uri uri) =>
        uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort && uri.UserInfo.Length == 0 &&
        string.Equals(uri.IdnHost, LocalHost, StringComparison.Ordinal);

    private static bool IsPage(string text) => Uri.TryCreate(text, UriKind.Absolute, out var uri) && IsMapped(uri) &&
        uri.AbsolutePath == "/Veilmark.html" && uri.Query.Length == 0;

    private static bool IsLocalResource(string text)
    {
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri)) return false;
        return (IsMapped(uri) && uri.AbsolutePath == "/Veilmark.html" && uri.Query.Length == 0) ||
            uri.Scheme is "blob" or "data" || text == "about:blank";
    }

    private async void Receive(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (web is null || IsDisposed || !IsPage(args.Source) || !IsPage(web.Source)) return;
        var message = args.WebMessageAsJson;
        if (message.Length > MaxMessageCharacters) return;
        JsonElement id = default;
        try
        {
            using var document = JsonDocument.Parse(message, new JsonDocumentOptions { MaxDepth = 12 });
            var request = document.RootElement;
            if (request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("id", out id) || !ValidId(id) ||
                !request.TryGetProperty("nonce", out var supplied) || supplied.ValueKind != JsonValueKind.String ||
                !string.Equals(supplied.GetString(), nonce, StringComparison.Ordinal)) return;
            id = id.Clone();
            var type = ReadString(request, "type", 64);
            request.TryGetProperty("payload", out var payload);
            if (!requestSlots.Wait(0))
            {
                SendError(id, "BusyError", "El almacenamiento está ocupado. Volvé a probar en un momento.");
                return;
            }
            try
            {
                var result = await Task.Run(() => Dispatch(type, payload));
                Send(new { id, ok = true, result }, id);
            }
            finally { requestSlots.Release(); }
        }
        catch (BridgeError error) { SendError(id, error.ErrorName, error.Message); }
        catch (UnauthorizedAccessException) { SendError(id, "SecurityError", "Windows no permitió acceder al almacenamiento de Veilmark."); }
        catch (CryptographicException) { SendError(id, "DataError", "Windows no pudo verificar o abrir los datos cifrados."); }
        catch (IOException) { SendError(id, "OperationError", "No se pudo leer o guardar este bloque. Revisá el espacio disponible y el acceso a la carpeta local."); }
        catch (Exception error) when (error is JsonException or FormatException or ArgumentException or InvalidOperationException)
        {
            SendError(id, "DataError", "La solicitud de la aplicación no es válida.");
        }
    }

    private object Dispatch(string type, JsonElement payload)
    {
        if (payload.ValueKind is not JsonValueKind.Object and not JsonValueKind.Undefined and not JsonValueKind.Null)
            throw new BridgeError("DataError", "La solicitud de la aplicación no es válida.");
        switch (type)
        {
            case "storage.status":
            case "storageStatus":
                return vault.Status();
            case "disk.get":
                return vault.Get(ReadString(payload,"key",DiskVault.MaxKeyBytes));
            case "disk.put":
            case "disk.compareExchange":
                var key = ReadString(payload, "key", DiskVault.MaxKeyBytes);
                var value = ReadString(payload, "value", DiskVault.MaxEntryBytes);
                var expected = ReadRevision(payload);
                if (type == "disk.compareExchange" && !expected.Provided)
                    throw new BridgeError("DataError", "Falta la revisión esperada del registro.");
                var add = payload.TryGetProperty("onlyIfMissing", out var onlyIfMissing) && onlyIfMissing.ValueKind == JsonValueKind.True;
                var revision = vault.Put(key, value, expected.Provided, expected.Value, add);
                return new { revision };
            case "disk.delete":
                var prior = ReadRevision(payload);
                return new { deleted = vault.Delete(ReadString(payload,"key",DiskVault.MaxKeyBytes), prior.Provided, prior.Value) };
            case "disk.keys":
                return vault.Keys(ReadString(payload, "prefix", DiskVault.MaxKeyBytes));
            case "integrity.signature":
            case "signature":
                return vault.SignatureInfo();
            case "integrity.signDigest":
            case "signDigest":
                return vault.SignDigest(ReadAlgorithm(payload), ReadByteCount(payload), ReadString(payload,"digest",64));
            case "integrity.verifyDigest":
            case "verifyDigest":
                var publicKey = payload.TryGetProperty("publicKey",out _) ? ReadBase64(payload,"publicKey",256) : null;
                return vault.VerifyDigest(ReadAlgorithm(payload), ReadByteCount(payload), ReadString(payload,"digest",64),
                    ReadBase64(payload,"signature",128), publicKey);
            default:
                throw new BridgeError("NotSupportedError", "La operación local solicitada no está disponible.");
        }
    }

    private static bool ValidId(JsonElement id) => id.ValueKind switch
    {
        JsonValueKind.String => id.GetString() is { Length: > 0 and <= 128 } && !id.GetString()!.Any(char.IsControl),
        JsonValueKind.Number => id.TryGetInt64(out var number) && number is >= 0 and <= 9_007_199_254_740_991L,
        _ => false,
    };

    private static string ReadString(JsonElement obj, string name, int max)
    {
        if (obj.ValueKind != JsonValueKind.Object || !obj.TryGetProperty(name,out var item) || item.ValueKind != JsonValueKind.String ||
            item.GetString() is not { } value || value.Length > max)
            throw new BridgeError("DataError", "Falta un campo válido de la solicitud.");
        return value;
    }

    private static (bool Provided, string? Value) ReadRevision(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object || !payload.TryGetProperty("expectedRevision",out var value)) return (false,null);
        if (value.ValueKind == JsonValueKind.Null) return (true,null);
        if (value.ValueKind == JsonValueKind.String && value.GetString() is { Length: 32 } revision && revision.All(char.IsAsciiHexDigitLower))
            return (true,revision);
        throw new BridgeError("DataError", "No se reconoce la revisión del registro.");
    }

    private static string ReadAlgorithm(JsonElement payload)
    {
        if (payload.ValueKind == JsonValueKind.Object && payload.TryGetProperty("hashAlgorithm",out _)) return ReadString(payload,"hashAlgorithm",64);
        return ReadString(payload,"algorithm",64);
    }

    private static long ReadByteCount(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object || !payload.TryGetProperty("bytes",out var field) ||
            field.ValueKind != JsonValueKind.Number || !field.TryGetInt64(out var bytes))
            throw new BridgeError("DataError", "El tamaño indicado de la huella no es válido.");
        return bytes;
    }

    private static byte[] ReadBase64(JsonElement payload, string field, int max)
    {
        var value = ReadString(payload,field,((max+2)/3)*4);
        var decoded = Convert.FromBase64String(value);
        if (decoded.Length == 0 || decoded.Length > max)
            throw new BridgeError("DataError", "La firma o llave pública recibida está incompleta.");
        return decoded;
    }

    private void SendError(JsonElement id, string name, string message)
    {
        if (id.ValueKind == JsonValueKind.Undefined) return;
        Send(new { id, ok = false, error = new { name, message } }, id);
    }

    private void Send(object response, JsonElement id)
    {
        if (IsDisposed || web is null || !IsPage(web.Source)) return;
        var json = JsonSerializer.Serialize(response,Wire);
        if (json.Length > MaxMessageCharacters)
            json = JsonSerializer.Serialize(new { id, ok = false, error = new { name = "QuotaExceededError",
                message = "La respuesta supera el tamaño admitido por el almacenamiento local." } },Wire);
        web.PostWebMessageAsJson(json);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (web is not null) web.WebMessageReceived -= Receive;
            vault.Dispose();
        }
        base.Dispose(disposing);
    }
}
