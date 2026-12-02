"""Offline regression checks using generic values and private temporary fixtures."""

from __future__ import annotations

import base64
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

from capsule import CapsuleError, Item, capsule_job_id, open_capsule, seal
from privacy import BODY_CHARS, Detector, Protector, Restorer, references, replace, utf16_positions
from test_formats_matrix import CORPUS
from worker import Progress, STREAM_THRESHOLD, stream_action

ROOT = Path(__file__).resolve().parent.parent
JOB = "A" * 32
KEY = bytes(range(32))
REQUEST = {"jobId": JOB, "key": base64.b64encode(KEY).decode("ascii")}


class CapsuleTests(unittest.TestCase):
    def test_envelope_preserves_values_and_rejects_tampering(self):
        entries = (Item("01", "NOMBRE", "Ada Soler", 2), Item("02", "ACCESO", "clave de ejemplo", 1))
        capsule = seal(KEY, JOB, "docx", entries)
        self.assertEqual(capsule_job_id(capsule), JOB)
        self.assertNotEqual(capsule, seal(KEY, JOB, "docx", entries))
        self.assertEqual(open_capsule(KEY, JOB, capsule).items, entries)
        self.assertNotIn(REQUEST["key"], capsule)
        raw = bytearray(base64.urlsafe_b64decode(capsule + "=" * (-len(capsule) % 4)))
        raw[-1] ^= 128
        tampered = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
        with self.assertRaises(CapsuleError):
            open_capsule(KEY, JOB, tampered)
        with self.assertRaises(CapsuleError):
            open_capsule(b"x" * 32, JOB, capsule)
        with self.assertRaises(CapsuleError):
            open_capsule(KEY, "B" * 32, capsule)


class PrivacyTests(unittest.TestCase):
    def test_utf16_bounds_and_exact_offsets(self):
        self.assertEqual(utf16_positions("😀áñ", {0, 1, 2, 3, 4}), {0: 0, 2: 1, 3: 2, 4: 3})
        blocks = ["Inicio 😀 Correo quien@ejemplo.test", "Password", "síntesis 😀 exacta sin punto"]
        with Detector() as detector:
            detected = detector.analyze(blocks)
        self.assertEqual([blocks[0][item.start:item.end] for item in detected[0] if item.type=="email"],
                         ["quien@ejemplo.test"])
        self.assertEqual([blocks[2][item.start:item.end] for item in detected[2] if item.type=="credential"],
                         [blocks[2]])

    def test_deduplicate_and_do_not_guess_duplicates(self):
        blocks = ["Nombre: Ana Pérez", "Nombre: Ana Pérez", "DNI: 27.432.894"]
        with Detector() as detector:
            detected = detector.analyze(blocks)
        protector = Protector()
        masked = [replace(block, protector.edits(block, hits)) for block,hits in zip(blocks,detected,strict=True)]
        self.assertEqual(masked, ["Nombre: [NOMBRE 01]","Nombre: [NOMBRE 01]","DNI: [DNI 02]"])
        self.assertEqual([(i.id,i.count) for i in protector.items()], [("01",2),("02",1)])
        restorer = Restorer(protector.items())
        target = "Hello [Person 1]. [DNI 02] plus [DNI 02] and [ID 606]."
        restorer.scan(target)
        edited = replace(target,restorer.edits(target))
        self.assertEqual(edited,"Hello Ana Pérez. [DNI 02] plus [DNI 02] and [ID 606].")
        self.assertEqual(restorer.total,1)
        self.assertEqual(restorer.unknown,1)
        self.assertEqual([item["reason"] for item in restorer.missing()], ["missing","duplicate"])


class StreamingTests(unittest.TestCase):
    def stream(self, source, stage, action, capsule=None):
        request = {"action":action,"input":str(source),"output":str(stage),**REQUEST}
        if capsule:
            request["capsule"] = capsule
        history = io.StringIO()
        with redirect_stdout(history):
            result = stream_action(request,source,source.suffix.lstrip("."),Progress())
        events = [json.loads(line) for line in history.getvalue().splitlines()]
        values = [entry["progress"] for entry in events]
        self.assertEqual(values, sorted(values))
        self.assertEqual(values[-1],100)
        self.assertFalse(result["capsuleEmbedded"])
        return result

    def test_large_md_visible_comment_and_unknown_reference(self):
        with tempfile.TemporaryDirectory(prefix="stream-md-",dir=ROOT) as temporary:
            root = Path(temporary)
            source, masked, translated, restored = [root/f"{stem}.md" for stem in ("entrada","anon","translated","restored")]
            hidden = ("." * 998 + "\r\n").encode() * 12_404
            source.write_bytes(b"\xef\xbb\xbf# Nota\r\nCorreo: una@" + b"<!--\r\n" + hidden + b"-->ejemplo.test\r\n")
            self.assertGreater(source.stat().st_size,STREAM_THRESHOLD)
            protected = self.stream(source,masked,"anonymize")
            self.assertEqual(protected["count"],1)
            self.assertEqual(masked.read_bytes(), b"\xef\xbb\xbf# Nota\r\nCorreo: [CORREO 01]\r\n")
            translated.write_bytes(b"\xef\xbb\xbf# Note\r\nEmail: [EMAIL <!--\r\n"+hidden+b"-->01]\r\n[DNI 99]")
            result = self.stream(translated,restored,"restore",protected["capsule"])
            self.assertEqual(result["count"],1)
            self.assertEqual(result["missingCount"],0)
            self.assertEqual(restored.read_bytes(),b"\xef\xbb\xbf# Note\r\nEmail: una@ejemplo.test\r\n[DNI 99]")

    def test_large_csv_preserves_quotes_and_multiline_credential(self):
        with tempfile.TemporaryDirectory(prefix="stream-csv-",dir=ROOT) as temporary:
            root = Path(temporary)
            source, protected, restored = [root/f"{stem}.csv" for stem in ("entrada","anon","restored")]
            line = (",,," + "." * 994 + "\r\n").encode()
            tail = line * 12_420
            heading = "sep=;\r\nname;password;comment\r\n"
            raw = (heading + ';"clave sintética, ""olivo""\r\nuna línea más";revisión\r\n').encode("utf-8")+tail
            source.write_bytes(raw)
            result = self.stream(source, protected, "anonymize")
            self.assertEqual(result["count"],1)
            data = protected.read_bytes()
            masked_line = (heading + ';"[ACCESO 01]";revisión\r\n').encode("utf-8")
            self.assertTrue(data.startswith(masked_line))
            self.assertEqual(data[len(masked_line):],tail)
            restored_report = self.stream(protected,restored,"restore",result["capsule"])
            self.assertEqual(restored_report["count"],1)
            self.assertEqual(restored.read_bytes(),raw)

    def test_large_txt_detection_keeps_context_across_frame_boundary(self):
        with tempfile.TemporaryDirectory(prefix="stream-context-", dir=ROOT) as temporary:
            directory = Path(temporary)
            source, protected, restored = (directory / f"{name}.txt" for name in ("source", "masked", "restored"))
            label = "tarjeta de débito terminada en"
            lead = "." * (BODY_CHARS - len(label) - 1) + "\n" + label + "\n"
            tail = ("." * 998 + "\r\n") * 12_050
            original = (lead + "4826\r\n" + tail).encode("utf-8")
            source.write_bytes(original)
            masked = self.stream(source, protected, "anonymize")
            self.assertEqual(masked["count"], 1)
            self.assertTrue(protected.read_bytes().startswith((lead + "[BANCO 01]\r\n").encode("utf-8")))
            result = self.stream(protected, restored, "restore", masked["capsule"])
            self.assertEqual(result["count"], 1)
            self.assertEqual(restored.read_bytes(), original)


class NativeProtocolTests(unittest.TestCase):
    def invoke(self, action, *, succeeds=True, **fields):
        executable = ROOT / "engine" / "python" / "python.exe"
        if not executable.is_file():
            executable = Path(sys.executable)
        process = subprocess.run(
            [str(executable), "-I", str(Path(__file__).with_name("worker.py"))],
            input=json.dumps({"action": action, **fields}).encode("utf-8") + b"\n",
            capture_output=True,
            timeout=50,
        )
        self.assertEqual(process.stderr, b"")
        output = [json.loads(line) for line in process.stdout.splitlines()]
        self.assertTrue(output)
        progress = [item["progress"] for item in output[:-1]]
        self.assertEqual(progress, sorted(progress))
        if succeeds:
            self.assertEqual(process.returncode, 0, output[-1])
            self.assertEqual(output[-1]["event"], "result")
            if action != "inspect" and progress:
                self.assertEqual(progress[-1], 100)
        else:
            self.assertNotEqual(process.returncode, 0)
            self.assertEqual(output[-1]["event"], "error")
        self.assertNotIn(REQUEST["key"].encode("ascii"), process.stdout)
        return output[-1]

    def test_marker_roundtrip_across_formats_with_partial_result(self):
        from formats import open_document

        with tempfile.TemporaryDirectory(prefix="native-protocol-", dir=ROOT) as temporary:
            directory = Path(temporary)
            original, public, translated, final = (directory / name for name in
                                                    ("original.txt", "anonymous.txt", "translation.docx", "final.docx"))
            original.write_text("Correo: eugenia@example.test\nDNI: 32.759.276\n", encoding="utf-8")
            protected = self.invoke("anonymize", input=str(original), output=str(public), **REQUEST)
            self.assertEqual(protected["count"], 2)
            self.assertEqual(protected["groupCount"], 2)
            self.assertFalse(protected["capsuleEmbedded"])
            self.assertEqual(public.read_text(encoding="utf-8"), "Correo: [CORREO 01]\nDNI: [DNI 02]\n")
            self.assertIsNone(self.invoke("inspect", input=str(public))["capsule"])
            companion = public.with_name(public.name + ".veilmark")
            companion.write_text(json.dumps({"version": 2, "jobId": JOB, "capsule": protected["capsule"]}), encoding="utf-8")
            inspected = self.invoke("inspect", input=str(public))
            self.assertEqual((inspected["jobId"], inspected["capsule"]), (JOB, protected["capsule"]))
            self.assertFalse(inspected["capsuleEmbedded"])

            fixture = CORPUS / "nativo-docx-01.docx"
            document_part = "word/document.xml"
            translated_text = ("Keep IDs [DNI 02] and [DNI 02].", "Email: [EMAIL 01]. Unrelated: [EMAIL 99].")
            with ZipFile(fixture) as source, ZipFile(translated, "w") as output:
                for part in source.namelist():
                    if part == document_part:
                        paragraphs = "".join(f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>" for text in translated_text)
                        namespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                        output.writestr(part, f'<w:document xmlns:w="{namespace}"><w:body>{paragraphs}</w:body></w:document>')
                    else:
                        output.writestr(part, source.read(part))
            restored = self.invoke("restore", input=str(translated), output=str(final),
                                   capsule=protected["capsule"], **REQUEST)
            self.assertEqual((restored["format"], restored["count"], restored["missingCount"]), ("docx", 1, 1))
            self.assertEqual(restored["missing"], [{"id":"02", "label":"DNI", "reason":"duplicate", "count":1}])
            self.assertEqual(open_document(final).blocks, [
                "Keep IDs [DNI 02] and [DNI 02].", "Email: eugenia@example.test. Unrelated: [EMAIL 99].",
            ])
            self.assertIsNone(self.invoke("inspect", input=str(final))["capsule"])

            before = final.read_bytes()
            incorrect_key = base64.b64encode(b"X" * 32).decode("ascii")
            self.invoke("restore", succeeds=False, input=str(translated), output=str(final),
                        capsule=protected["capsule"], jobId=JOB, key=incorrect_key)
            self.assertEqual(final.read_bytes(), before)
            self.assertEqual(list(directory.glob(".veilmark-*")), [])


if __name__ == "__main__":
    unittest.main()
