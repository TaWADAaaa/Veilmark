"""Offline detection and exact marker transformations using Python text offsets."""

from __future__ import annotations

from bisect import bisect_right
from collections import Counter, defaultdict, deque
from dataclasses import dataclass
from functools import lru_cache
import json
import os
from pathlib import Path
from queue import Queue, Empty
import re
import subprocess
import threading
import unicodedata

from capsule import Item, MAX_CAPSULE_CHARS, MAX_MAP_ITEMS, MAX_OCCURRENCES, MAX_VALUE_CHARS

WORKER = Path(__file__).resolve().parent
NODE = WORKER.parent / "engine" / "node" / "node.exe"
NODE_READ_LIMIT = 20_000_000
BODY_CHARS = 300_000
CONTEXT_CHARS = 65_536
MAX_BLOCKS = 250_000
MAX_SPANS = 300_000

DETECTOR_LABELS = {
    "email": "CORREO", "name": "NOMBRE", "dni": "DNI", "tax": "CUIT", "phone": "TELÉFONO",
    "address": "DIRECCIÓN", "passport": "PASAPORTE", "bank": "BANCO", "birth": "NACIMIENTO",
    "id": "ID", "case": "EXPEDIENTE", "credential": "ACCESO", "data": "DATO",
}
MARKER_NAME = {
    "NOMBRE": ("nombre", "persona", "name", "person", "nom", "full name"),
    "DNI": ("dni", "national id", "documento", "documento de identidad"),
    "CORREO": ("correo", "correo electrónico", "email", "e-mail", "mail", "courriel"),
    "CUIT": ("cuit", "cuil", "cuit/cuil", "cuil/cuit", "tax id"),
    "TELÉFONO": ("teléfono", "phone", "telephone", "celular", "móvil"),
    "DIRECCIÓN": ("dirección", "domicilio", "address", "adresse", "endereço"),
    "PASAPORTE": ("pasaporte", "passport", "passeport"),
    "BANCO": ("banco", "bank", "dato bancario", "bank data", "cuenta"),
    "NACIMIENTO": ("nacimiento", "fecha de nacimiento", "date of birth", "birth date", "dob"),
    "ID": ("id", "identificador", "identity", "identificación"),
    "EXPEDIENTE": ("expediente", "case id", "case", "docket"),
    "ACCESO": ("acceso", "credencial", "credential", "clave", "password", "access", "secret"),
    "DATO": ("dato", "data", "dato personal", "private data"),
}
CUES = {
    "nombre": "Nombre", "nombres": "Nombres", "apellido": "Apellido", "apellidos": "Apellidos",
    "titular": "Titular", "full name": "Nombre completo", "nombre completo": "Nombre completo",
    "nombres y apellidos": "Nombre completo", "name": "Nombre", "first name": "Nombre", "last name": "Apellido",
    "dni": "DNI", "d.n.i.": "DNI", "documento": "DNI", "documento nacional de identidad": "DNI",
    "documento de identidad": "DNI", "national id": "DNI",
    "numero de documento": "DNI", "cuit": "CUIT", "cuil": "CUIL", "tax id": "CUIT",
    "telefono": "Teléfono", "phone": "Teléfono", "phone number": "Teléfono", "celular": "Teléfono",
    "direccion": "Dirección", "domicilio": "Dirección", "address": "Dirección", "street address": "Dirección",
    "pasaporte": "Pasaporte", "passport": "Pasaporte", "ssn": "SSN", "cbu": "CBU", "cvu": "CVU",
    "alias bancario": "Alias bancario", "iban": "IBAN", "fecha de nacimiento": "Fecha de nacimiento",
    "date of birth": "Fecha de nacimiento", "birth date": "Fecha de nacimiento",
    "expediente": "Expediente", "case id": "Expediente", "legajo": "Legajo",
    "password": "Password", "contrasena": "Password", "passwd": "Password", "pwd": "Password",
    "db password": "Password", "clave de acceso": "Password", "api key": "API Key", "x api key": "API Key",
    "secret key": "Secret Key", "access token": "Access Token", "auth token": "Auth Token",
    "bearer token": "Bearer Token", "refresh token": "Refresh Token", "client secret": "Client Secret",
    "autorizacion": "Authorization", "authorization": "Authorization", "private key": "Private Key",
    "clave privada": "Private Key", "connection string": "Connection String", "database url": "Database URL",
    "cadena de conexion": "Connection String", "pin": "PIN", "cvv": "CVV", "cvc": "CVC",
}
TOKEN = re.compile(
    r"[\[［【⟦〔]{1,2}[ \t\r\n\u00A0]{0,8}([^\]\[］】⟧〕\d\r\n]{1,38}?)"
    r"[ \t\r\n\u00A0:‐‑–—-]{1,12}([0-9０-９]{1,6})[ \t\r\n\u00A0]{0,8}[\]］】⟧〕]{1,2}"
)
REGISTRATION = re.compile(
    r"(?i:\b(?:registro|registration(?:[ \t]+number)?)(?:[ \t]+(?:n[úu]mero|n[°º.]?|nro\.?))?)"
    r"[ :\t\u00a0]+([A-Z]{2,6}[-\u00ad‐‑–]\d{4}[-\u00ad‐‑–]\d{4,12})(?![\w\-‐‑–])"
)
REPEAT_PUNCTUATION = str.maketrans({"\u00ad":"-", "‐":"-", "‑":"-", "–":"-", "—":"-", "’":"'"})
MAX_REPEAT_LENGTH = 512
MAX_REPEAT_INDEX = 450_000


class PrivacyError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Match:
    start: int
    end: int
    type: str
    trusted: bool = False


@dataclass(frozen=True, slots=True)
class Reference:
    start: int
    end: int
    id: str
    label: str


def fold(value: str) -> str:
    text = unicodedata.normalize("NFKD", value).casefold()
    text = "".join(char for char in text if not unicodedata.combining(char))
    return " ".join(re.sub(r"[_‐‑–—-]", " ", text).strip().rstrip(":").split())


ALIASES = {fold(alias): label for label, variants in MARKER_NAME.items() for alias in variants}


def hint_for(value: str) -> str | None:
    return CUES.get(fold(value)) if isinstance(value, str) and len(value) <= 100 else None


def references(text: str):
    for match in TOKEN.finditer(text):
        label = ALIASES.get(fold(match[1]))
        if label:
            number = int(unicodedata.normalize("NFKC", match[2]))
            yield Reference(match.start(), match.end(), str(number).zfill(2), label)


def marker(label: str, id_: str) -> str:
    return f"[{label} {id_}]"


def utf16_positions(text: str, offsets: set[int]) -> dict[int, int]:
    if not offsets:
        return {}
    if text.isascii():
        return {offset: offset for offset in offsets if 0 <= offset <= len(text)}
    requested = iter(sorted(offsets))
    target = next(requested, None)
    result, units = {}, 0
    for index, char in enumerate(text):
        while target is not None and target <= units:
            if target == units:
                result[target] = index
            target = next(requested, None)
        if target is None:
            return result
        units += 2 if ord(char) > 0xFFFF else 1
    while target is not None and target <= units:
        if target == units:
            result[target] = len(text)
        target = next(requested,None)
    return result


class Detector:
    def __init__(self, node: Path = NODE):
        self.node = node
        self.process = None
        self.answers = Queue(maxsize=1)

    def __enter__(self):
        if not self.node.is_file():
            raise PrivacyError("Falta el motor de detección de Veilmark. Repará la instalación.")
        environment = dict(os.environ)
        for key in ("NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS"):
            environment.pop(key, None)
        try:
            self.process = subprocess.Popen(
                [str(self.node), str(WORKER / "pii-server.cjs")],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env=environment, cwd=WORKER, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError:
            raise PrivacyError("No se pudo iniciar el detector local.") from None
        threading.Thread(target=self._read, daemon=True).start()
        return self

    def _read(self):
        pipe = self.process.stdout
        try:
            while True:
                line = pipe.readline(NODE_READ_LIMIT + 1)
                if not line or len(line) > NODE_READ_LIMIT:
                    self.answers.put(None)
                    break
                self.answers.put(line)
        except (OSError, ValueError):
            try:
                self.answers.put_nowait(None)
            except Exception:
                pass

    def __exit__(self, *_):
        if self.process is not None:
            try:
                self.process.stdin.close()
                self.process.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait()
            finally:
                self.process.stdout.close()
                self.process = None

    def batch(self, texts: list[str], cues: list[str | None]) -> list[list[Match]]:
        payload = {"items": [{"text": text, **({"cue": cue} if cue else {})} for text, cue in zip(texts, cues, strict=True)]}
        try:
            self.process.stdin.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
            self.process.stdin.flush()
            line = self.answers.get(timeout=45)
            result = json.loads(line) if line else None
        except (OSError, ValueError, TypeError, Empty):
            raise PrivacyError("El detector local no pudo revisar este bloque de texto.") from None
        if not isinstance(result, dict) or not result.get("ok") or len(result.get("blocks", [])) != len(texts):
            raise PrivacyError("El detector local devolvió una respuesta incompleta.")

        def parse(text, rows):
            if len(rows) > MAX_SPANS:
                raise PrivacyError("Este bloque contiene demasiadas referencias para revisarlo.")
            valid = [row for row in rows if isinstance(row, dict) and type(row.get("start")) is int
                     and type(row.get("end")) is int and row["start"] < row["end"]
                     and row.get("type") in DETECTOR_LABELS]
            points = utf16_positions(text, {row[key] for row in valid for key in ("start", "end")})
            return [Match(points[row["start"]], points[row["end"]], row["type"], bool(row.get("hint")))
                    for row in valid if row["start"] in points and row["end"] in points]

        return [parse(text, rows) for text, rows in zip(texts, result["blocks"], strict=True)]

    def analyze(self, blocks: list[str], hints=(), progress=lambda _p: None, *, adjacent=True) -> list[list[Match]]:
        if len(blocks) > MAX_BLOCKS:
            raise PrivacyError("El documento tiene demasiados bloques de texto.")
        grouped = [[] for _ in blocks]
        cues = {}
        for hint in hints or ():
            if not isinstance(hint, dict) or type(hint.get("block")) is not int:
                continue
            index = hint["block"]
            if not 0 <= index < len(blocks):
                continue
            cue = hint_for(hint.get("label"))
            if cue:
                cues[index] = cue
            if (type(hint.get("start")) is int and type(hint.get("end")) is int
                    and 0 <= hint["start"] < hint["end"] <= len(blocks[index])
                    and hint.get("type") in DETECTOR_LABELS):
                grouped[index].append(Match(hint["start"], hint["end"], hint["type"], True))
        if adjacent:
            for index in range(1, len(blocks)):
                cue = hint_for(blocks[index - 1])
                if index not in cues and cue and blocks[index].strip() and not hint_for(blocks[index]):
                    cues[index] = cue

        queue = []
        weight, processed, count = 0, 0, sum(map(len,grouped))
        total = max(sum(map(len, blocks)), 1)

        def run():
            nonlocal weight, processed, count
            if not queue:
                return
            answers = self.batch([item[0] for item in queue], [item[1] for item in queue])
            for (_text, _cue, idx, start, left, right), hits in zip(queue, answers, strict=True):
                kept = [Match(hit.start + start, hit.end + start, hit.type, hit.trusted)
                        for hit in hits if left <= hit.start + start < right]
                count += len(kept)
                if count > MAX_SPANS:
                    raise PrivacyError("El documento contiene demasiadas referencias para revisarlo.")
                grouped[idx].extend(kept)
                processed += right - left
            queue.clear()
            weight = 0
            progress(min(1.0, processed / total))

        for index, block in enumerate(blocks):
            for left in range(0, len(block), BODY_CHARS):
                right = min(len(block), left + BODY_CHARS)
                start = max(0, left - CONTEXT_CHARS)
                end = min(len(block), right + CONTEXT_CHARS)
                sample = block[start:end]
                if weight + len(sample) > 500_000 or len(queue) >= 256:
                    run()
                queue.append((sample, cues.get(index) if left == 0 and len(block) <= BODY_CHARS else None,
                              index, start, left, right))
                weight += len(sample)
        run()
        for index, block in enumerate(blocks):
            grouped[index] = nonoverlapping(grouped[index], references(block))
        return grouped


def nonoverlapping(hits, literal_markers) -> list[Match]:
    spans = list(hits)
    spans.extend(Match(hit.start, hit.end, "data", True) for hit in literal_markers)
    if len(spans) > MAX_SPANS:
        raise PrivacyError("El documento contiene demasiadas referencias para revisarlo.")
    spans.sort(key=lambda item: (item.start, -item.end))
    result = []
    for hit in spans:
        if result and hit.start < result[-1].end:
            previous = result[-1]
            # Cover the union, including a partly overlapping credential or literal reference.
            kind = max((previous, hit), key=lambda item: (item.type == "credential", item.type == "data",
                                                         item.trusted, item.end - item.start)).type
            result[-1] = Match(previous.start, max(previous.end, hit.end), kind, previous.trusted or hit.trusted)
        else:
            result.append(hit)
    return result


@lru_cache(maxsize=4096)
def _repeat_char(character: str) -> str:
    value = unicodedata.normalize("NFKD",character.casefold()).translate(REPEAT_PUNCTUATION)
    return "".join(item for item in value if not unicodedata.category(item).startswith("M"))


def _repeat_chars(text: str):
    previous_space = False
    for offset, character in enumerate(text):
        if character.isascii():
            projected = character.lower()
        else:
            projected = _repeat_char(character)
        for item in projected:
            if item.isspace():
                if not previous_space:
                    yield " ",offset
                previous_space = True
            else:
                yield item,offset
                previous_space = False


def _word_character(character: str) -> bool:
    return character.isalnum() or character == "_" or unicodedata.category(character).startswith("M")


def _complete_occurrence(text: str, start: int, end: int) -> bool:
    if start and _word_character(text[start-1]) and _word_character(text[start]):
        return False
    if end < len(text) and _word_character(text[end-1]) and _word_character(text[end]):
        return False
    joiners = "-‐‑–—'’"
    if start >= 2 and text[start-1] in joiners and _word_character(text[start-2]) and _word_character(text[start]):
        return False
    return not (end+1 < len(text) and text[end] in joiners and _word_character(text[end+1]) and _word_character(text[end-1]))


def _repeatable(value: str, kind: str) -> str:
    if not 2 <= len(value) <= MAX_REPEAT_LENGTH or kind == "data":
        return ""
    key = "".join(item for item,_offset in _repeat_chars(value)).strip()
    if kind == "name":
        words = re.findall(r"[^\W\d_]+",key)
        return key if len(words) >= 2 and sum(map(len,words)) >= 6 else ""
    return key if sum(not char.isspace() for char in key) >= 7 else ""


def _repeat_index(patterns):
    branches, fallback, outputs = [{}], [0], [[]]
    for pattern in patterns:
        state = 0
        for letter in pattern:
            found = branches[state].get(letter)
            if found is None:
                found = len(branches)
                branches[state][letter] = found
                branches.append({})
                fallback.append(0)
                outputs.append([])
            state = found
        outputs[state].append(pattern)
    pending = deque(branches[0].values())
    while pending:
        state = pending.popleft()
        for letter,following in branches[state].items():
            prior = fallback[state]
            while prior and letter not in branches[prior]:
                prior = fallback[prior]
            fallback[following] = branches[prior].get(letter,0)
            outputs[following].extend(outputs[fallback[following]])
            pending.append(following)
    return branches,fallback,outputs


def propagate_repeated(blocks: list[str], matches: list[list[Match]]) -> list[list[Match]]:
    """Apply a detected value to standalone repeats, retaining their exact spelling."""
    candidates = defaultdict(dict)
    result = []
    for block,hits in zip(blocks,matches,strict=True):
        seed = list(hits)
        seed.extend(Match(*found.span(1),"id",True) for found in REGISTRATION.finditer(block))
        seed = nonoverlapping(seed,())
        result.append(seed)
        for hit in seed:
            value = block[hit.start:hit.end]
            key = _repeatable(value,hit.type)
            if key:
                exact = candidates[key].setdefault(hit.type,set())
                if hit.type == "credential":
                    exact.add(value)
    patterns = {key:next(iter(kinds.items())) for key,kinds in candidates.items() if len(kinds) == 1}
    if not patterns:
        return result
    if len(patterns) > MAX_MAP_ITEMS or sum(map(len,patterns)) > MAX_REPEAT_INDEX:
        raise PrivacyError("Hay demasiados datos distintos para revisar todas sus repeticiones. Dividí el documento.")
    branches,fallback,outputs = _repeat_index(patterns)
    longest = max(map(len,patterns))
    count = sum(map(len,result))
    for block,hits in zip(blocks,result,strict=True):
        if not block:
            continue
        offsets = deque(maxlen=longest)
        state, additional = 0, []
        starts = [hit.start for hit in hits]
        for letter,point in _repeat_chars(block):
            offsets.append(point)
            while state and letter not in branches[state]:
                state = fallback[state]
            state = branches[state].get(letter,0)
            if not outputs[state]:
                continue
            end = point+1
            while end < len(block) and unicodedata.category(block[end]).startswith("M"):
                end += 1
            for key in outputs[state]:
                start = offsets[-len(key)]
                if not _complete_occurrence(block,start,end):
                    continue
                kind,exact = patterns[key]
                if kind == "credential" and block[start:end] not in exact:
                    continue
                prior = bisect_right(starts,start)-1
                if prior >= 0 and end <= hits[prior].end:
                    continue
                additional.append(Match(start,end,kind))
                count += 1
                if count > MAX_SPANS:
                    raise PrivacyError("Hay demasiadas repeticiones de datos para proteger este documento. Dividilo en partes.")
        if additional:
            hits[:] = nonoverlapping(hits+additional,())
    return result


class Protector:
    def __init__(self, exclusions=()):
        self.exclusions = frozenset(exclusions)
        self.by_value = {}
        self.counts = Counter()
        self.size = 0
        self.total = 0

    def edits(self, block: str, hits: list[Match]) -> list[dict]:
        edits = []
        for hit in hits:
            value = block[hit.start:hit.end]
            if value not in self.by_value:
                if len(value) > MAX_VALUE_CHARS or len(self.by_value) >= MAX_MAP_ITEMS:
                    raise PrivacyError("El mapa de recuperación es demasiado grande. Dividí el documento en partes más chicas.")
                self.size += len(value.encode("utf-8")) + 24
                if self.size > MAX_CAPSULE_CHARS * 3 // 4:
                    raise PrivacyError("El mapa de recuperación es demasiado grande. Dividí el documento en partes más chicas.")
                self.by_value[value] = (str(len(self.by_value) + 1).zfill(2), DETECTOR_LABELS.get(hit.type, "DATO"))
            id_, label = self.by_value[value]
            if id_ in self.exclusions:
                continue
            self.counts[value] += 1
            self.total += 1
            if self.total > MAX_OCCURRENCES:
                raise PrivacyError("Hay demasiadas referencias sensibles. Dividí el documento en partes más chicas.")
            edits.append({"start": hit.start, "end": hit.end, "value": marker(label, id_)})
        return edits

    def items(self) -> tuple[Item, ...]:
        return tuple(Item(id_, label, value, self.counts[value]) for value, (id_, label) in self.by_value.items()
                     if self.counts[value])


class Restorer:
    def __init__(self, items: tuple[Item, ...]):
        self.items = {item.id: item for item in items}
        self.seen = Counter()
        self.bad = set()
        self.unknown = 0
        self.total = 0

    def scan(self, text: str, stop: int | None = None):
        for ref in references(text):
            if stop is not None and ref.start >= stop:
                break
            item = self.items.get(ref.id)
            if item is None:
                self.unknown += 1
            elif ref.label not in (item.label, "DATO") and item.label != "DATO":
                self.bad.add(ref.id)
            else:
                self.seen[ref.id] = min(item.count + 1, self.seen[ref.id] + 1)

    def edits(self, text: str, stop: int | None = None) -> list[dict]:
        result = []
        for ref in references(text):
            if stop is not None and ref.start >= stop:
                break
            item = self.items.get(ref.id)
            if item and ref.id not in self.bad and 0 < self.seen[ref.id] <= item.count:
                result.append({"start": ref.start, "end": ref.end, "value": item.value})
                self.total += 1
        return result

    def missing(self) -> list[dict]:
        result = []
        for id_, item in self.items.items():
            found = self.seen[id_]
            reason = "label" if id_ in self.bad else "duplicate" if found > item.count else "missing"
            absent = item.count if reason != "missing" else item.count - found
            if absent:
                result.append({"id": id_, "label": item.label, "count": absent, "reason": reason})
        return result


def replace(text: str, edits: list[dict]) -> str:
    parts = []
    end = 0
    for edit in edits:
        parts.extend((text[end:edit["start"]], edit["value"]))
        end = edit["end"]
    return "".join(parts) + text[end:]
