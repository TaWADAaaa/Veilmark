# Veilmark Native 2.0

Aplicación nativa de Windows para preparar documentos para traducción y restaurar sus datos personales. Autor y editor: **Taboada**.

La ventana está construida con WPF. Los archivos se procesan con motores locales de PDF, OCR y documentos. Esta edición no usa HTML, WebView2 ni un navegador oculto. Los motores necesarios se incluyen con la aplicación.

## Instalar

Descargá `Instalar-Veilmark.cmd` desde la versión publicada y ejecutalo. Descarga el MSI de esa versión desde GitHub, comprueba su hash y la firma de integridad del manifiesto y abre Windows Installer. Instala para el usuario actual. También se ofrece el MSI directo y un ZIP portátil.

Windows puede mostrar avisos de archivo descargado o reputación. La firma propia incluida verifica la integridad con la clave pública de Taboada; no es una identidad de editor certificada por una autoridad pública. El instalador no agrega certificados a almacenes de confianza, no modifica SmartScreen, Defender ni las políticas de ejecución y no quita las marcas de origen. No se garantiza una instalación sin advertencias.

## Usar

Abrí el original y revisá el resultado. `Guardar como` usa el diálogo de Windows; `Abrir archivo` y `Mostrar carpeta` se habilitan después de guardar. Traducí el documento conservando las etiquetas como `[NOMBRE 01]`, incluidas sus repeticiones. Abrí la traducción en Restaurar.

El mapa cifrado se incrusta donde el formato admite un portador seguro, entre ellos PDF, DOC, DOCX y otros documentos de Office. La clave de descifrado permanece protegida para el usuario de Windows. Los formatos que no permiten metadatos portátiles usan un archivo público complementario `documento.ext.veilmark`. Esos dos archivos deben conservarse juntos. Un conversor o una IA puede quitar metadatos: el cifrado detecta alteraciones, pero no impide que otro programa elimine la cápsula. El historial local y el respaldo privado permiten recuperar el mapa.

El historial y las salidas preparadas se guardan cifrados para el usuario actual. Al retomar un trabajo interrumpido, el motor comienza de nuevo desde el original; el porcentaje parcial no es un checkpoint. El respaldo `.veilmark-private` contiene claves de recuperación: guardalo aparte y no lo envíes a la IA.

Las referencias ambiguas u omitidas se informan y se puede guardar el resultado parcial. `Corregir detecciones` permite excluir datos del reemplazo. La corrección de contenido que el detector no encontró puede hacerse revisando el documento antes de compartirlo.

## Formatos y alcance

El registro enumera 108 extensiones comprobadas con muestras sintéticas. PDF conserva la apariencia renderizada de la página y elimina las zonas protegidas antes de exportar. Los escaneos necesitan revisar el OCR. Los documentos clásicos pasan por LibreOffice y pueden cambiar algunos estilos.

El modo por bloques admite TXT, Markdown, LOG, CSV y TSV UTF-8 con un límite configurado de 10 GB, 4 MiB por registro y un mapa de recuperación acotado. La regresión de archivos grandes se ejecutó con aproximadamente 12,4 MB. Los límites de PDF, paquetes Office, imágenes y documentos clásicos dependen de sus lectores. Estas pruebas no certifican todas las variantes posibles de un formato ni la detección de todos los datos personales.

## Compilar desde el código

Para desarrollar: Windows x64, PowerShell 7, .NET SDK 10.0.404 y Python con pip. Desde esta carpeta:

```powershell
./scripts/Fetch-Engines.ps1
./scripts/Build-Native.ps1
```

Los motores se descargan de sus distribuidores y se comprueban por SHA-256. Las dependencias Python tienen versiones y hashes de ruedas fijados en `requirements.lock`. La extracción de LibreOffice sólo lee su MSI: no ejecuta sus acciones de instalación. El proceso de compilación no genera ni incorpora claves privadas de publicación.

Para ejecutar las regresiones desde esta carpeta, extraé las muestras sintéticas:

```powershell
Expand-Archive ./fixtures.zip ./fixtures
./engine/python/python.exe -I ./worker/test_worker.py
./engine/python/python.exe -I ./worker/test_formats_native.py
./engine/python/python.exe -I ./worker/test_formats_fidelity.py
./engine/python/python.exe -I ./worker/test_formats_matrix.py
./scripts/Test-Bootstrap.ps1
```

El workflow público comprueba la estructura del MSI y todos sus archivos por SHA-256. La validación ICE completa no se da por aprobada en esta entrega: la corrida local se detuvo tras superar once minutos. Las pruebas manuales de ventanas y diálogos quedaron pendientes después de detenerse la automatización con Escape.

## Licencia

Esta edición combinada se distribuye bajo **GNU AGPL v3 o posterior** por su motor PyMuPDF/MuPDF. El detector procedente de Veilmark 1.x conserva su licencia MIT. La versión 1.x publicada anteriormente mantiene sus términos. Las bibliotecas conservan sus avisos originales; ver `LICENSE` y `THIRD-PARTY-NOTICES.txt`.
