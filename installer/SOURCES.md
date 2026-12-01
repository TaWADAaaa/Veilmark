# Compilar el MSI de Veilmark

El MSI x64 instala Veilmark para la cuenta actual en `%LOCALAPPDATA%\Programs\Veilmark`. Crea accesos directos en el Escritorio y el menú Inicio. La instalación no incluye un instalador de dependencias y la desinstalación sólo quita los componentes registrados por el MSI y sus carpetas vacías.

Windows necesita el entorno Microsoft Edge WebView2 Evergreen para ejecutar Veilmark. Si falta, el programa muestra cómo obtenerlo. El MSI puede guardarse y ejecutarse sin conexión cuando el entorno ya está disponible. [Distribución de WebView2 Evergreen](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

Usá PowerShell 7 desde la raíz del repositorio. Seguí los pasos del README para compilar la interfaz y publicar el proyecto de escritorio en `build/publish`. El instalador toma el icono de `assets/Veilmark.ico` y la compilación deja el MSI en `installer/artifacts` de forma predeterminada.

```powershell
.\installer\Build.ps1 -Version 1.0.0
.\installer\Verify-Payload.ps1 -Path .\installer\artifacts\Veilmark-1.0.0-win-x64.msi -PublishDir .\build\publish
```

En la primera compilación, `Build.ps1` descarga WiX 3.14.1 mediante `Fetch-Tools.ps1` y comprueba la huella SHA-256 fijada antes de extraerlo. WiX se usa sólo en la compilación y no forma parte del instalador. `Verify-Payload.ps1` verifica las propiedades del MSI y compara los archivos extraídos con la publicación de escritorio sin instalar el programa en el perfil. [WiX 3.14.1](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)

El código de actualización de producción es `359b524b-13b4-49ea-924e-9d3f56483415`. Incrementá uno de los tres números de la versión del MSI para publicar una actualización. El editor y autor del producto es Taboada. [Contacto y errores](https://github.com/TaWADAaaa/Veilmark/issues)

La compilación local deja el MSI sin firma de Authenticode. El nombre del editor en las propiedades del producto es un dato descriptivo de Windows Installer. La incorporación del proyecto al proceso de firma pública de SignPath Foundation está pendiente. [SignPath Foundation](https://signpath.org/)

Para instalar mediante consola con la cuenta actual, usá `msiexec /i Veilmark-1.0.0-win-x64.msi`. También podés abrir el MSI desde el Explorador.
