"""Synthetic native-format roundtrip and privacy regression checks."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile

import pymupdf
from PIL import Image

from format_legacy import MODERN, convert
from formats import open_document
from ole_capsule import read_capsule
from test_formats_matrix import CORPUS


WORKER = Path(__file__).resolve().with_name("worker.py")
JOB_ID = "1234567890ABCDEF1234567890ABCDEF"
KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
FAKE_EMAIL = "ayhrvkt@example.org"
FAKE_DNI = "32.735.517"


def run_worker(command):
    process = subprocess.run([sys.executable,"-I",str(WORKER)], input=json.dumps(command), text=True,
                             encoding="utf-8",capture_output=True)
    messages = [json.loads(line) for line in process.stdout.splitlines() if line]
    result = messages[-1] if messages else {}
    return process.returncode,result


def native_roundtrip(ext, directory):
    source = CORPUS/f"nativo-{ext}-01.{ext}"
    if not source.is_file() and ext in {"doc","ppt"}:
        modern, _, filter_name = MODERN[ext]
        source = directory/f"input.{ext}"
        convert(CORPUS/f"nativo-{modern}-01.{modern}",source,filter_name,directory/"synthetic")
    anonymized, restore = (directory/f"{stage}.{ext}" for stage in ("anonymous","restored"))
    original = open_document(source)
    assert FAKE_EMAIL in "\n".join(original.blocks)
    command = {"jobId":JOB_ID,"key":KEY,"markerStyle":"labels","exclude":[]}
    code, masked = run_worker(command|{"action":"anonymize","input":str(source),"output":str(anonymized)})
    assert not code, masked
    assert masked["count"] >= 2, (ext,masked["count"])
    opened = open_document(anonymized)
    assert FAKE_EMAIL not in "\n".join(opened.blocks), (ext,"e-mail remains in reopened output")
    assert FAKE_DNI not in "\n".join(opened.blocks), (ext,"DNI remains in reopened output")
    if ext == "pdf":
        with pymupdf.open(str(anonymized)) as pdf:
            words = "\n".join(page.get_text() for page in pdf)
            assert FAKE_EMAIL not in words and FAKE_DNI not in words
            assert pdf.embfile_count() == 0
    elif ext in {"docx","odt","xlsx","pptx"}:
        with ZipFile(anonymized) as zipped:
            for part in zipped.infolist():
                data = zipped.read(part)
                assert FAKE_EMAIL.encode() not in data and FAKE_DNI.encode() not in data, (ext,part.filename)
    elif ext == "png":
        with Image.open(anonymized) as raster:
            assert raster.format == "PNG"
    elif ext in {"doc","xls","ppt"}:
        assert read_capsule(anonymized) == masked["capsule"], (ext,"OLE capsule")
    code, restored = run_worker(command|{"action":"restore","input":str(anonymized),"output":str(restore),
                                        "capsule":masked["capsule"]})
    assert not code, restored
    final = open_document(restore)
    content = "\n".join(final.blocks)
    if ext == "pdf":
        with pymupdf.open(str(restore)) as output:
            content += "\n".join(page.get_text() for page in output)
    if ext in {"png","jpg","tif","gif","bmp","webp"}:
        # OCR can omit punctuation in a correct visual rendering. The worker preview
        # for the same verified rendering must still match the decrypted value exactly.
        assert FAKE_EMAIL in content and FAKE_DNI.replace(".","") in content.replace(".",""), (ext,"restored glyphs were not read")
        assert FAKE_DNI in restored["preview"] and FAKE_EMAIL in restored["preview"]
    else:
        assert all(value in content for value in (FAKE_DNI,FAKE_EMAIL)), (ext,"exact data failed to reappear")
    assert restored["count"] == masked["count"] and not restored["missing"], (ext,restored["missing"])
    assert final.capsule is None
    return {"extension":ext,"protected":masked["count"],"embedded":masked["capsuleEmbedded"],"success":True}


def main():
    extensions = sys.argv[1:] or ["docx","odt","xlsx","pptx","pdf","png"]
    outcomes = []
    with tempfile.TemporaryDirectory(prefix="veilmark-synthetic-") as path:
        for ext in extensions:
            directory = Path(path)/ext
            directory.mkdir()
            try:
                result = native_roundtrip(ext,directory)
            except (AssertionError,ValueError,RuntimeError) as err:
                result = {"extension":ext,"success":False,"error":str(err)}
            outcomes.append(result)
            print(json.dumps(result,ensure_ascii=True),flush=True)
    return 0 if all(outcome["success"] for outcome in outcomes) else 1


if __name__ == "__main__":
    raise SystemExit(main())
