"""EPUB chapter preservation and metadata filtering."""

from __future__ import annotations

import copy
import posixpath
import uuid
from urllib.parse import unquote, urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from lxml import etree as xml

from format_base import Document, FormatError, capsule_value
from format_office import drop, encode, name, parse, read_zip, set_slot, tag
from format_text import MarkupDocument


OPF = "http://www.idpf.org/2007/opf"
DC = "http://purl.org/dc/elements/1.1/"
CONTAINER = "META-INF/container.xml"
MIME = b"application/epub+zip"
CAPSULE_NS = "https://github.com/TaWADAaaa/Veilmark/epub/2/"
CAPSULE_META = "veilmark:capsule"


def relative_path(base, target):
    try:
        uri = urlsplit(target)
    except ValueError:
        return None
    href = unquote(uri.path)
    if uri.scheme or uri.netloc or uri.query or not href or "\\" in href or href.startswith("/"):
        return None
    result = posixpath.normpath(posixpath.join(posixpath.dirname(base),href))
    if result.startswith("../") or result in {".", ".."}:
        return None
    return result


def package_meta(root, capsule):
    metadata = root.find(tag(OPF,"metadata"))
    if metadata is None:
        raise FormatError("El libro EPUB no contiene la sección de metadatos requerida.")
    for child in list(metadata):
        keep_element = child.tag in {tag(DC,"language"),tag(DC,"title"),tag(DC,"identifier")}
        if not keep_element and child.get("property") != "dcterms:modified":
            drop(child)
    for identifier in metadata.findall(tag(DC,"identifier")):
        identifier.text = "urn:uuid:"+str(uuid.uuid4())
    if capsule:
        if root.get("version","").startswith("3"):
            prefixes = root.get("prefix","")
            if "veilmark:" not in prefixes:
                root.set("prefix",(prefixes+" veilmark: "+CAPSULE_NS).strip())
            xml.SubElement(metadata,tag(OPF,"meta"),property=CAPSULE_META).text = capsule
        else:
            xml.SubElement(metadata,tag(OPF,"meta"),name=CAPSULE_META,content=capsule)


class BookDocument(Document):
    def __init__(self, path, progress):
        super().__init__("epub",[])
        compressed = read_zip(path)
        if compressed.get("mimetype") != MIME or CONTAINER not in compressed or "META-INF/encryption.xml" in compressed:
            raise FormatError("El libro EPUB no tiene un contenedor válido o está cifrado.")
        self.container = parse(compressed[CONTAINER])
        roots = [item for item in self.container.iter() if name(item) == "rootfile"]
        if len(roots) != 1 or roots[0].get("full-path") not in compressed:
            raise FormatError("El libro no tiene exactamente un paquete EPUB legible.")
        self.manifest_path = roots[0].get("full-path")
        self.package = parse(compressed[self.manifest_path])
        if self.package.tag != tag(OPF,"package"):
            raise FormatError("La estructura OPF del libro no es válida.")
        manifest, spine = (self.package.find(tag(OPF,node)) for node in ("manifest","spine"))
        if manifest is None or spine is None:
            raise FormatError("El EPUB no contiene capítulos en su manifiesto.")
        metadata = self.package.find(tag(OPF,"metadata"))
        if metadata is not None:
            for entry in metadata.iter(tag(OPF,"meta")):
                if (entry.get("name") or entry.get("property")) == CAPSULE_META:
                    self.capsule = capsule_value(entry.get("content") or entry.text)
        navigation = {}
        for item in list(manifest):
            path = relative_path(self.manifest_path,item.get("href",""))
            options = {"application/xhtml+xml":"xhtml","text/html":"html","application/x-dtbncx+xml":"ncx"}
            kind = options.get(item.get("media-type"))
            if path in compressed and kind:
                navigation[item.get("id")] = (path,kind)
                item.attrib.pop("fallback",None)
                item.attrib.pop("media-overlay",None)
                if "properties" in item.attrib:
                    kept = [value for value in item.get("properties").split() if value in {"nav","mathml","svg","switch"}]
                    if kept:
                        item.set("properties"," ".join(kept))
                    else:
                        item.attrib.pop("properties",None)
            else:
                drop(item)
        chapters = []
        for item in list(spine):
            value = navigation.get(item.get("idref"))
            if value:
                chapters.append(value)
            else:
                drop(item)
        if not chapters:
            raise FormatError("Los capítulos del libro EPUB no contienen texto XHTML compatible.")
        if spine.get("toc") not in navigation:
            spine.attrib.pop("toc",None)
        preserve_paths = {item[0] for item in navigation.values()}
        docs = list(dict.fromkeys(chapters+list(navigation.values())))
        self.chapters = []
        for index,(filename,kind) in enumerate(docs):
            reader = MarkupDocument(kind,compressed[filename],local_links=lambda uri,p=filename: relative_path(p,uri) in preserve_paths)
            self.chapters.append((filename,reader))
            self.hints.extend({**hint,"block":hint["block"]+len(self.blocks)} for hint in reader.hints)
            self.blocks.extend(reader.blocks)
            progress((index+1)/len(docs)*100,f"Leyendo sección {index+1} de {len(docs)}…")
        self.warnings = ["Se conserva el orden de los capítulos EPUB. Se omiten imágenes, estilos externos, secuencias activas y metadatos de autor."]

    def _write(self,path,edits,updated,capsule):
        root = copy.deepcopy(self.package)
        package_meta(root,capsule)
        offset = 0
        with ZipFile(path,"w",compression=ZIP_DEFLATED,compresslevel=6) as archive:
            archive.writestr("mimetype",MIME,compress_type=ZIP_STORED)
            archive.writestr(CONTAINER,encode(self.container))
            archive.writestr(self.manifest_path,encode(root))
            for filename,reader in self.chapters:
                try:
                    for slot,changes,value in zip(reader.slots,edits[offset:offset+len(reader.blocks)],updated[offset:offset+len(reader.blocks)]):
                        if changes:
                            set_slot(slot,value)
                    archive.writestr(filename,xml.tostring(reader.root,method="html",encoding="UTF-8") if reader.is_html else encode(reader.root))
                finally:
                    for slot,value in zip(reader.slots,reader.blocks):
                        set_slot(slot,value)
                offset += len(reader.blocks)
        return bool(capsule)

    def _verify(self,path,capsule):
        current = BookDocument(path,lambda _p,_s:None)
        if current.capsule != capsule or len(current.chapters) != len(self.chapters):
            raise FormatError("No se pudieron verificar los capítulos o la cápsula del EPUB generado.")
