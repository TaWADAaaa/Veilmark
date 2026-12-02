# Veilmark

Aplicación nativa de Windows para proteger datos personales antes de traducir un documento y restaurarlos después. Autor y editor: **Taboada**.

## Descargar

**[Veilmark 2.0 para Windows x64](https://github.com/TaWADAaaa/Veilmark/releases/tag/v2.0.0)** · [Instalar-Veilmark.cmd](https://github.com/TaWADAaaa/Veilmark/releases/download/v2.0.0/Instalar-Veilmark.cmd) · [MSI directo](https://github.com/TaWADAaaa/Veilmark/releases/download/v2.0.0/Veilmark-2.0.0-x64.msi)

El archivo de instalación descarga esta versión desde GitHub, comprueba su SHA-256 y la firma de integridad del manifiesto y abre Windows Installer. También se ofrece un ZIP portátil. Los motores PDF, OCR y Office vienen incluidos y procesan los documentos localmente.

La edición 2.0 utiliza **WPF y motores locales**, con diálogos reales de Windows para abrir y guardar. No necesita instalar Python, Node, LibreOffice ni .NET por separado.

## Usar

Abrí el original, revisá las detecciones y elegí **Guardar como**. Traducí la copia conservando etiquetas como `[NOMBRE 01]`, incluidas sus repeticiones. Abrí la traducción en **Restaurar**. Si falta una referencia, el resultado parcial se puede guardar para corregirlo manualmente.

El mapa cifrado viaja en los formatos compatibles. En los demás, se guarda un complemento público `.veilmark`: conservá ambos archivos juntos. La clave privada permanece protegida para tu usuario de Windows. El respaldo `.veilmark-private` permite recuperar el trabajo en otro equipo; guardalo aparte y no lo compartas con la IA. Una conversión puede eliminar metadatos, por lo que conservar el historial o el respaldo sigue siendo necesario.

## Alcance comprobado

108 extensiones tienen una prueba de extracción, reemplazo y restauración con datos ficticios. Hay pruebas adicionales de PDF escaneado y mixto, repeticiones, Unicode, celdas numéricas, documentos clásicos, cápsulas alteradas, claves incorrectas, referencias faltantes y recuperación del historial. Las pruebas y muestras se incluyen en [native](native/README.md).

Los documentos clásicos pueden cambiar algunos estilos al convertirse con LibreOffice. El OCR y las detecciones requieren revisión. El límite configurado de 10 GB corresponde al modo por bloques de texto UTF-8; la prueba grande ejecutada fue de aproximadamente 12,4 MB. Los demás formatos tienen límites propios. Ninguna prueba garantiza detectar todos los datos ni cubrir todas las variantes de un formato.

## Firma y seguridad

La firma propia **RSA-3072/SHA-256** permite comprobar la integridad de los archivos publicados con la clave pública de Taboada. Es una firma separada del manifiesto, **no una firma Authenticode de editor certificado**. Windows puede mostrar avisos de descarga o reputación. No se instalan certificados de confianza ni se modifican SmartScreen, Defender o políticas de ejecución.

Los documentos reales, respaldos privados y claves de firma están excluidos del repositorio. Las muestras publicadas contienen datos inventados. Ver [privacidad](PRIVACY.md) y [reporte de seguridad](SECURITY.md).

## Código y licencia

La edición nativa está en [`native/`](native/README.md), con instrucciones de compilación y dependencias fijadas por hash. La distribución combinada nativa usa **GNU AGPL v3 o posterior** por PyMuPDF/MuPDF; el detector reutilizado conserva MIT. Ver [licencia nativa](native/LICENSE) y [avisos](native/THIRD-PARTY-NOTICES.txt).

Las carpetas `frontend/`, `desktop/` e `installer/` conservan la edición 1.x, su licencia MIT y su compilación anterior. El [release 1.0](https://github.com/TaWADAaaa/Veilmark/releases/tag/v1.0.0) permanece disponible.
