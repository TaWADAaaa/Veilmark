"""Native ZIP-based Word, Excel, PowerPoint and OpenDocument editing."""

from __future__ import annotations

import copy
import posixpath
import re
from pathlib import Path
from urllib.parse import unquote
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile

from lxml import etree as xml

from format_base import CAPSULE_NAME, Document, FormatError, capsule_value


W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
REL = "http://schemas.openxmlformats.org/package/2006/relationships"
DOCREL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
SPACE = "{http://www.w3.org/XML/1998/namespace}space"
OFFICE = "urn:oasis:names:tc:opendocument:xmlns:office:1.0"
TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
META = "urn:oasis:names:tc:opendocument:xmlns:meta:1.0"
MANIFEST = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"
TABLE = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
XLINK = "http://www.w3.org/1999/xlink"
CAP_NS = "https://github.com/TaWADAaaa/Veilmark/ns/capsule/2"
CAP_PART = "veilmark/capsule.xml"
CAP_TYPE = "application/vnd.veilmark.capsule+xml"

WORD_EXTS = {"docx", "dotx"}
SHEET_EXTS = {"xlsx", "xltx"}
SLIDE_EXTS = {"pptx", "ppsx", "potx"}
OD_TYPES = {"odt": "text", "ott": "text-template", "ods": "spreadsheet", "ots": "spreadsheet-template",
            "odp": "presentation", "otp": "presentation-template", "odg": "graphics"}
EXTENSIONS = WORD_EXTS | SHEET_EXTS | SLIDE_EXTS | set(OD_TYPES)
ENTRY_LIMIT = 96 * 1024 * 1024
TOTAL_LIMIT = 320 * 1024 * 1024
NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?\Z")
SAFE_SHEET_MARKER = re.compile(r"［([^［］\r\n]{1,38} [0-9]{2,6})］")
SHEET_MARKER = re.compile(r"\[([^\[\]\r\n]{1,38} [0-9]{2,6})\]")


def tag(ns, name):
    return f"{{{ns}}}{name}"


def name(element):
    return xml.QName(element).localname if isinstance(element.tag, str) else ""


def parse(data: bytes):
    parser = xml.XMLParser(resolve_entities=False, load_dtd=False, no_network=True,
                           remove_comments=True, remove_pis=True, huge_tree=False)
    try:
        root = xml.fromstring(data, parser)
    except xml.XMLSyntaxError as err:
        raise FormatError("El documento contiene XML inválido o incompleto.") from err
    if root.getroottree().docinfo.doctype:
        raise FormatError("No se admiten documentos con declaraciones DTD o entidades externas.")
    return root


def encode(root) -> bytes:
    return xml.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)


def read_zip(path: Path) -> dict[str, bytes]:
    try:
        with ZipFile(path) as archive:
            items = archive.infolist()
            if len(items) > 12_000 or sum(entry.file_size for entry in items) > TOTAL_LIMIT:
                raise FormatError("El archivo contiene demasiadas partes o demasiados datos descomprimidos.")
            names, result = set(), {}
            for entry in items:
                filename = entry.filename
                key = filename.casefold().rstrip("/")
                if (not key or key in names or filename.startswith("/") or "\\" in filename or ":" in filename or
                    any(part in ("", ".", "..") for part in filename.rstrip("/").split("/")) or
                    entry.flag_bits & 1 or (entry.external_attr >> 16) & 0o170000 == 0o120000):
                    raise FormatError("El archivo comprimido tiene rutas inseguras, duplicadas o cifradas.")
                names.add(key)
                if entry.is_dir():
                    continue
                if entry.file_size > ENTRY_LIMIT or (entry.file_size > 8_000_000 and
                                                     entry.file_size > max(1, entry.compress_size) * 500):
                    raise FormatError("Una parte comprimida excede el límite de expansión.")
                result[filename] = archive.read(entry)
            return result
    except (BadZipFile, RuntimeError, NotImplementedError) as err:
        raise FormatError("El documento comprimido está incompleto o usa una compresión incompatible.") from err


def drop(element):
    parent = element.getparent()
    if parent is not None:
        parent.remove(element)


def unwrap(element):
    parent = element.getparent()
    if parent is None:
        return
    pos = parent.index(element)
    for child in list(element):
        parent.insert(pos, child)
        pos += 1
    drop(element)


def drop_keep_tail(element):
    parent = element.getparent()
    if parent is not None and element.tail:
        left = element.getprevious()
        if left is None:
            parent.text = (parent.text or "") + element.tail
        else:
            left.tail = (left.tail or "") + element.tail
    drop(element)


def odf_slots(element):
    if element.text:
        yield element, None
    for child in element:
        if child.tag not in {tag(TEXT,"p"),tag(TEXT,"h")}:
            yield from odf_slots(child)
        if child.tail:
            yield child, "tail"


def slot_value(slot) -> str:
    node, attr = slot
    value = (node.text if attr is None else node.tail if attr == "tail" else node.get(attr)) or ""
    if attr == "name" and node.tag == tag(S,"sheet"):
        return SAFE_SHEET_MARKER.sub(r"[\1]",value)
    return value


def set_slot(slot, value):
    node, attr = slot
    if attr is None:
        node.text = value
        if node.tag in {tag(W, "t"), tag(A, "t"), tag(S, "t")} and value != value.strip():
            node.set(SPACE, "preserve")
    elif attr == "tail":
        node.tail = value
    else:
        if attr == "name" and node.tag == tag(S,"sheet"):
            value = SHEET_MARKER.sub(r"［\1］",value)
            if not value or len(value) > 31 or any(char in value for char in "[]:*?/\\") or value.startswith("'") or value.endswith("'"):
                raise FormatError("La hoja de cálculo no puede conservar uno de los nombres después del reemplazo.")
        node.set(attr, value)


def set_runs(slots, edits):
    originals = [slot_value(slot) for slot in slots]
    offsets = [0]
    for string in originals:
        offsets.append(offsets[-1] + len(string))
    values = originals.copy()
    for edit in reversed(edits):
        start, end = edit["start"], edit["end"]
        inserted = False
        for index, value in enumerate(values):
            if offsets[index+1] <= start or offsets[index] >= end:
                continue
            a, b = max(0, start-offsets[index]), end-offsets[index]
            values[index] = value[:a] + (edit["value"] if not inserted else "") + value[b:]
            inserted = True
    for slot, prior, value in zip(slots, originals, values):
        if value != prior:
            set_slot(slot, value)


def xml_below(path, prefix):
    return path.startswith(prefix) and path.endswith((".xml", ".rels"))


def office_part(path, folder):
    if path.endswith(".rels"):
        path = relation_source(path)
    patterns = {
        "word/": r"word/(?:document|styles(?:WithEffects)?|numbering|settings|webSettings|fontTable|header\d+|footer\d+|footnotes|endnotes|theme/[^/]+)\.xml",
        "xl/": r"xl/(?:workbook|styles|sharedStrings|worksheets/[^/]+|theme/[^/]+)\.xml",
        "ppt/": r"ppt/(?:presentation|presProps|viewProps|tableStyles|(?:slides|slideLayouts|slideMasters|notesSlides|notesMasters|theme)/[^/]+)\.xml",
    }
    return bool(re.fullmatch(patterns[folder],path))


def relation_source(rels: str) -> str:
    if rels == "_rels/.rels":
        return ""
    folder, file = posixpath.split(rels)
    return posixpath.join(posixpath.dirname(folder), file[:-5])


def relation_target(source: str, raw: str) -> str | None:
    path = unquote(raw.split("#", 1)[0])
    if not path or "\\" in path or ":" in path or "?" in path:
        return None
    if path.startswith("/"):
        return posixpath.normpath(path.lstrip("/"))
    return posixpath.normpath(posixpath.join(posixpath.dirname(source), path))


class OfficeDocument(Document):
    def __init__(self, path: Path, ext: str):
        super().__init__(ext, [])
        self.parts = {}
        self.entries = []
        self.numeric = set()
        self.odf = ext in OD_TYPES
        source = read_zip(path)
        if self.odf:
            self._open_odf(source)
        else:
            self._open_ooxml(source)

    def _block(self, slots, label=None, cell=None):
        value = "".join(slot_value(slot) for slot in slots)
        if value.strip():
            if label:
                self.hints.append({"block": len(self.blocks), "label": label})
            self.blocks.append(value)
            self.entries.append((slots, cell))

    def _runs(self, root, para, character, template=False):
        for element in root.iter(para):
            if template:
                shape = next(element.iterancestors(tag(P,"sp")),None)
                if shape is not None and shape.find(f"./{tag(P,'nvSpPr')}/{tag(P,'nvPr')}/{tag(P,'ph')}") is not None:
                    # These prompts and date/slide-number fields are generated by the
                    # editor's template and can change when saving older PowerPoint files.
                    continue
            slots = [(child, None) for child in element.iter(character)
                     if next(child.iterancestors(para), None) is element]
            self._block(slots)

    def _open_ooxml(self, source):
        ext = self.ext
        root_part, folder = (("word/document.xml", "word/") if ext in WORD_EXTS else
                             ("xl/workbook.xml", "xl/") if ext in SHEET_EXTS else
                             ("ppt/presentation.xml", "ppt/"))
        if not {root_part, "[Content_Types].xml", "_rels/.rels"} <= set(source):
            raise FormatError("Faltan las partes requeridas del documento Office.")
        denied = re.compile(r"(?:^|/)(?:media|embeddings|activeX|vba[^/]*|printerSettings|drawings|charts|externalLinks|"
                            r"comments[^/]*|persons|threadedComments|customXml|pivotCache|pivotTables|slicerCaches|"
                            r"queryTables|connections\.xml|webextensions|calcChain\.xml|revisions|model)(?:/|\.|$)", re.I)
        kept = {path for path in source if (path in {"[Content_Types].xml", "_rels/.rels"} or
                (xml_below(path, folder) and office_part(path,folder)))
                and not denied.search(path)}
        for path in sorted(kept):
            self.parts[path] = parse(source[path])
        root_tag = tag(W,"document") if ext in WORD_EXTS else tag(S,"workbook") if ext in SHEET_EXTS else tag(P,"presentation")
        if self.parts[root_part].tag != root_tag:
            raise FormatError("La estructura XML principal no coincide con el tipo de Office declarado.")
        raw_capsule = source.get(CAP_PART)
        if raw_capsule:
            part = parse(raw_capsule)
            if part.tag == tag(CAP_NS, CAPSULE_NAME):
                self.capsule = capsule_value(part.findtext(tag(CAP_NS, "data")))
                if self.capsule:
                    self.numeric = {(node.get("sheet"), node.get("cell")) for node in part.iter(tag(CAP_NS, "numeric"))}
        if len(kept) < len(source) - (1 if raw_capsule else 0):
            self.warnings.append("Al exportar se omiten metadatos del autor, comentarios y elementos Office incrustados que pueden contener datos adicionales.")
        if ext in WORD_EXTS:
            self._word()
        elif ext in SHEET_EXTS:
            self._sheets()
        else:
            self._slides()
        self._relationships()

    def _word(self):
        removed = {"drawing", "pict", "object", "altChunk", "del", "delText", "moveFrom", "fldSimple", "instrText",
                   "commentRangeStart", "commentRangeEnd", "commentReference", "customXmlPr", "smartTagPr", "sdtPr",
                   "docVars", "trackRevisions", "writeProtection", "attachedTemplate", "dataBinding"}
        for part, root in self.parts.items():
            if not part.startswith("word/") or part.endswith(".rels"):
                continue
            for node in list(root.iter()):
                if name(node) in removed:
                    drop(node)
                elif node.tag == tag(W, "r") and any(node.find(f"./{tag(W,'rPr')}/{tag(W, item)}") is not None
                                                       for item in ("vanish", "webHidden")):
                    drop(node)
                elif node.tag in {tag(W,"sdt"), tag(W,"sdtContent"), tag(W,"smartTag"), tag(W,"ins"), tag(W,"moveTo")}:
                    unwrap(node)
            if re.search(r"/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$", part):
                self._runs(root, tag(W,"p"), tag(W,"t"))

    def _slides(self):
        names = {"pic", "oleObj", "control", "custDataLst", "extLst", "hlinkClick", "hlinkMouseOver"}
        sequence = sorted(self.parts, key=lambda item: [int(x) if x.isdigit() else x for x in re.split(r"(\d+)",item)])
        for part in sequence:
            if not part.startswith("ppt/") or part.endswith(".rels"):
                continue
            root = self.parts[part]
            for node in list(root.iter()):
                if name(node) in names or (name(node) == "graphicFrame" and not any(node.iter(tag(A,"tbl")))):
                    drop(node)
                elif node.tag == tag(P,"cNvPr"):
                    for key in ("descr", "title"):
                        node.attrib.pop(key, None)
            if re.search(r"/(?:slide\d+|notesSlide\d+|slideLayout\d+|slideMaster\d+)\.xml$", part):
                self._runs(root, tag(A,"p"), tag(A,"t"), template=part.startswith(("ppt/slideLayouts/","ppt/slideMasters/")))

    def _sheets(self):
        book = self.parts["xl/workbook.xml"]
        for node in list(book.iter()):
            if name(node) in {"definedNames", "externalReferences", "bookViews", "extLst"}:
                drop(node)
            elif node.tag == tag(S,"sheet") and node.get("name"):
                self._block([(node,"name")])
        calc = book.find(tag(S,"calcPr"))
        if calc is None:
            calc = xml.SubElement(book, tag(S,"calcPr"))
        calc.set("fullCalcOnLoad", "1")
        shared = self.parts.pop("xl/sharedStrings.xml", None)
        values = list(shared.iter(tag(S,"si"))) if shared is not None else []
        unsafe = False
        for part in sorted(self.parts):
            if not re.fullmatch(r"xl/worksheets/[^/]+\.xml", part):
                continue
            root = self.parts[part]
            for node in list(root):
                if name(node) in {"drawing", "legacyDrawing", "oleObjects", "controls", "hyperlinks", "extLst", "sheetProtection", "tableParts", "picture"}:
                    drop(node)
            headers = {}
            for row in root.iter(tag(S,"row")):
                next_headers = {}
                for node in row.findall(tag(S,"c")):
                    coord = node.get("r", "")
                    col = re.match(r"[A-Z]{1,3}", coord)
                    col = col.group() if col else coord
                    label = headers.get(col)
                    value = node.find(tag(S,"v"))
                    formula = node.find(tag(S,"f"))
                    if formula is not None:
                        if any(term in (formula.text or "").upper() for term in ('"', '[', 'WEBSERVICE', 'HYPERLINK', 'RTD(', 'DDE')):
                            unsafe = True
                            drop(formula)
                        if value is not None:
                            drop(value)
                        continue
                    mode = node.get("t", "n")
                    if mode == "s":
                        try:
                            shared_item = values[int(value.text)]
                            if int(value.text) < 0:
                                raise IndexError
                        except (AttributeError, IndexError, TypeError, ValueError) as err:
                            raise FormatError("El índice de texto compartido de Excel está incompleto.") from err
                        drop(value)
                        internal = xml.SubElement(node, tag(S,"is"))
                        internal.extend(copy.deepcopy(shared_item[:]))
                        node.set("t", "inlineStr")
                        mode = "inlineStr"
                    if mode == "inlineStr":
                        for alternate in list(node.iter(tag(S,"rPh"))):
                            drop(alternate)
                        slots = [(item,None) for item in node.iter(tag(S,"t"))]
                    elif mode in {"n","str","d"} and value is not None:
                        slots = [(value,None)]
                    else:
                        continue
                    content = "".join(slot_value(slot) for slot in slots).strip()
                    if len(content) <= 48 and re.fullmatch(r"[\w -]+",content) and re.search(r"[a-zA-Záéíóúñ]",content):
                        next_headers[col] = content
                    self._block(slots, label, (part, coord, node, mode))
                if next_headers:
                    headers.update(next_headers)
        if unsafe:
            self.warnings.append("Se omiten las fórmulas con cadenas literales, consultas externas o vínculos activos. Se conservan las fórmulas internas simples.")

    def _relationships(self):
        removed = {}
        for rels, root in list(self.parts.items()):
            if not rels.endswith(".rels"):
                continue
            source = relation_source(rels)
            if source and source not in self.parts:
                del self.parts[rels]
                continue
            for item in list(root):
                target = relation_target(source, item.get("Target", ""))
                if item.get("TargetMode", "").casefold() == "external" or target not in self.parts:
                    removed.setdefault(source, set()).add(item.get("Id"))
                    drop(item)
        for source, IDs in removed.items():
            root = self.parts.get(source)
            if root is None:
                continue
            for node in root.iter():
                for key, value in list(node.attrib.items()):
                    if key.startswith("{"+DOCREL+"}") and value in IDs:
                        del node.attrib[key]
        types = self.parts["[Content_Types].xml"]
        for item in list(types):
            if name(item) == "Override" and item.get("PartName", "").lstrip("/") not in self.parts:
                drop(item)

    def _open_odf(self, source):
        mime = ("application/vnd.oasis.opendocument."+OD_TYPES[self.ext]).encode("ascii")
        if source.get("mimetype") != mime or not {"content.xml", "META-INF/manifest.xml"} <= set(source):
            raise FormatError("El tipo OpenDocument o sus partes requeridas no coinciden con la extensión.")
        self.parts = {key: parse(source[key]) for key in ("content.xml","styles.xml","META-INF/manifest.xml") if key in source}
        self.mime = mime
        if "meta.xml" in source:
            meta = parse(source["meta.xml"])
            for node in meta.iter(tag(META,"user-defined")):
                if node.get(tag(META,"name")) == CAPSULE_NAME:
                    self.capsule = capsule_value(node.text)
        manifest = self.parts["META-INF/manifest.xml"]
        if any(name(node) == "encryption-data" for node in manifest.iter()):
            raise FormatError("El documento OpenDocument está cifrado.")
        nodes = {"annotation", "tracked-changes", "change-start", "change-end", "change", "image", "object", "object-ole",
                 "plugin", "applet", "floating-frame", "scripts", "script", "event-listeners", "hidden-text", "hidden-paragraph"}
        for path in ("content.xml","styles.xml"):
            root = self.parts.get(path)
            if root is None:
                continue
            for element in list(root.iter()):
                if name(element) in nodes:
                    drop_keep_tail(element)
                elif tag(XLINK,"href") in element.attrib:
                    element.attrib.pop(tag(XLINK,"href"))
                elif element.tag == tag(TABLE,"table-cell"):
                    formula = tag(TABLE,"formula")
                    if any(term in element.get(formula,"").upper() for term in ('"',"HTTP:","HTTPS:","FILE:","DDE(","WEBSERVICE")):
                        element.attrib.pop(formula,None)
            for block in root.iter(tag(TEXT,"p"),tag(TEXT,"h")):
                self._block(list(odf_slots(block)))
        if set(source) - set(self.parts) - {"mimetype","meta.xml"} or "meta.xml" in source:
            self.warnings.append("Se omiten metadatos de autor, comentarios y objetos o imágenes incrustados ajenos al texto de OpenDocument.")

    def _write(self, path, edits, updated, capsule):
        # Keep the open document reusable for a retry by restoring its in-memory XML after export.
        first_numeric = self.numeric.copy()
        old, cells, formulas, odf_cells, renames = [], [], [], {}, {}
        for (slots, cell), changes in zip(self.entries, edits):
            if not changes:
                continue
            old.extend((slot, slot_value(slot), slot[0].get(SPACE)) for slot in slots)
            if cell:
                node = cell[2]
                cells.append((node, list(node.attrib.items()), list(node)))
        try:
            for (slots, cell), changes, value in zip(self.entries, edits, updated):
                if not changes:
                    continue
                if self.odf:
                    for item,_ in slots:
                        node = next(item.iterancestors(tag(TABLE,"table-cell")), None)
                        if node is not None and node not in odf_cells:
                            odf_cells[node] = dict(node.attrib)
                            for key in ("value","date-value","time-value","boolean-value","string-value","currency"):
                                node.attrib.pop(tag(OFFICE,key),None)
                            node.attrib.pop(tag(TABLE,"formula"),None)
                            node.set(tag(OFFICE,"value-type"),"string")
                renaming = len(slots) == 1 and slots[0][1] == "name" and slots[0][0].tag == tag(S,"sheet")
                if renaming:
                    sheet = slots[0][0]
                    old_name = sheet.get("name")
                if cell:
                    part, coord, node, mode = cell
                    ref = (part, coord)
                    if mode == "n" and not NUMBER.fullmatch(value):
                        for child in list(node):
                            drop(child)
                        node.set("t","inlineStr")
                        text = xml.SubElement(xml.SubElement(node,tag(S,"is")),tag(S,"t"))
                        set_slot((text,None), value)
                        self.numeric.add(ref)
                        continue
                    if ref in self.numeric and NUMBER.fullmatch(value):
                        for child in list(node):
                            drop(child)
                        node.set("t","n")
                        xml.SubElement(node,tag(S,"v")).text = value
                        self.numeric.discard(ref)
                        continue
                set_runs(slots, changes)
                if renaming:
                    renames[old_name] = sheet.get("name")
            if renames:
                book = self.parts["xl/workbook.xml"]
                final_names = [node.get("name","").casefold() for node in book.iter(tag(S,"sheet"))]
                if len(set(final_names)) != len(final_names):
                    raise FormatError("El reemplazo dejaría dos hojas de cálculo con el mismo nombre.")
                for filename,root in self.parts.items():
                    if not filename.startswith("xl/worksheets/"):
                        continue
                    for formula in root.iter(tag(S,"f")):
                        initial = formula.text or ""
                        following = initial
                        for prior,current in renames.items():
                            quoted = "'"+prior.replace("'","''")+"'!"
                            target = "'"+current.replace("'","''")+"'!"
                            following = re.sub(re.escape(quoted),lambda _hit:target,following,flags=re.I)
                            if re.fullmatch(r"[A-Za-z_][A-Za-z_0-9.]*",prior):
                                following = re.sub(r"(?<![\w.'])"+re.escape(prior)+"!",lambda _hit:target,following,flags=re.I)
                        if following != initial:
                            formulas.append((formula,initial))
                            formula.text = following
            self._write_package(path, capsule)
        finally:
            for formula,initial in formulas:
                formula.text = initial
            for node, attrs in odf_cells.items():
                node.attrib.clear()
                node.attrib.update(attrs)
            for node, attrs, children in cells:
                node.attrib.clear()
                node.attrib.update(attrs)
                if list(node) != children:
                    node[:] = children
            for slot, value, attr in old:
                set_slot(slot,value)
                if attr is None:
                    slot[0].attrib.pop(SPACE,None)
                else:
                    slot[0].set(SPACE,attr)
            self.numeric = first_numeric
        return bool(capsule)

    def _write_package(self, path, capsule):
        parts = dict(self.parts)
        if self.odf:
            manifest = copy.deepcopy(parts["META-INF/manifest.xml"])
            for node in list(manifest):
                ref = node.get(tag(MANIFEST,"full-path"))
                if ref != "/" and ref not in parts:
                    drop(node)
            if capsule:
                meta = xml.Element(tag(OFFICE,"document-meta"), nsmap={"office":OFFICE,"meta":META})
                meta.set(tag(OFFICE,"version"),"1.2")
                entry = xml.SubElement(xml.SubElement(meta,tag(OFFICE,"meta")),tag(META,"user-defined"))
                entry.set(tag(META,"name"),CAPSULE_NAME)
                entry.set(tag(META,"value-type"),"string")
                entry.text = capsule
                parts["meta.xml"] = meta
                item = xml.SubElement(manifest,tag(MANIFEST,"file-entry"))
                item.set(tag(MANIFEST,"full-path"),"meta.xml")
                item.set(tag(MANIFEST,"media-type"),"text/xml")
            parts["META-INF/manifest.xml"] = manifest
        elif capsule:
            root = xml.Element(tag(CAP_NS,CAPSULE_NAME),nsmap={None:CAP_NS})
            xml.SubElement(root,tag(CAP_NS,"data")).text = capsule
            for sheet, coord in sorted(self.numeric):
                xml.SubElement(root,tag(CAP_NS,"numeric"),sheet=sheet,cell=coord)
            parts[CAP_PART] = root
            types = copy.deepcopy(parts["[Content_Types].xml"])
            xml.SubElement(types,tag(TYPES,"Override"),PartName="/"+CAP_PART,ContentType=CAP_TYPE)
            parts["[Content_Types].xml"] = types
            rels = copy.deepcopy(parts["_rels/.rels"])
            known = {item.get("Id") for item in rels}
            rel_id = "rIdVeilmarkCapsule"
            while rel_id in known:
                rel_id += "2"
            xml.SubElement(rels,tag(REL,"Relationship"),Id=rel_id,Type=CAP_NS,Target=CAP_PART)
            parts["_rels/.rels"] = rels
        with ZipFile(path,"w",compression=ZIP_DEFLATED,compresslevel=6) as archive:
            if self.odf:
                archive.writestr("mimetype",self.mime,compress_type=ZIP_STORED)
            for filename, part in parts.items():
                archive.writestr(filename,encode(part))

    def _verify(self, path, capsule):
        check = read_zip(path)
        if self.odf:
            if check.get("mimetype") != self.mime or "content.xml" not in check:
                raise FormatError("No se pudo verificar la salida OpenDocument.")
            received = next((entry.text for entry in parse(check["meta.xml"]).iter(tag(META,"user-defined"))
                             if entry.get(tag(META,"name")) == CAPSULE_NAME), None) if "meta.xml" in check else None
        else:
            parse(check["[Content_Types].xml"])
            received = parse(check[CAP_PART]).findtext(tag(CAP_NS,"data")) if CAP_PART in check else None
        if received != capsule:
            raise FormatError("No se pudo verificar la cápsula del archivo Office generado.")
