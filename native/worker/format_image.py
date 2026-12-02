"""OCR and irreversible, same-format raster image editing."""

from __future__ import annotations

import os
from pathlib import Path

import pymupdf as pdf
from PIL import Image, ImageDraw, ImageFont, ImageOps, PngImagePlugin, TiffImagePlugin, UnidentifiedImageError

from format_base import CAPSULE_NAME, Document, FormatError, capsule_value, check_stamp, file_stamp
from format_pdf import draw_changes, ocr_lines, tessdata_path


FORMATS = {"png":"PNG", "jpg":"JPEG", "jpeg":"JPEG", "jfif":"JPEG", "bmp":"BMP", "webp":"WEBP",
           "gif":"GIF", "tif":"TIFF", "tiff":"TIFF"}
EXTENSIONS = set(FORMATS)
FRAMES_LIMIT = 32
FRAME_PIXELS = 18_000_000
TOTAL_PIXELS = 48_000_000
EXIF_USER_COMMENT = 37510
TIFF_DESCRIPTION = 270
PREFIX = (CAPSULE_NAME+":").encode("ascii")


def read_capsule(image):
    value = None
    if image.format == "PNG":
        value = image.info.get(CAPSULE_NAME)
    elif image.format in {"JPEG", "WEBP"}:
        comment = image.getexif().get(EXIF_USER_COMMENT)
        if isinstance(comment,bytes) and comment.startswith(b"ASCII\0\0\0"+PREFIX):
            value = comment[len(PREFIX)+8:].decode("ascii","ignore")
    elif image.format == "GIF":
        comment = image.info.get("comment",b"")
        if comment.startswith(PREFIX):
            value = comment[len(PREFIX):].decode("ascii","ignore")
    elif image.format == "TIFF":
        comment = image.tag_v2.get(TIFF_DESCRIPTION,"")
        if isinstance(comment,str) and comment.startswith(PREFIX.decode("ascii")):
            value = comment[len(PREFIX):]
    return capsule_value(value)


def flattened(image):
    rgba = ImageOps.exif_transpose(image).convert("RGBA")
    view = Image.new("RGB",rgba.size,"white")
    view.paste(rgba,mask=rgba.getchannel("A"))
    return view


def image_options(format_name, capsule, durations, loop, all_frames):
    opts = {}
    if format_name == "PNG":
        opts["compress_level"] = 6
        if capsule:
            opts["pnginfo"] = data = PngImagePlugin.PngInfo()
            data.add_itxt(CAPSULE_NAME,capsule)
    elif format_name in {"JPEG","WEBP"}:
        opts.update({"quality": 96, "subsampling": 0} if format_name == "JPEG" else {"lossless":True,"quality":92})
        if capsule and (format_name != "JPEG" or len(capsule) < 58_000):
            opts["exif"] = data = Image.Exif()
            data[EXIF_USER_COMMENT] = b"ASCII\0\0\0" + PREFIX + capsule.encode("ascii")
        elif capsule:
            capsule = None
    elif format_name == "GIF":
        opts.update({"duration":durations,"loop":loop,"optimize":False,"disposal":2})
        if capsule:
            opts["comment"] = PREFIX + capsule.encode("ascii")
    elif format_name == "TIFF":
        opts["compression"] = "tiff_deflate"
        if capsule:
            opts["tiffinfo"] = data = TiffImagePlugin.ImageFileDirectory_v2()
            data[TIFF_DESCRIPTION] = PREFIX.decode("ascii")+capsule
    else:
        capsule = None
    if len(all_frames) > 1:
        opts.update({"save_all":True,"append_images":all_frames[1:]})
        if format_name in {"WEBP","PNG"}:
            opts.update({"duration":durations,"loop":loop})
    return opts, capsule


def raster_text(image, bounds, value, angle, ink):
    x0,y0,x1,y1 = bounds
    width,height = x1-x0,y1-y0
    value = value.strip()
    if not value:
        return
    if width < 4 or height < 4 or "\n" in value or "\r" in value:
        raise FormatError("La zona editada de la imagen es demasiado pequeña para escribir el texto.")
    if angle % 180:
        width,height = height,width
    system = Path(os.environ.get("WINDIR","C:/Windows"))/"Fonts"
    engine = Path(__file__).resolve().parents[1]/"engine"/"fonts"
    fonts = (engine/"LiberationSans-Regular.ttf",system/"arial.ttf",Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    filename = next((str(font) for font in fonts if font.is_file()),None)
    if not filename:
        raise FormatError("Falta la fuente que se necesita para escribir en la imagen.")
    font = ImageFont.truetype(filename,max(9,min(140,height+2)))
    if any(not font.getmask(char).getbbox() for char in value if not char.isspace()):
        raise FormatError("La fuente disponible no puede escribir todo el texto en la imagen.")
    bbox = font.getbbox(value)
    mask = Image.new("L",(max(1,bbox[2]-bbox[0]),max(1,bbox[3]-bbox[1])))
    ImageDraw.Draw(mask).text((-bbox[0],-bbox[1]),value,font=font,fill=255)
    mask.thumbnail((width,height),Image.Resampling.LANCZOS)
    if angle:
        mask = mask.rotate(angle,expand=True)
    left = x0 + ((x1-x0-mask.width)//2 if angle % 180 else 0)
    top = y0 + (y1-y0-mask.height)//2
    image.paste(ink,(left,top),mask)


class ImageDocument(Document):
    def __init__(self,path,ext,progress):
        super().__init__(ext,[])
        self.path = path
        self.stamp = file_stamp(path)
        self.frames = []
        self.durations = []
        try:
            with Image.open(path) as source:
                if source.format != FORMATS[ext]:
                    raise FormatError("La firma de la imagen no coincide con la extensión elegida.")
                self.capsule = read_capsule(source)
                self.loop = source.info.get("loop",0)
                frames = getattr(source,"n_frames",1)
                if not 0 < frames <= FRAMES_LIMIT or (frames > 1 and source.format in {"JPEG","BMP"}):
                    raise FormatError("La imagen tiene demasiadas páginas o fotogramas.")
                used_pixels = 0
                data = tessdata_path()
                for index in range(frames):
                    source.seek(index)
                    width,height = source.size
                    used_pixels += width*height
                    if width*height > FRAME_PIXELS or used_pixels > TOTAL_PIXELS or min(width,height) < 1:
                        raise FormatError("La imagen excede el límite de píxeles de este lector.")
                    image = flattened(source)
                    if image.width < 8 or image.height < 8:
                        lines = []
                    else:
                        pm = pdf.Pixmap(pdf.csRGB,image.width,image.height,image.tobytes(),0)
                        bounds = pdf.Rect(0,0,image.width,image.height)
                        lines = ocr_lines(pm,bounds,data)
                    self.frames.append(lines)
                    self.durations.append(int(source.info.get("duration",100)))
                    self.blocks.extend(line.text for line in lines)
                    progress((index+1)/frames*100,f"Leyendo imagen {index+1} de {frames}…")
        except (OSError,UnidentifiedImageError,Image.DecompressionBombError) as err:
            raise FormatError("La imagen está incompleta o no tiene un formato de píxeles compatible.") from err
        check_stamp(path,self.stamp)
        self.warnings.append("El texto se reconoció por OCR. Revisá los datos de la imagen antes de compartirla.")
        if ext in {"jpg","jpeg","jfif","gif"}:
            self.warnings.append("Al guardar se vuelve a codificar la imagen. Pueden variar los colores o la compresión.")

    def _write(self,path,edits,updated,capsule):
        check_stamp(self.path,self.stamp)
        offset = 0
        rendered = []
        paint = []
        with Image.open(self.path) as source:
            for index, lines in enumerate(self.frames):
                source.seek(index)
                image = flattened(source)
                bounds = pdf.Rect(0,0,image.width,image.height)
                rows = draw_changes(image,bounds,lines,edits[offset:offset+len(lines)],pad=3.5)
                offset += len(lines)
                proposals = []
                for line,row in zip(lines,rows):
                    for edit,_,region,_,ink in row:
                        raster_text(image,region,edit["value"],line.angle,ink)
                        if edit["value"].strip():
                            proposals.append(edit["value"].strip())
                paint.append(proposals)
                rendered.append(image)
        check_stamp(self.path,self.stamp)
        format_name = FORMATS[self.ext]
        options, embedded = image_options(format_name,capsule,self.durations,self.loop,rendered)
        rendered[0].save(path,format_name,**options)
        self._published = (tuple(updated),paint)
        return bool(embedded)

    def _verify(self,path,capsule):
        with Image.open(path) as check:
            if check.format != FORMATS[self.ext] or getattr(check,"n_frames",1) != len(self.frames) or read_capsule(check) != capsule:
                raise FormatError("La salida de imagen no conserva su formato, páginas o cápsula.")
            for i in range(len(self.frames)):
                check.seek(i)
                check.load()

    def verify_published(self,path,expected_blocks,capsule,progress):
        blocks, paint = self._published
        if tuple(expected_blocks) != blocks:
            raise FormatError("Los bloques de la imagen no coinciden con la edición prevista.")
        reopened = ImageDocument(path,self.ext,progress)
        if len(reopened.frames) != len(self.frames):
            raise FormatError("La imagen generada cambió su cantidad de páginas o fotogramas.")
        if capsule and any(value not in " ".join(line.text for line in lines)
                           for values,lines in zip(paint,reopened.frames) for value in values):
            raise FormatError("El OCR no pudo leer una referencia de la imagen de salida. Usá una imagen de mayor resolución o un PDF.")
        return list(blocks),reopened.capsule,reopened.warnings
