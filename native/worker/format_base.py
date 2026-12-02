"""Document adapter utilities and atomic output validation."""

from __future__ import annotations

import os
import re
import tempfile
from dataclasses import dataclass, field
from pathlib import Path


MAX_CAPSULE_CHARS = 2_000_000
CAPSULE_NAME = "Veilmark2"
CAPSULE_PATTERN = re.compile(r"[A-Za-z0-9_-]{1," + str(MAX_CAPSULE_CHARS) + r"}\Z")


class FormatError(ValueError):
    """Recoverable input or export error shown by the worker."""


def capsule_value(value: object) -> str | None:
    return value if isinstance(value, str) and CAPSULE_PATTERN.fullmatch(value) else None


def file_stamp(path: Path) -> tuple[int, int, int, int]:
    attributes = path.stat()
    return attributes.st_dev, attributes.st_ino, attributes.st_size, attributes.st_mtime_ns


def check_stamp(path: Path, expected: tuple[int, int, int, int]) -> None:
    if file_stamp(path) != expected:
        raise FormatError("El archivo original cambió durante el proceso. Volvé a abrirlo antes de exportar.")


def replace_ranges(text: str, edits: list[dict]) -> str:
    cursor = 0
    pieces = []
    for edit in edits:
        start, end, value = edit["start"], edit["end"], edit["value"]
        if type(start) is not int or type(end) is not int or start < cursor or not start < end <= len(text):
            raise FormatError("Las posiciones de reemplazo se superponen o están fuera del documento.")
        if not isinstance(value, str):
            raise FormatError("El reemplazo del documento debe ser texto.")
        pieces.extend((text[cursor:start], value))
        cursor = end
    pieces.append(text[cursor:])
    return "".join(pieces)


@dataclass
class Document:
    ext: str
    blocks: list[str]
    warnings: list[str] = field(default_factory=list)
    capsule: str | None = None
    hints: list[dict] = field(default_factory=list)

    def save(self, output_path: Path, edits: list[list[dict]], capsule: str | None = None) -> bool:
        if len(edits) != len(self.blocks):
            raise FormatError("La cantidad de bloques de edición no coincide con el documento.")
        if capsule is not None and not capsule_value(capsule):
            raise FormatError("La cápsula de restauración no tiene un formato válido o supera el máximo.")
        updated = [replace_ranges(text, edit) if edit else text for text, edit in zip(self.blocks, edits)]
        output = Path(output_path)
        if output.suffix.lower().lstrip(".") != self.ext:
            raise FormatError("La extensión de salida debe coincidir con el formato generado.")
        with tempfile.NamedTemporaryFile(prefix=".veilmark-", suffix=output.suffix, dir=output.parent, delete=False) as stream:
            staged = Path(stream.name)
        try:
            embedded = bool(self._write(staged, edits, updated, capsule))
            self._verify(staged, capsule if embedded else None)
            os.replace(staged, output)
        finally:
            staged.unlink(missing_ok=True)
        return embedded

    def _write(self, path: Path, edits: list[list[dict]], updated: list[str], capsule: str | None) -> bool:
        raise NotImplementedError

    def _verify(self, path: Path, capsule: str | None) -> None:
        if not path.stat().st_size and any(self.blocks):
            raise FormatError("La salida del documento quedó vacía.")
