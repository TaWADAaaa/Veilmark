"""Standalone UTF-8 JSON-lines Veilmark worker. No browser, renderer shell, or network."""

from __future__ import annotations

from contextlib import contextmanager
import csv
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import sys
from tempfile import mkstemp

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from capsule import (CapsuleError, MAX_CAPSULE_CHARS, MARKER_ID, capsule_job_id, decode_key, open_capsule,
                     seal, validate_job_id)
from privacy import (BODY_CHARS, CONTEXT_CHARS, Detector, Match, PrivacyError, Protector, Restorer, hint_for,
                     propagate_repeated, references, replace)
from format_base import FormatError

VERSION = "2.0.0"
MAX_INPUT_BYTES = 10_000_000_000
MAX_COMMAND_BYTES = MAX_CAPSULE_CHARS + 60_000
MAX_PREVIEW = 20_000
MAX_REPORTED_ITEMS = 300
STREAM_THRESHOLD = 12_000_000
STREAM_FORMATS = frozenset({"txt", "md", "markdown", "log", "csv", "tsv"})
STRUCTURED_FORMATS = frozenset({"csv", "tsv", "xlsx", "xls", "ods", "xlsm", "json", "yaml", "yml", "xml"})
MAX_RECORD_BYTES = 4 * 1024 * 1024
GUIDELINE = "Si traducís este archivo, conservá los marcadores entre corchetes exactamente como aparecen."


class WorkerError(Exception):
    def __init__(self, code: str, text: str):
        super().__init__(text)
        self.code = code


def emit(event: str, **fields):
    print(json.dumps({"event": event, **fields}, ensure_ascii=True, separators=(",", ":")), flush=True)


class Progress:
    def __init__(self):
        self.last = -1
        self.phase = ""

    def send(self, value, phase):
        if not isinstance(value, (int, float)):
            return
        try:
            number = min(100, max(self.last, int(value), 0))
        except (ValueError, OverflowError):
            return
        if number != self.last or phase != self.phase:
            self.last, self.phase = number, phase
            emit("progress", progress=number, phase=phase)

    def adapter(self, start, end, fallback):
        def advance(value, phase=None):
            if isinstance(value, (int, float)):
                self.send(start+(end-start)*min(100, max(0, value))/100, phase or fallback)
        return advance


def warn(existing, *more):
    result = []
    for warning in (*tuple(existing or ()), *more):
        if isinstance(warning, str) and warning and warning not in result:
            result.append(warning[:600])
        if len(result) == 30:
            break
    return result


def require_string(command, key, limit=5000):
    value = command.get(key)
    if not isinstance(value, str) or not value or len(value) > limit or "\0" in value:
        raise WorkerError("BAD_COMMAND", "Falta un campo válido en el pedido de la aplicación.")
    return value


def file_path(command, role):
    candidate = Path(require_string(command, role))
    if not candidate.is_absolute():
        raise WorkerError("BAD_PATH", "El archivo debe estar en una ruta local absoluta.")
    if os.name == "nt":
        if not re.fullmatch(r"[A-Za-z]:\\", candidate.anchor):
            raise WorkerError("BAD_PATH", "Elegí un archivo de una unidad local.")
        import ctypes
        get_drive_type = ctypes.windll.kernel32.GetDriveTypeW
        get_drive_type.argtypes = [ctypes.c_wchar_p]
        get_drive_type.restype = ctypes.c_uint
        if get_drive_type(candidate.anchor) == 4:
            raise WorkerError("BAD_PATH", "Elegí un archivo de una unidad local.")
    if role == "input":
        if not candidate.is_file():
            raise WorkerError("FILE_NOT_FOUND", "El archivo de entrada no está disponible.")
        if candidate.stat().st_size > MAX_INPUT_BYTES:
            raise WorkerError("LIMIT", "El archivo supera el máximo de 10 GB.")
    return candidate


def output_path(command, source, extension):
    target = file_path(command, "output")
    if target.suffix[1:].lower() != extension:
        raise WorkerError("BAD_OUTPUT", "La salida debe mantener la extensión del documento de entrada.")
    if target.resolve() == source.resolve() or target.exists() and target.samefile(source):
        raise WorkerError("BAD_OUTPUT", "Elegí una ubicación que no sobrescriba el archivo original.")
    if not target.parent.is_dir():
        raise WorkerError("BAD_OUTPUT", "La carpeta de salida no está disponible.")
    return target


@contextmanager
def staged(target):
    fd, temporary = mkstemp(prefix=".veilmark-", suffix=target.suffix, dir=target.parent)
    os.close(fd)
    scratch = Path(temporary)
    try:
        yield scratch
        os.replace(scratch, target)
    finally:
        scratch.unlink(missing_ok=True)


def carrier(source, embedded):
    if embedded:
        return embedded, True, capsule_job_id(embedded)
    companion = source.with_name(source.name + ".veilmark")
    if not companion.is_file():
        return None, False, None
    if companion.stat().st_size > MAX_CAPSULE_CHARS + 2048:
        raise CapsuleError("El archivo adjunto de recuperación es demasiado grande.")
    try:
        with companion.open("rb") as file:
            raw = file.read(MAX_CAPSULE_CHARS + 2049)
        data = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(data, dict) or data.get("version") != 2:
            raise ValueError
        capsule = data["capsule"]
        id_ = capsule_job_id(capsule)
        if data.get("jobId") != id_:
            raise ValueError
        return capsule, False, id_
    except (ValueError, TypeError, KeyError, UnicodeError, RecursionError):
        raise CapsuleError("El archivo adjunto de recuperación no es válido.") from None


def selected_exclusions(command):
    values = command.get("exclude", [])
    if not isinstance(values, list) or len(values) > 30_000:
        raise WorkerError("BAD_COMMAND", "La lista de exclusiones no es válida.")
    if any(not isinstance(value, str) or not MARKER_ID.fullmatch(value) for value in values):
        raise WorkerError("BAD_COMMAND", "La lista de exclusiones no es válida.")
    return values


def preview(blocks):
    output, remaining = [], MAX_PREVIEW
    for block in blocks:
        snippet = block[:remaining]
        output.append(snippet)
        remaining -= len(snippet) + 1
        if remaining <= 0:
            break
    return "\n".join(output)[:MAX_PREVIEW]


def summary(items):
    return [{"id": item.id, "label": item.label, "count": item.count} for item in items[:MAX_REPORTED_ITEMS]]


def normalized(text):
    return re.sub(r"[\u0009-\u000d\u0020\u00a0]+", " ", text).strip(" ")


def verify_saved(formats, document, scratch, expected_text, extension, capsule, claim, progress):
    advance = progress.adapter(90, 97, "Verificando archivo…")
    hook = getattr(document, "verify_published", None)
    if callable(hook):
        final, stored_capsule, reopened_warnings = hook(scratch, expected_text, capsule, advance)
        final = list(final)
    else:
        reopened = formats.open_document(scratch, advance)
        if reopened.ext != extension:
            raise WorkerError("VERIFY_OUTPUT", "No se pudo verificar el formato de la salida.")
        final, stored_capsule, reopened_warnings = list(reopened.blocks), reopened.capsule, reopened.warnings
    if final != expected_text:
        expected_normal = [normalized(text) for text in expected_text]
        actual_normal = [normalized(text) for text in final]
        if [text for text in expected_normal if text] != [text for text in actual_normal if text]:
            raise WorkerError("VERIFY_OUTPUT", "El formato no conservó todo el texto seleccionado. El original sigue disponible.")
    embedded = bool(capsule and stored_capsule == capsule)
    if claim and not embedded:
        raise WorkerError("VERIFY_CAPSULE", "El formato no conservó la cápsula de recuperación.")
    return embedded, final, reopened_warnings


def document_action(formats, command, source, progress):
    action = command["action"]
    progress.send(2, "Leyendo documento…")
    document = formats.open_document(source, progress.adapter(3, 28, "Leyendo documento…"))
    blocks = list(document.blocks)
    extension = document.ext
    warnings = warn(document.warnings)
    if action == "inspect":
        capsule, embedded, job_id = carrier(source, document.capsule)
        return {"jobId": job_id, "format": extension, "capsule": capsule, "capsuleEmbedded": embedded,
                "warnings": warnings, "preview": "", "groups": [], "missing": []}

    job_id = validate_job_id(command.get("jobId"))
    key = decode_key(command.get("key"))
    output = output_path(command, source, extension)
    missing = []
    if action == "anonymize":
        if command.get("markerStyle", "labels") != "labels":
            raise WorkerError("BAD_COMMAND", "El formato de referencia solicitado no está disponible.")
        protector = Protector(selected_exclusions(command))
        progress.send(28, "Detectando datos personales…")
        with Detector() as detector:
            matches = detector.analyze(blocks, getattr(document, "hints", ()),
                                       lambda p: progress.send(28+35*p, "Detectando datos personales…"),
                                       adjacent=extension not in STRUCTURED_FORMATS)
        progress.send(63, "Verificando apariciones repetidas…")
        matches = propagate_repeated(blocks,matches)
        edits = [protector.edits(block, hits) for block, hits in zip(blocks, matches, strict=True)]
        items = protector.items()
        progress.send(65, "Cifrando mapa de recuperación…")
        capsule = seal(key, job_id, extension, items)
        count = protector.total
        if not count:
            warnings = warn(warnings, "No se detectaron datos para reemplazar. Revisá el texto antes de compartirlo.")
        write_capsule = capsule
    else:
        progress.send(28, "Verificando cápsula de recuperación…")
        capsule, embedded_source, _ = carrier(source, document.capsule)
        if capsule is None:
            capsule = command.get("capsule")
            if not capsule:
                raise WorkerError("MISSING_CAPSULE", "Elegí el respaldo cifrado del trabajo original.")
            warnings = warn(warnings, "La traducción no contiene una cápsula. Se usó el mapa del trabajo elegido.")
        items = open_capsule(key, job_id, capsule).items
        restorer = Restorer(items)
        for block in blocks:
            restorer.scan(block)
        progress.send(55, "Restaurando referencias inequívocas…")
        edits = [restorer.edits(block) for block in blocks]
        missing = restorer.missing()
        if restorer.unknown:
            warnings = warn(warnings, f"{restorer.unknown} referencias ajenas o desconocidas se conservaron intactas.")
        count = restorer.total
        # Restored documents are user-owned results; do not retain a hidden reusable recovery map in them.
        write_capsule = None

    progress.send(72, "Generando archivo…")
    expected = [replace(block, patch) for block, patch in zip(blocks, edits, strict=True)]
    with staged(output) as scratch:
        claim = document.save(scratch, edits, write_capsule)
        progress.send(90, "Verificando el resultado…")
        embedded, final, final_warnings = verify_saved(formats, document, scratch, expected, extension, write_capsule, claim, progress)
    warnings = warn(warnings, *final_warnings)
    if len(missing) > MAX_REPORTED_ITEMS:
        warnings = warn(warnings, f"Se muestran las primeras {MAX_REPORTED_ITEMS} referencias pendientes.")
    progress.send(100, "Archivo listo.")
    return {"jobId": job_id, "format": extension, "output": str(output), "count": count, "capsule": capsule,
            "capsuleEmbedded": embedded, "warnings": warnings, "missing": missing[:MAX_REPORTED_ITEMS],
            "missingCount": sum(item["count"] for item in missing),
            "groupCount": len(items), "preview": preview(final), "groups": summary(items), "guideline": GUIDELINE}


class SourceLines:
    def __init__(self, source, progress):
        self.file = source.open("r", encoding="utf-8", newline="")
        self.size = source.stat().st_size
        self.progress = progress
        self.offset = 0
        self.digest = hashlib.sha256()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.file.close()

    def __iter__(self):
        return self

    def __next__(self):
        line = self.file.readline(MAX_RECORD_BYTES + 1)
        if not line:
            raise StopIteration
        raw = line.encode("utf-8")
        if len(raw) > MAX_RECORD_BYTES:
            raise WorkerError("RECORD_LIMIT", "Una línea supera los 4 MiB. Dividí esa línea para continuar.")
        if "\0" in line:
            raise WorkerError("ENCODING", "El archivo de texto contiene caracteres binarios.")
        self.digest.update(raw)
        self.offset += len(raw)
        self.progress(self.offset / self.size)
        return line


def strip_comments(text, inside):
    parts, position = [], 0
    while position < len(text):
        if inside:
            point = text.find("-->", position)
            if point < 0:
                return "".join(parts), True
            position, inside = point + 3, False
        else:
            point = text.find("<!--", position)
            if point < 0:
                parts.append(text[position:])
                break
            parts.append(text[position:point])
            position, inside = point + 4, True
    return "".join(parts), inside


def cut_line(text, minimum):
    positions = [pos for symbol in "\r\n" if (pos := text.find(symbol, minimum)) >= 0]
    if not positions:
        return len(text)
    point = min(positions)
    return point + (2 if text[point:point + 2] == "\r\n" else 1)


def edit_frame(text, initial_end, hits):
    end = initial_end
    accepted = []
    for hit in hits:
        if hit.start >= end:
            break
        if hit.end > end:
            end = cut_line(text, hit.end)
        accepted.append(hit)
    return end, accepted


def stream_text(lines, extension, detector, protector, restorer, write):
    markdown = extension in ("md", "markdown")
    carry = ""
    history = ""
    open_comment = False
    ended = False
    logical_width = 0
    while not ended or carry:
        pieces, width = [carry], len(carry)
        boundary = None
        if width >= BODY_CHARS:
            candidate = cut_line(carry, BODY_CHARS)
            if candidate < width or carry.endswith(("\n", "\r")):
                boundary = candidate
        while not ended and (boundary is None or width - boundary < CONTEXT_CHARS):
            line = next(lines, None)
            if line is None:
                ended = True
                break
            if markdown:
                line, open_comment = strip_comments(line, open_comment)
            if not line:
                continue
            logical_width += len(line.encode("utf-8"))
            if logical_width > MAX_RECORD_BYTES:
                raise WorkerError("RECORD_LIMIT", "Una línea visible supera los 4 MiB. Dividí esa línea para continuar.")
            width += len(line)
            if line.endswith(("\n", "\r")):
                logical_width = 0
                if boundary is None and width > BODY_CHARS:
                    boundary = width
            pieces.append(line)
        text = "".join(pieces)
        if not text:
            break
        end = len(text) if ended else boundary
        if detector:
            # A cue before the boundary can describe a value that starts after it.
            # Use both directions of context and publish only this frame's edits.
            prefix = len(history)
            hits = [Match(hit.start-prefix, hit.end-prefix, hit.type, hit.trusted)
                    for hit in detector.analyze([history + text])[0] if hit.start >= prefix]
            end, accepted = edit_frame(text, end, hits)
            patch = protector.edits(text, accepted)
            write(replace(text[:end], patch))
            history = (history + text[:end])[-CONTEXT_CHARS:]
        else:
            end, _ = edit_frame(text, end, references(text))
            if write is None:
                restorer.scan(text, end)
            else:
                write(replace(text[:end], restorer.edits(text, end)))
        carry = text[end:]


def csv_delimiter(source, extension):
    if extension == "tsv":
        return "\t"
    with source.open("rb") as file:
        sample = file.read(131_072).decode("utf-8", errors="ignore")
    first = sample.splitlines()[0] if sample else ""
    explicit = re.fullmatch(r"\ufeff?sep=([,;])", first, re.IGNORECASE)
    if explicit:
        return explicit[1]
    choices = []
    for separator in (",", ";"):
        widths = {}
        count = 0
        try:
            for row in islice(csv.reader(sample.lstrip("\ufeff").splitlines(keepends=True), delimiter=separator, strict=True), 24):
                count += 1
                if len(row) > 1:
                    widths[len(row)] = widths.get(len(row), 0) + 1
        except csv.Error:
            pass
        choices.append(max((hits * 100 / max(count,1) + min(width,20)
                            for width, hits in widths.items()), default=0))
    return ";" if choices[1] > choices[0] else ","


def csv_records(lines, separator):
    raw, size = [], 0
    first = next(lines, "")
    if first and re.fullmatch(r"\ufeff?sep=[,;]", first.rstrip("\r\n"), re.IGNORECASE):
        yield first, [], []
        first = ""

    def captured():
        nonlocal size
        initial = True
        line = first or next(lines, None)
        while line is not None:
            raw.append(line)
            size += len(line.encode("utf-8"))
            if size > MAX_RECORD_BYTES:
                raise WorkerError("RECORD_LIMIT", "Un registro CSV/TSV supera los 4 MiB.")
            yield line.lstrip("\ufeff") if initial else line
            initial = False
            line = next(lines, None)

    for values in csv.reader(captured(), delimiter=separator, strict=True):
        text = "".join(raw)
        raw.clear()
        size = 0
        position = 1 if text.startswith("\ufeff") else 0
        spans = []
        for value in values:
            if len(spans) >= 65_536:
                raise WorkerError("RECORD_LIMIT", "Un registro CSV/TSV tiene demasiados campos.")
            quoted = text[position:position+1] == '"'
            wire = '"' + value.replace('"', '""') + '"' if quoted else value
            stop = position + len(wire)
            if text[position:stop] != wire or text[stop:stop+1] not in ("", separator, "\r", "\n"):
                raise WorkerError("CSV_RECORD", "No se pudo verificar la estructura de un registro CSV/TSV.")
            spans.append((position, stop, quoted))
            position = stop + 1
        yield text, values, spans


def csv_output(text, values, spans, edits, separator):
    pieces, position = [], 0
    for value, (start, end, quoted), patch in zip(values, spans, edits, strict=True):
        if not patch:
            continue
        change = replace(value, patch)
        if quoted or any(symbol in change for symbol in (separator, "\r", "\n", '"')):
            change = '"' + change.replace('"', '""') + '"'
        pieces.extend((text[position:start], change))
        position = end
    return "".join(pieces) + text[position:]


def stream_csv(lines, separator, detector, protector, restorer, write):
    headers = None
    rows, blocks, hints = [], [], []
    weight = 0

    def flush():
        nonlocal weight
        results = detector.analyze(blocks, hints, adjacent=False)
        index = 0
        for text, values, spans in rows:
            patches = [protector.edits(value, hits) for value, hits in zip(values, results[index:index+len(values)], strict=True)]
            write(csv_output(text, values, spans, patches, separator))
            index += len(values)
        rows.clear()
        blocks.clear()
        hints.clear()
        weight = 0

    for text, values, spans in csv_records(lines, separator):
        if not detector:
            if write is None:
                for value in values:
                    restorer.scan(value)
            else:
                write(csv_output(text, values, spans, [restorer.edits(value) for value in values], separator))
            continue
        if rows and (weight + len(text) > BODY_CHARS or len(blocks) + len(values) > 10_000):
            flush()
        if headers is None and any(val.strip() for val in values):
            headers = [hint_for(value) for value in values]
        elif headers:
            for column, cue in enumerate(headers[:len(values)]):
                if cue:
                    hints.append({"block":len(blocks)+column,"label":cue})
        rows.append((text, values, spans))
        blocks.extend(values)
        weight += len(text)
    if rows:
        flush()


def stream_action(command, source, extension, progress):
    action = command["action"]
    capsule, _, candidate = carrier(source, None) if action != "anonymize" else (None, False, None)
    warnings = ["Los archivos grandes de texto usan un adjunto cifrado separado."]
    if action == "inspect":
        return {"jobId":candidate,"format":extension,"capsule":capsule,"capsuleEmbedded":False,"warnings":warnings,
                "preview":"","groups":[],"missing":[]}
    job_id, key = validate_job_id(command.get("jobId")), decode_key(command.get("key"))
    output = output_path(command, source, extension)
    is_table = extension in ("csv", "tsv")
    csv.field_size_limit(MAX_RECORD_BYTES)
    separator = csv_delimiter(source, extension) if is_table else None
    protector = restorer = expected_source = None
    if action == "anonymize":
        if command.get("markerStyle","labels") != "labels":
            raise WorkerError("BAD_COMMAND", "El formato de referencia solicitado no está disponible.")
        protector = Protector(selected_exclusions(command))
    else:
        if not capsule:
            capsule = command.get("capsule")
            if not capsule:
                raise WorkerError("MISSING_CAPSULE", "Elegí el respaldo cifrado del trabajo original.")
            warnings = warn(warnings, "La traducción no contiene una cápsula. Se usó el mapa del trabajo elegido.")
        recovery = open_capsule(key, job_id, capsule)
        restorer = Restorer(recovery.items)
        progress.send(1, "Verificando referencias antes de restaurar…")
        with SourceLines(source, lambda p: progress.send(2+38*p, "Verificando referencias antes de restaurar…")) as lines:
            if is_table:
                stream_csv(lines,separator,None,None,restorer,None)
            else:
                stream_text(lines,extension,None,None,restorer,None)
            expected_source = lines.digest.digest()

    sample, chars = [], 0
    written = hashlib.sha256()
    with staged(output) as scratch:
        with scratch.open("wb") as destination:
            def write(value):
                nonlocal chars
                raw = value.encode("utf-8")
                destination.write(raw)
                written.update(raw)
                if chars < MAX_PREVIEW:
                    sample.append(value[:MAX_PREVIEW-chars])
                    chars += len(sample[-1])

            def process(detector):
                lo = 1 if protector else 41
                phase = "Protegiendo datos por bloques…" if protector else "Restaurando datos por bloques…"
                with SourceLines(source, lambda p: progress.send(lo+(86-lo)*p, phase)) as lines:
                    if is_table:
                        stream_csv(lines,separator,detector,protector,restorer,write)
                    else:
                        stream_text(lines,extension,detector,protector,restorer,write)
                    if expected_source is not None and lines.digest.digest() != expected_source:
                        raise WorkerError("INPUT_CHANGED", "El archivo cambió durante la revisión. Volvé a abrir el original.")

            if protector:
                with Detector() as detector:
                    process(detector)
                items = protector.items()
                capsule = seal(key, job_id, extension, items)
            else:
                process(None)
                items = recovery.items
            destination.flush()
            os.fsync(destination.fileno())
        progress.send(88, "Verificando el archivo generado…")
        check = hashlib.sha256()
        verified = 0
        total = max(scratch.stat().st_size, 1)
        with scratch.open("rb") as finished:
            for data in iter(lambda: finished.read(1048576), b""):
                check.update(data)
                verified += len(data)
                progress.send(88+10*verified/total,"Verificando el archivo generado…")
        if check.digest() != written.digest():
            raise WorkerError("VERIFY_OUTPUT", "No se pudo verificar el archivo generado.")
    missing = restorer.missing() if restorer else []
    if restorer and restorer.unknown:
        warnings = warn(warnings, f"{restorer.unknown} referencias ajenas o desconocidas se conservaron intactas.")
    if len(missing) > MAX_REPORTED_ITEMS:
        warnings = warn(warnings, f"Se muestran las primeras {MAX_REPORTED_ITEMS} referencias pendientes.")
    progress.send(100, "Archivo listo.")
    return {"jobId":job_id,"format":extension,"output":str(output),"count":(protector or restorer).total,
            "capsule":capsule,"capsuleEmbedded":False,"warnings":warnings,"missing":missing[:MAX_REPORTED_ITEMS],
            "missingCount":sum(item["count"] for item in missing),"groupCount":len(items),"groups":summary(items),
            "preview":"".join(sample),"guideline":GUIDELINE}


def dispatch(command):
    from formats import SUPPORTED_EXTENSIONS
    import formats

    action = command.get("action")
    if action == "capabilities":
        return {"formats": sorted(SUPPORTED_EXTENSIONS), "version": VERSION,
                "streaming": sorted(STREAM_FORMATS & set(SUPPORTED_EXTENSIONS)), "guideline": GUIDELINE}
    if action not in ("inspect", "anonymize", "restore"):
        raise WorkerError("BAD_COMMAND", "La acción solicitada no está disponible.")
    source = file_path(command, "input")
    extension = source.suffix[1:].lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise WorkerError("UNSUPPORTED_FORMAT", "El tipo de archivo no es compatible con los motores instalados.")
    progress = Progress()
    if source.stat().st_size > STREAM_THRESHOLD and extension in STREAM_FORMATS:
        return stream_action(command, source, extension, progress)
    return document_action(formats, command, source, progress)


def main():
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    try:
        raw = sys.stdin.buffer.readline(MAX_COMMAND_BYTES + 1)
        if not raw or len(raw) > MAX_COMMAND_BYTES:
            raise WorkerError("BAD_COMMAND", "El pedido de la aplicación está vacío o supera el límite permitido.")
        try:
            message = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(message, dict):
                raise ValueError
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise WorkerError("BAD_COMMAND", "No se pudo leer el pedido de la aplicación.") from None
        emit("result", ok=True, **dispatch(message))
        return 0
    except WorkerError as error:
        emit("error", message=str(error), code=error.code)
    except CapsuleError as error:
        emit("error", message=str(error), code="CAPSULE")
    except PrivacyError as error:
        emit("error", message=str(error), code="DETECT")
    except FormatError as error:
        emit("error", message=str(error)[:600], code="FORMAT")
    except csv.Error:
        emit("error", message="El archivo CSV/TSV tiene comillas o separadores inválidos.", code="CSV_RECORD")
    except UnicodeError:
        emit("error", message="El archivo de texto debe estar guardado en UTF-8.", code="ENCODING")
    except PermissionError:
        emit("error", message="Windows no permitió leer o guardar el archivo.", code="ACCESS")
    except OSError:
        emit("error", message="No se pudo leer o guardar el archivo. Revisá el acceso y el espacio disponible.", code="IO")
    except Exception:
        # Adapter exceptions may contain original text or paths. Never forward them as logs.
        emit("error", message="No se pudo procesar este documento con el motor local.", code="DOCUMENT")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
