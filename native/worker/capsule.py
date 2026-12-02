"""Veilmark v2 public authenticated recovery capsule. Secret keys never enter it."""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
from dataclasses import dataclass

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

VERSION = 2
MAGIC = b"VMCP\x02"
HEADER_SIZE = len(MAGIC) + 16
NONCE_SIZE = 12
MAX_CAPSULE_CHARS = 2_000_000
MAX_MAP_ITEMS = 30_000
MAX_VALUE_CHARS = 65_536
MAX_OCCURRENCES = 300_000
PUBLIC_ID = re.compile(r"[0-9A-F]{32}\Z")
EXTENSION = re.compile(r"[a-z0-9][a-z0-9_-]{0,19}\Z")
MARKER_ID = re.compile(r"(?:0[1-9]|[1-9][0-9]{1,5})\Z")
LABELS = frozenset({
    "NOMBRE", "DNI", "CORREO", "CUIT", "TELÉFONO", "DIRECCIÓN", "PASAPORTE",
    "BANCO", "NACIMIENTO", "ID", "EXPEDIENTE", "ACCESO", "DATO",
})
TRANSPORT = re.compile(r"[A-Za-z0-9_-]+\Z")
AAD_PREFIX = b"Veilmark native recovery/GCM v2\x00"


class CapsuleError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Item:
    id: str
    label: str
    value: str
    count: int


@dataclass(frozen=True, slots=True)
class RecoveryMap:
    job_id: str
    source_format: str
    items: tuple[Item, ...]


def validate_job_id(job_id: str) -> str:
    if not isinstance(job_id, str) or not PUBLIC_ID.fullmatch(job_id):
        raise CapsuleError("El identificador del trabajo no es válido.")
    return job_id


def decode_key(value: str) -> bytes:
    if not isinstance(value, str) or len(value) not in (43, 44):
        raise CapsuleError("La llave privada del trabajo no es válida.")
    try:
        key = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        raise CapsuleError("La llave privada del trabajo no es válida.") from None
    if len(key) != 32:
        raise CapsuleError("La llave privada del trabajo no es válida.")
    return key


def _decode(capsule: str) -> bytes:
    if (not isinstance(capsule, str) or len(capsule) > MAX_CAPSULE_CHARS or len(capsule) < 66
            or not TRANSPORT.fullmatch(capsule)):
        raise CapsuleError("La cápsula de recuperación no es válida.")
    try:
        data = base64.b64decode(capsule + "=" * (-len(capsule) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        raise CapsuleError("La cápsula de recuperación no es válida.") from None
    # Require one canonical encoding so that an altered final base64 character is not ignored.
    if (not data.startswith(MAGIC) or len(data) < HEADER_SIZE + NONCE_SIZE + 16
            or base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii") != capsule):
        raise CapsuleError("La cápsula de recuperación no es válida.")
    return data


def capsule_job_id(capsule: str) -> str:
    """Identify the advertised job. The header is trusted only after opening with the key."""
    return _decode(capsule)[len(MAGIC):HEADER_SIZE].hex().upper()


def _validated(job_id: str, source_format: str, items: tuple[Item, ...]) -> RecoveryMap:
    validate_job_id(job_id)
    if not isinstance(source_format, str) or not EXTENSION.fullmatch(source_format) or len(items) > MAX_MAP_ITEMS:
        raise CapsuleError("El mapa de recuperación no tiene un formato válido.")
    ids, values = set(), set()
    occurrence_count = 0
    for item in items:
        if (not isinstance(item.id, str) or not MARKER_ID.fullmatch(item.id) or item.id in ids
                or not isinstance(item.label, str) or item.label not in LABELS
                or not isinstance(item.value, str) or not 0 < len(item.value) <= MAX_VALUE_CHARS
                or item.value in values or type(item.count) is not int or not 0 < item.count <= MAX_OCCURRENCES):
            raise CapsuleError("El mapa de recuperación contiene una referencia inválida.")
        occurrence_count += item.count
        if occurrence_count > MAX_OCCURRENCES:
            raise CapsuleError("El mapa supera el máximo de referencias permitido.")
        ids.add(item.id)
        values.add(item.value)
    return RecoveryMap(job_id, source_format, items)


def seal(key: bytes, job_id: str, source_format: str, items: tuple[Item, ...]) -> str:
    data = _validated(job_id, source_format, items)
    header = MAGIC + bytes.fromhex(data.job_id)
    body = json.dumps({
        "version": VERSION, "jobId": data.job_id, "format": data.source_format,
        "items": [[item.id, item.label, item.value, item.count] for item in data.items],
    }, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    raw_size = HEADER_SIZE + NONCE_SIZE + len(body) + 16
    if ((raw_size * 4 + 2) // 3) > MAX_CAPSULE_CHARS:
        raise CapsuleError("El mapa de recuperación es demasiado grande. Dividí el documento en partes más chicas.")
    nonce = os.urandom(NONCE_SIZE)
    encrypted = AESGCM(key).encrypt(nonce, body, AAD_PREFIX + header)
    return base64.urlsafe_b64encode(header + nonce + encrypted).rstrip(b"=").decode("ascii")


def open_capsule(key: bytes, job_id: str, capsule: str) -> RecoveryMap:
    validate_job_id(job_id)
    data = _decode(capsule)
    header = data[:HEADER_SIZE]
    if header[len(MAGIC):].hex().upper() != job_id:
        raise CapsuleError("La cápsula corresponde a otro trabajo.")
    try:
        body = AESGCM(key).decrypt(data[HEADER_SIZE:HEADER_SIZE + NONCE_SIZE],
                                   data[HEADER_SIZE + NONCE_SIZE:], AAD_PREFIX + header)
    except InvalidTag:
        raise CapsuleError("La llave no corresponde a esta cápsula o la cápsula fue modificada.") from None
    try:
        decoded = json.loads(body)
        rows = decoded["items"]
        if (decoded["version"] != VERSION or decoded["jobId"] != job_id
                or not isinstance(rows, list) or len(rows) > MAX_MAP_ITEMS
                or any(not isinstance(item, list) or len(item) != 4 for item in rows)):
            raise ValueError
        return _validated(job_id, decoded["format"], tuple(Item(*row) for row in rows))
    except (ValueError, TypeError, KeyError, RecursionError, UnicodeError):
        raise CapsuleError("La cápsula recuperada no tiene un mapa válido.") from None
