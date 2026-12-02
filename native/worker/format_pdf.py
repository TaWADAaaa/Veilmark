"""PDF geometry, OCR and irreversible redaction on reconstructed pages."""

from __future__ import annotations

import io
import math
import os
import statistics
import sys
import threading
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import pymupdf as pdf
from PIL import Image, ImageDraw

from format_base import CAPSULE_NAME, Document, FormatError, capsule_value, check_stamp, file_stamp


PIXEL_LIMIT = 20_000_000
PAGE_LIMIT = 2500
RENDER_DPI = 156
CREATOR = "Veilmark Native PDF 2"
RAW_FLAGS = (pdf.TEXTFLAGS_RAWDICT & ~pdf.TEXT_PRESERVE_IMAGES) | pdf.TEXT_ACCURATE_BBOXES
OCR_LOCK = threading.Lock()
GLYPH_EQUIVALENTS = str.maketrans({"\xa0":" ","\xad":"-"})


def tessdata_path() -> str | None:
    engine = Path(__file__).resolve().parents[1] / "engine"
    candidates = [os.environ.get("VEILMARK_TESSDATA"), os.environ.get("TESSDATA_PREFIX"),
                  engine / "tessdata", Path(sys.executable).resolve().parent.parent / "tessdata"]
    for value in filter(None, candidates):
        path = Path(value)
        if all((path / f"{language}.traineddata").is_file() for language in ("eng", "spa")):
            return str(path)
    return None


def raster(page: pdf.Page, dpi: int = RENDER_DPI) -> pdf.Pixmap:
    area = page.rect.get_area()
    if not math.isfinite(area) or area < 1 or page.rect.width > 18000 or page.rect.height > 18000:
        raise FormatError("La página PDF tiene dimensiones inválidas o demasiado grandes.")
    scale = min(dpi / 72, math.sqrt(PIXEL_LIMIT / area))
    return page.get_pixmap(matrix=pdf.Matrix(scale, scale), colorspace=pdf.csRGB, alpha=False, annots=False)


def to_image(pixmap: pdf.Pixmap) -> Image.Image:
    return Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)


@dataclass
class Line:
    text: str
    boxes: list[pdf.Rect]
    size: float
    color: tuple[int, int, int]
    angle: int = 0

    @property
    def bounds(self) -> pdf.Rect:
        return range_bounds(self, 0, len(self.text))


def range_bounds(line: Line, start: int, end: int) -> pdf.Rect:
    useful = [line.boxes[index] for index in range(start, end)
              if not line.text[index].isspace() and not line.boxes[index].is_empty]
    if not useful:
        useful = line.boxes[start:end]
    bounds = pdf.Rect(useful[0])
    for box in useful[1:]:
        bounds.include_rect(box)
    return bounds


def pixel_box(box: pdf.Rect, frame: pdf.Rect, image: Image.Image, pad: float = 0) -> tuple[int, int, int, int]:
    x, y = image.width / frame.width, image.height / frame.height
    return (max(0, math.floor((box.x0-pad)*x)), max(0, math.floor((box.y0-pad)*y)),
            min(image.width, math.ceil((box.x1+pad)*x)), min(image.height, math.ceil((box.y1+pad)*y)))


def background(image: Image.Image, pixels: tuple[int, int, int, int]) -> tuple[int, int, int]:
    x0, y0, x1, y1 = pixels
    if x1 <= x0 or y1 <= y0:
        return (255, 255, 255)
    xs = [x0 + (x1-x0-1)*slot//8 for slot in range(9)]
    ys = [y0 + (y1-y0-1)*slot//5 for slot in range(6)]
    coords = [(x, y) for x in xs for y in (max(y0-2, 0), min(y1+1, image.height-1))]
    coords.extend((x, y) for y in ys for x in (max(x0-2, 0), min(x1+1, image.width-1)))
    values = [image.getpixel(coord) for coord in coords]
    return tuple(int(statistics.median(value[channel] for value in values)) for channel in range(3))


def visible(span: dict, region: pdf.Rect, image: Image.Image, frame: pdf.Rect, color: tuple[int, int, int]) -> bool:
    if span.get("alpha", 255) < 12 or not span.get("char_flags", 8) & 24:
        return False
    pixels = pixel_box(region, frame, image)
    if pixels[0] >= pixels[2] or pixels[1] >= pixels[3]:
        return False
    back = background(image, pixels)
    if sum(abs(a-b) for a, b in zip(back, color)) < 55:
        return False
    # Resampling a long thin span erases narrow glyph strokes. Test bounded
    # clips at the native render scale, including both ends and the middle.
    x0,y0,x1,y1 = pixels
    width, height = min(x1-x0,300), min(y1-y0,96)
    for fraction in (0,2,1):
        x = x0 + (x1-x0-width)*fraction//2
        y = y0 + (y1-y0-height)*fraction//2
        patch = image.crop((x,y,x+width,y+height))
        if any(sum(abs(a-b) for a,b in zip(value,color)) < 170 and
               sum(abs(a-b) for a,b in zip(value,back)) > 38 for value in patch.get_flattened_data()):
            return True
        if (width,height) == (x1-x0,y1-y0):
            break
    return False


def lines_of(page: pdf.Page, matrix: pdf.Matrix, image: Image.Image | None, frame: pdf.Rect) -> list[Line]:
    result = []
    for block in page.get_text("rawdict", flags=RAW_FLAGS, sort=True)["blocks"]:
        for raw in block.get("lines", []):
            chars, boxes, sizes, colors = [], [], [], []
            px, py = pdf.Point(*raw["dir"]) * matrix - pdf.Point(0, 0) * matrix
            angle = (round(math.degrees(math.atan2(-py, px)) / 90) * 90) % 360
            for span in raw["spans"]:
                color_number = span.get("color", 0)
                color = ((color_number >> 16) & 255, (color_number >> 8) & 255, color_number & 255)
                region = pdf.Rect(span["bbox"]) * matrix
                if image is not None and not visible(span, region, image, frame, color):
                    continue
                for char in span["chars"]:
                    text = char["c"]
                    box = (pdf.Rect(char["bbox"]) * matrix) & frame
                    if box.is_empty and not text.isspace():
                        continue
                    chars.extend(text)
                    boxes.extend([box] * len(text))
                if span["chars"]:
                    sizes.append(span["size"])
                    colors.append(color)
            if chars and "".join(chars).strip():
                point_size = max(4, min(100, statistics.median(sizes)))
                if image is None:
                    size = range_bounds(Line("".join(chars), boxes, point_size, colors[0]), 0, len(chars))
                    point_size = min(100, max(5, size.width if angle % 180 else size.height))
                result.append(Line("".join(chars), boxes, point_size, colors[0], angle))
    return result


def ocr_lines(pixmap: pdf.Pixmap, frame: pdf.Rect, data: str | None) -> list[Line]:
    if not data:
        raise FormatError("Faltan los datos OCR de español e inglés para leer esta página.")
    try:
        with OCR_LOCK:
            content = pixmap.pdfocr_tobytes(language="eng+spa", tessdata=data)
        with pdf.open("pdf", content) as recognized:
            page = recognized[0]
            return join_fragments(lines_of(page, pdf.Matrix(frame.width/page.rect.width, frame.height/page.rect.height), None, frame))
    except (RuntimeError, ValueError) as err:
        raise FormatError("El OCR no pudo leer la imagen de esta página.") from err


def overlap(a: pdf.Rect, b: pdf.Rect) -> float:
    size = min(a.get_area(), b.get_area())
    return (a & b).get_area() / size if size else 0


def join_fragments(lines: list[Line]) -> list[Line]:
    horizontal = sorted((line for line in lines if line.angle == 0),key=lambda line: (round(line.bounds.y0/6),line.bounds.x0))
    merged = [line for line in lines if line.angle != 0]
    for line in horizontal:
        current = line.bounds
        candidates = []
        for prior in merged[-24:]:
            if prior.angle != line.angle:
                continue
            box = prior.bounds
            height = min(box.height,current.height)
            baseline = abs((box.y0+box.y1-current.y0-current.y1)/2)
            if (height > 0 and baseline < height*.48 and current.x0 >= box.x0 and
                box.x1-height*3 <= current.x0 <= box.x1+height*.78):
                candidates.append((baseline,abs(current.x0-box.x1),prior))
        if not candidates:
            merged.append(line)
            continue
        prior = min(candidates,key=lambda item:item[:2])[2]
        left, right = prior.text.rstrip(),line.text.lstrip()
        if not left or not right or right in left:
            continue
        adjacent_mail = "@" in left.split()[-1] and left[-1] in ".@_-+"
        punctuation = right[0] in ".,:;!?])}" or left[-1] in "([{"
        space = "" if adjacent_mail or punctuation else " "
        position = len(line.text)-len(right)
        prior.text = left+space+right
        prior.boxes = prior.boxes[:len(left)] + ([pdf.Rect(current.x0,current.y0,current.x0,current.y1)] if space else []) + line.boxes[position:]
    return sorted(merged,key=lambda line: (round(line.bounds.y0/3),line.bounds.x0))


def merge_lines(native: list[Line], ocr: list[Line]) -> list[Line]:
    def canonical(value: str) -> str:
        return "".join(filter(str.isalnum, value.casefold()))

    native_tagged = [(line.bounds, canonical(line.text),line) for line in native]
    combined = list(native)
    for line in ocr:
        bounds, value = line.bounds, canonical(line.text)
        matches = [(box,known,entry) for box,known,entry in native_tagged if known and overlap(bounds,box) > .45]
        if any(value in known and bounds.get_area() <= box.get_area()*1.3 for box,known,_ in matches):
            continue
        accepted = [True] * len(line.text)
        for box,known,entry in matches:
            plain = line.text.casefold()
            literal = entry.text.strip().casefold()
            start = plain.find(literal) if len(plain) == len(line.text) and literal else -1
            if start >= 0 and overlap(box,range_bounds(line,start,start+len(literal))) > .40:
                accepted[start:start+len(literal)] = [False]*len(literal)
                continue
            if box.get_area() >= .65*bounds.get_area() and overlap(box,bounds) > .70 and known not in value:
                accepted = [False]*len(line.text)
                break
            for index,region in enumerate(line.boxes):
                if not region.is_empty and box.contains((region.tl+region.br)*.5):
                    accepted[index] = False
        start = 0
        while start < len(accepted):
            if not accepted[start]:
                start += 1
                continue
            end = start+1
            while end < len(accepted) and accepted[end]:
                end += 1
            text = line.text[start:end]
            if text.strip() and (not matches or any(char.isalnum() for char in text)):
                combined.append(Line(text,line.boxes[start:end],line.size,line.color,line.angle))
            start = end
    return join_fragments(combined)


@dataclass
class Fonts:
    standard: pdf.Font = None
    unicode: pdf.Font = None
    path: str | None = None

    def __post_init__(self) -> None:
        self.standard = pdf.Font("helv")
        engine = Path(__file__).resolve().parents[1] / "engine" / "fonts"
        system = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
        candidates = (engine / "LiberationSans-Regular.ttf", system / "arial.ttf",
                      Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
        self.path = next((str(path) for path in candidates if path.is_file()), None)
        if self.path:
            self.unicode = pdf.Font(fontfile=self.path)

    def for_text(self, value: str) -> tuple[pdf.Font, str, str | None]:
        # A standard simple font can encode Latin-1 directly. Some subsetted
        # Unicode fonts map the same glyph back to a nonbreaking space or hyphen.
        if all(0x20 <= ord(char) <= 0x7e or 0xa0 <= ord(char) <= 0xff for char in value):
            return self.standard, "helv", None
        if self.unicode and all(self.unicode.has_glyph(ord(char), fallback=False) for char in value):
            return self.unicode, "VeilmarkUnicode", self.path
        raise FormatError("Hay caracteres que la fuente PDF disponible no puede volver a escribir.")


def paint_text(page: pdf.Page, text: str, rect: pdf.Rect, line: Line, fonts: Fonts, *, hidden: bool = False,
               color: tuple[int, int, int] | None = None) -> None:
    text = text.strip()
    if not text or rect.is_empty:
        return
    if "\n" in text or "\r" in text:
        raise FormatError("Se agregó texto de varias líneas en una posición PDF de una sola línea.")
    font, name, path = fonts.for_text(text)
    width, height = (rect.height, rect.width) if line.angle % 180 else (rect.width, rect.height)
    advance = font.text_length(text, fontsize=1)
    if advance <= 0:
        return
    size = max(.4, min(line.size, max(height*1.12, 4), (width+.8) / advance))
    baseline = {
        0: (rect.x0, rect.y1 - max(0, (height-size)*.22)),
        90: (rect.x1, rect.y1),
        180: (rect.x1, rect.y0+size*.15),
        270: (rect.x0, rect.y0),
    }[line.angle]
    page.insert_text(baseline, text, fontname=name, fontfile=path, fontsize=size, rotate=line.angle,
                     color=tuple(value/255 for value in (color or line.color)), render_mode=3 if hidden else 0)


def draw_changes(image: Image.Image, frame: pdf.Rect, lines: list[Line], edits: list[list[dict]], pad: float = 1.1) -> list[list[tuple]]:
    plans = []
    for line, changes in zip(lines, edits):
        row = []
        for edit in changes:
            box = range_bounds(line, edit["start"], edit["end"])
            if box.is_empty:
                raise FormatError("No se pudo ubicar el texto seleccionado en la página.")
            pixels = pixel_box(box, frame, image, pad=pad)
            fill = background(image, pixels)
            ink = line.color if sum(abs(a-b) for a, b in zip(line.color, fill)) > 110 else (
                (24, 28, 38) if sum(fill) > 390 else (245, 245, 245))
            row.append((edit, box, pixels, fill, ink))
        plans.append(row)
    draw = ImageDraw.Draw(image)
    for row in plans:
        for _, _, (x0, y0, x1, y1), fill, _ in row:
            draw.rectangle((x0, y0, max(x0, x1-1), max(y0, y1-1)), fill=fill)
    return plans


class PdfDocument(Document):
    def __init__(self, path: Path, progress):
        super().__init__("pdf", [])
        self.path = path
        self.stamp = file_stamp(path)
        self.pages = []
        self.progress = progress
        data = tessdata_path()
        used_ocr = False
        with pdf.open(str(path), filetype="pdf") as source:
            if not source.is_pdf or source.needs_pass or source.is_repaired or not 0 < source.page_count <= PAGE_LIMIT:
                raise FormatError("El PDF está cifrado, tiene problemas de estructura o supera el máximo de páginas.")
            meta = source.metadata or {}
            key = meta.get("keywords", "")
            self.capsule = capsule_value(key[len(CAPSULE_NAME)+1:]) if key.startswith(CAPSULE_NAME+":") else None
            for number, page in enumerate(source, 1):
                pm = raster(page)
                image = to_image(pm)
                lines = lines_of(page, page.rotation_matrix, image, page.rect)
                if not lines or page.get_image_info():
                    if not data and not lines:
                        raise FormatError("Este PDF necesita los archivos OCR de español e inglés.")
                    if data:
                        lines = merge_lines(lines, ocr_lines(pm, page.rect, data))
                        used_ocr = True
                    elif "Hay imágenes sin revisar mediante OCR." not in self.warnings:
                        self.warnings.append("Hay imágenes sin revisar mediante OCR.")
                self.pages.append(lines)
                self.blocks.extend(line.text for line in lines)
                progress(number/source.page_count*100, f"Leyendo página {number} de {source.page_count}…")
        check_stamp(path,self.stamp)
        self.warnings.append("El PDF conserva el aspecto de la página renderizada y agrega una capa seleccionable. Se omiten formularios, vínculos, adjuntos y metadatos del original.")
        if used_ocr:
            self.warnings.append("Se usó OCR en páginas con imágenes. Revisá el reconocimiento de texto antes de compartir.")

    def _write(self, path, edits, updated, capsule):
        check_stamp(self.path,self.stamp)
        font = Fonts()
        offset = 0
        expected_paint = []
        with pdf.open(str(self.path), filetype="pdf") as source, pdf.open() as output:
            for index, lines in enumerate(self.pages):
                page = source[index]
                frame = page.rect
                image = to_image(raster(page))
                out_page = output.new_page(width=frame.width, height=frame.height)
                changes = draw_changes(image, frame, lines, edits[offset:offset+len(lines)])
                expected_paint.append([item[0]["value"].strip() for row in changes for item in row if item[0]["value"].strip()])
                offset += len(lines)
                payload = io.BytesIO()
                image.save(payload, format="PNG")
                out_page.insert_image(frame, stream=payload.getvalue())
                for line, row in zip(lines, changes):
                    cursor = 0
                    for edit, box, _, _, ink in row:
                        if cursor < edit["start"]:
                            paint_text(out_page, line.text[cursor:edit["start"]], range_bounds(line, cursor, edit["start"]), line, font, hidden=True)
                        paint_text(out_page, edit["value"], box, line, font, color=ink)
                        cursor = edit["end"]
                    if cursor < len(line.text):
                        paint_text(out_page, line.text[cursor:], range_bounds(line, cursor, len(line.text)), line, font, hidden=True)
            meta = {"creator": CREATOR, "producer": "Veilmark"}
            if capsule:
                meta["keywords"] = CAPSULE_NAME+":"+capsule
            output.set_metadata(meta)
            output.save(str(path), garbage=4, clean=True, deflate=True, deflate_images=True, use_objstms=1)
        check_stamp(self.path,self.stamp)
        self._published = (tuple(updated), expected_paint)
        return bool(capsule)

    def _verify(self, path, capsule):
        with pdf.open(str(path), filetype="pdf") as output:
            if output.is_repaired or output.page_count != len(self.pages) or not output.is_pdf:
                raise FormatError("El PDF generado no se pudo verificar.")
            if capsule and output.metadata.get("keywords") != CAPSULE_NAME+":"+capsule:
                raise FormatError("No se pudo verificar la cápsula del PDF generado.")

    def verify_published(self, path, expected_blocks, capsule, progress):
        self._verify(path, capsule)
        blocks, expected_paint = self._published
        if tuple(expected_blocks) != blocks:
            raise FormatError("Los bloques PDF de salida no coinciden con la edición prevista.")
        with pdf.open(str(path), filetype="pdf") as output:
            for index, page in enumerate(output):
                if not page.get_image_info() or page.first_annot or page.first_widget or page.get_links():
                    raise FormatError("El PDF generado contiene una capa visual incompleta o elementos no previstos.")
                visible_text = "\n".join("".join(chr(character[0]) for character in span["chars"]).translate(GLYPH_EQUIVALENTS)
                                         for span in page.get_texttrace() if span["type"] != 3)
                expected = Counter(value.translate(GLYPH_EQUIVALENTS) for value in expected_paint[index])
                if any(visible_text.count(value) < count for value,count in expected.items()):
                    raise FormatError("No se pudo verificar el texto reemplazado en el PDF generado.")
                progress((index+1)/output.page_count*100,"Verificando las páginas PDF…")
        return list(blocks), capsule, self.warnings
