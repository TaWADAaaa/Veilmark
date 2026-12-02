# Instalador de Veilmark 2

El MSI instala Veilmark para la cuenta actual en `%LOCALAPPDATA%\Programs\Veilmark` y agrega accesos directos al Escritorio y al menú Inicio. La interfaz WPF y los motores de documentos se distribuyen en el mismo paquete. La instalación y el procesamiento de archivos funcionan sin conexión.

Para compilar, usá PowerShell 7, el SDK de .NET 10 y los motores preparados en `engine\`. Podés indicar otra carpeta de motores con `-EngineDir` y otro SDK con `-Dotnet`.

```powershell
.\scripts\Build-Native.ps1
.\installer\Verify-Payload.ps1 -Path .\installer\artifacts\Veilmark-2.0.0-win-x64.msi -PublishDir .\build\publish
```

`-StageOnly` publica la aplicación y los motores en `build\publish` sin producir un MSI. El paquete estándar conserva los diccionarios de LibreOffice en inglés y español. Pasá `-FullLibreOffice` para incluir los demás idiomas al armar un paquete local.

En la primera compilación, el instalador descarga WiX 3.14.1 y verifica su SHA-256 antes de extraerlo. Con `-WixToolsDir` podés usar una extracción verificada existente. El verificador abre las tablas del MSI y compara por SHA-256 cada archivo extraído con la publicación. [WiX 3.14.1](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)

El código de actualización `359b524b-13b4-49ea-924e-9d3f56483415` permite reemplazar la edición anterior desde la misma cuenta de Windows. El autor y editor declarados son Taboada. [Reportar un problema](https://github.com/TaWADAaaa/Veilmark/issues)

La compilación local genera un MSI sin firma Authenticode. Se puede abrir desde el Explorador o instalar con `msiexec /i Veilmark-2.0.0-win-x64.msi`. Para mostrar sólo el progreso, agregá `/passive`.
