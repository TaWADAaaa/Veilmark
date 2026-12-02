"""Isolated LibreOffice conversion for real OLE Office and RTF documents."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

import olefile

from format_base import Document, FormatError, capsule_value
from format_office import OfficeDocument
from ole_capsule import read_capsule as read_ole_capsule, write_capsule as write_ole_capsule


CFB = bytes.fromhex("d0cf11e0a1b11ae1")
RTF_SIGNATURE = b"{\\rtf"
RTF_CAPSULE = re.compile(br"\{\\\*\\veilmark2 ([A-Za-z0-9_-]{1,2000000})\}")
SOURCE_LIMIT = 96 * 1024 * 1024
MODERN = {
    "doc": ("docx", "Office Open XML Text", "MS Word 97"),
    "xls": ("xlsx", "Calc MS Excel 2007 XML", "MS Excel 97"),
    "ppt": ("pptx", "Impress MS PowerPoint 2007 XML", "MS PowerPoint 97"),
    "rtf": ("docx", "Office Open XML Text", "Rich Text Format"),
}
SIGNATURES = {"doc": {"worddocument"}, "xls": {"workbook", "book"}, "ppt": {"powerpoint document"}}
PROFILE = '''<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableOLEAutomation" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Writer/Content/Update">
    <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Calc/Content/Update">
    <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
  </item>
  <item oor:path="/org.openoffice.Inet/Settings">
    <prop oor:name="ooInetProxyType" oor:op="fuse"><value>2</value></prop>
    <prop oor:name="ooInetHTTPProxyName" oor:op="fuse"><value>127.0.0.1</value></prop>
    <prop oor:name="ooInetHTTPProxyPort" oor:op="fuse"><value>9</value></prop>
    <prop oor:name="ooInetHTTPSProxyName" oor:op="fuse"><value>127.0.0.1</value></prop>
    <prop oor:name="ooInetHTTPSProxyPort" oor:op="fuse"><value>9</value></prop>
  </item>
</oor:items>'''


def soffice() -> Path | None:
    local = Path(__file__).resolve().parents[1] / "engine" / "libreoffice" / "program"
    external = os.environ.get("VEILMARK_SOFFICE")
    candidates = [Path(external)] if external else []
    candidates.extend((local/"soffice.com", local/"soffice.exe"))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    return None


def validate_input(path: Path, ext: str) -> str | None:
    if not path.stat().st_size or path.stat().st_size > SOURCE_LIMIT:
        raise FormatError("El documento clásico está vacío o supera el límite de 96 MiB.")
    with path.open("rb") as source:
        head = source.read(8)
    if ext == "rtf":
        if not head.startswith(RTF_SIGNATURE):
            raise FormatError("La firma del archivo no coincide con un documento RTF.")
        data = path.read_bytes()
        cap = RTF_CAPSULE.search(data)
        return capsule_value(cap.group(1).decode("ascii")) if cap else None
    if head != CFB:
        raise FormatError("La firma del archivo no coincide con un documento clásico de Office.")
    try:
        with olefile.OleFileIO(path) as source:
            branches = source.listdir(streams=True,storages=True)
            primary = {parts[0].casefold() for parts in branches if len(parts) == 1}
            if not primary & SIGNATURES[ext]:
                raise FormatError("El documento compuesto no contiene el tipo de Office declarado.")
            if any(part.casefold() in {"encryptedpackage","encryptioninfo","_vba_project_cur","vba","macros"}
                   for parts in branches for part in parts):
                raise FormatError("El documento clásico tiene macros o está cifrado. Guardá una copia sin macros antes de abrirlo.")
        return capsule_value(read_ole_capsule(path))
    except OSError as err:
        raise FormatError("La estructura del documento clásico está incompleta.") from err


def convert(source: Path, destination: Path, filter_name: str, scratch: Path) -> None:
    program = soffice()
    if not program:
        raise FormatError("Falta el conversor LibreOffice para abrir este formato clásico.")
    work = scratch / "input"
    output = scratch / "output"
    profile = scratch / "profile"
    for folder in (work,output,profile/"user"):
        folder.mkdir(parents=True,exist_ok=True)
    (profile/"user"/"registrymodifications.xcu").write_text(PROFILE,encoding="utf-8")
    staged = work / ("document"+source.suffix.lower())
    shutil.copyfile(source,staged)
    suffix = destination.suffix.lower().lstrip(".")
    generated = output / ("document."+suffix)
    generated.unlink(missing_ok=True)
    args = [str(program),f"-env:UserInstallation={profile.as_uri()}","--headless","--invisible","--norestore",
            "--nodefault","--nologo","--nofirststartwizard","--convert-to",f"{suffix}:{filter_name}",
            "--outdir",str(output),str(staged)]
    try:
        result = subprocess.run(args,cwd=program.parent,capture_output=True,timeout=150,
                                creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    except (OSError,subprocess.TimeoutExpired) as err:
        raise FormatError("La conversión local de LibreOffice no pudo terminar.") from err
    if result.returncode or not generated.is_file() or not generated.stat().st_size:
        raise FormatError("LibreOffice no pudo convertir este documento con su formato real.")
    shutil.copyfile(generated,destination)


class LegacyDocument(Document):
    def __init__(self,path,ext,progress):
        super().__init__(ext,[])
        self.capsule = validate_input(path,ext)
        self.modern, self.import_filter, self.export_filter = MODERN[ext]
        progress(5,"Convirtiendo el documento clásico en local…")
        with tempfile.TemporaryDirectory(prefix="veilmark-office-") as folder:
            scratch = Path(folder)
            target = scratch/("converted."+self.modern)
            convert(path,target,self.import_filter,scratch/"conversion")
            self.inner = OfficeDocument(target,self.modern)
        self.blocks = self.inner.blocks
        self.hints = self.inner.hints
        self.warnings = self.inner.warnings+[
            "El archivo se convierte localmente mediante LibreOffice y vuelve a su formato original. Algunos estilos o controles clásicos pueden cambiar."]
        progress(100,"Documento clásico leído.")

    def _write(self,path,edits,updated,capsule):
        with tempfile.TemporaryDirectory(prefix="veilmark-office-") as folder:
            scratch = Path(folder)
            source = scratch/("portable."+self.modern)
            self.inner.save(source,edits,None)
            convert(source,path,self.export_filter,scratch/"conversion")
        if capsule and self.ext == "rtf":
            data = path.read_bytes().rstrip()
            if not data.endswith(b"}"):
                raise FormatError("El documento RTF generado no tiene un cierre válido.")
            path.write_bytes(data[:-1]+b"{\\*\\veilmark2 "+capsule.encode("ascii")+b"}}")
        elif capsule:
            write_ole_capsule(path,capsule)
        return bool(capsule)

    def _verify(self,path,capsule):
        if validate_input(path,self.ext) != capsule:
            raise FormatError("El formato clásico generado no conserva su cápsula.")
