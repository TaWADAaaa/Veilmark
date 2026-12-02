"""Registry of local, format-specific adapters used by the Veilmark worker."""

from __future__ import annotations

from pathlib import Path

import pymupdf
from lxml.etree import XMLSyntaxError

from format_base import Document, FormatError
from format_book import BookDocument
from format_image import EXTENSIONS as IMAGE_EXTS, ImageDocument
from format_legacy import MODERN as LEGACY, LegacyDocument, soffice
from format_mail import MailDocument
from format_office import EXTENSIONS as OFFICE_EXTS, OfficeDocument
from format_pdf import PdfDocument
from format_text import EXTENSIONS as TEXT_EXTS, open_text


SUPPORTED_EXTENSIONS = frozenset({"pdf", "eml", "epub"} | IMAGE_EXTS | OFFICE_EXTS | TEXT_EXTS | (set(LEGACY) if soffice() else set()))


def open_document(path, progress=lambda _p,_s: None) -> Document:
    path = Path(path)
    ext = path.suffix.lower().lstrip(".")
    if not path.is_file() or ext not in SUPPORTED_EXTENSIONS:
        raise FormatError("El archivo o la extensión no son compatibles con este lector local.")
    try:
        if ext == "pdf":
            return PdfDocument(path,progress)
        if ext == "eml":
            return MailDocument(path)
        if ext == "epub":
            return BookDocument(path,progress)
        if ext in LEGACY:
            return LegacyDocument(path,ext,progress)
        if ext in OFFICE_EXTS:
            return OfficeDocument(path,ext)
        if ext in IMAGE_EXTS:
            return ImageDocument(path,ext,progress)
        return open_text(path,ext)
    except (OSError,pymupdf.FileDataError,XMLSyntaxError) as err:
        raise FormatError("El documento está incompleto, dañado o no se puede leer.") from err
