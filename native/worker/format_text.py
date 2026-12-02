"""Native text, tables, translation resources and XML adapters."""

from __future__ import annotations

import csv
import io
import json
import re
from pathlib import Path

from lxml import etree, html

from format_base import CAPSULE_NAME, Document, FormatError, capsule_value
from format_office import encode as encode_xml, name, parse as parse_xml, set_slot, slot_value


PROSE = frozenset("txt md markdown log rst adoc asciidoc org textile creole wiki srt vtt sbv ass ssa lrc sub properties ini desktop strings ftl vcf vcard ics ifb".split())
JSON_EXTS = {"json", "jsonc", "jsonl", "ndjson", "arb", "webmanifest"}
DELIMITED = {"csv": ",", "tsv": "\t"}
HTML_EXTS = {"html", "htm", "smi", "sami"}
YAML_EXTS = {"yaml", "yml"}
PO_EXTS = {"po", "pot"}
XML_ROOTS = {
    "xml": None, "xlf": {"xliff"}, "xliff": {"xliff"}, "sdlxliff": {"xliff"}, "mxliff": {"xliff"},
    "mqxliff": {"xliff"}, "txlf": {"xliff"}, "tmx": {"tmx"}, "tbx": {"tbx", "martif"}, "ts": {"TS"},
    "qph": {"QPH"}, "resx": {"root"}, "resw": {"root"}, "wxl": {"WixLocalization"}, "xmb": {"messagebundle"},
    "xtb": {"translationbundle"}, "stringsdict": {"plist"}, "plist": {"plist"}, "adml": {"policyDefinitionResources"},
    "dita": {"topic", "task", "reference", "concept", "glossentry", "glossgroup", "troubleshooting", "dita"},
    "ditamap": {"map", "bookmap"}, "dbk": {"book", "article", "chapter", "part", "reference", "section", "refentry", "set"},
    "docbook": {"book", "article", "chapter", "part", "reference", "section", "refentry", "set"}, "xhtml": {"html"},
    "ttml": {"tt"}, "dfxp": {"tt"}, "xspf": {"playlist"}, "ncx": {"ncx"}, "opf": {"package"},
    "kml": {"kml"}, "gpx": {"gpx"}, "musicxml": {"score-partwise", "score-timewise", "opus"},
    "rss": {"rss", "RDF"}, "atom": {"feed", "entry"}, "svg": {"svg"},
}
EXTENSIONS = PROSE | JSON_EXTS | DELIMITED.keys() | HTML_EXTS | YAML_EXTS | PO_EXTS | XML_ROOTS.keys()
LIMIT = 96 * 1024 * 1024
CAPSULE_COMMENT = re.compile(r"<!--" + CAPSULE_NAME + r":([A-Za-z0-9_~]+)-->")
PARSER_UNSAFE = {"script", "iframe", "object", "embed", "base", "link", "foreignobject"}
SAFE_KEY = re.compile(r"^[A-Za-z_][-.0-9A-Za-z_]{0,119}$")


def decode(data: bytes) -> tuple[str, str]:
    if data.startswith((b"\xff\xfe\x00\x00", b"\x00\x00\xfe\xff")):
        encoding = "utf-32"
    elif data.startswith((b"\xff\xfe", b"\xfe\xff")):
        encoding = "utf-16"
    elif data.startswith(b"\xef\xbb\xbf"):
        encoding = "utf-8-sig"
    else:
        encoding = "utf-8"
    try:
        text = data.decode(encoding)
    except UnicodeDecodeError as err:
        if encoding != "utf-8":
            raise FormatError("El archivo tiene caracteres dañados en su codificación declarada.") from err
        try:
            text, encoding = data.decode("cp1252"), "cp1252"
        except UnicodeDecodeError:
            raise FormatError("No se pudo identificar una codificación de texto válida.") from err
    if any(ord(char) < 32 and char not in "\r\n\t\f" for char in text):
        raise FormatError("El archivo contiene datos binarios en lugar de texto.")
    return text, encoding


def write_text(path: Path, text: str, encoding: str) -> None:
    try:
        data = text.encode(encoding)
    except UnicodeEncodeError:
        data = text.encode("utf-8")
    path.write_bytes(data)


def label_hint(document: Document, block: int, label) -> None:
    if isinstance(label, str) and len(label) < 128:
        document.hints.append({"block": block, "label": label})


class ProseDocument(Document):
    def __init__(self, ext, data):
        text, self.encoding = decode(data)
        super().__init__(ext,[text])
        if ext not in {"txt", "log"}:
            self.warnings.append("Se conserva el marcado original. Revisá las claves y los códigos que acompañan el texto.")

    def _write(self, path, edits, updated, capsule):
        write_text(path, updated[0], self.encoding)
        return False


class TableDocument(Document):
    def __init__(self, ext, data):
        super().__init__(ext,[])
        text, self.encoding = decode(data)
        self.newline = "\r\n" if "\r\n" in text else "\n"
        self.trailing = text.endswith(("\r", "\n"))
        self.delimiter = DELIMITED[ext]
        if ext == "csv":
            try:
                self.delimiter = csv.Sniffer().sniff(text[:64000], delimiters=",;|").delimiter
            except csv.Error:
                pass
        try:
            csv.field_size_limit(4 * 1024 * 1024)
            self.rows = list(csv.reader(io.StringIO(text,newline=""),delimiter=self.delimiter,strict=True))
        except csv.Error as err:
            raise FormatError("La tabla tiene una celda incompleta o supera el tamaño máximo por celda.") from err
        for row_index, row in enumerate(self.rows):
            for col, field in enumerate(row):
                if row_index and col < len(self.rows[0]):
                    label_hint(self,len(self.blocks),self.rows[0][col])
                self.blocks.append(field)

    def _write(self, path, edits, updated, capsule):
        output = io.StringIO(newline="")
        writer = csv.writer(output, delimiter=self.delimiter, lineterminator=self.newline)
        offset = 0
        for row in self.rows:
            writer.writerow(updated[offset:offset+len(row)])
            offset += len(row)
        text = output.getvalue()
        if not self.trailing and text:
            text = text[:-len(self.newline)]
        write_text(path,text,self.encoding)
        return False

    def _verify(self, path, capsule):
        super()._verify(path,capsule)
        test = TableDocument(self.ext,path.read_bytes())
        if [len(row) for row in self.rows] != [len(row) for row in test.rows]:
            raise FormatError("La tabla generada no conserva la cantidad de columnas por registro.")


class _Pairs(list):
    pass


def _pairs(entries):
    keys = {key for key, _ in entries}
    if len(keys) != len(entries):
        raise FormatError("El archivo JSON tiene claves repetidas.")
    return _Pairs(entries)


def _invalid_constant(_name):
    raise FormatError("El archivo JSON tiene un número no permitido por el formato.")


def clear_jsonc(text: str) -> str:
    tokens = re.compile(r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/')
    without_comments = tokens.sub(lambda match: match[0] if match[0].startswith('"') else " ",text)
    tokens = re.compile(r'"(?:\\.|[^"\\])*"|,(?=\s*[}\]])')
    return tokens.sub(lambda match: match[0] if match[0].startswith('"') else "",without_comments)


class TreeDocument(Document):
    def __init__(self, ext, data):
        super().__init__(ext,[])
        text, self.encoding = decode(data)
        self.final_line = text.endswith(("\n","\r"))
        self.stream = ext in {"jsonl","ndjson"}
        self.yaml = ext in YAML_EXTS
        self.yaml_module = None
        try:
            if self.yaml:
                import yaml
                self.yaml_module = yaml
                tokens = list(yaml.scan(text))
                if len(tokens) > 1_000_000 or any(isinstance(token,yaml.tokens.TagToken) or
                   (isinstance(token,yaml.tokens.ScalarToken) and token.plain and token.value == "<<") for token in tokens):
                    raise FormatError("El YAML tiene etiquetas, mezclas de claves o demasiados elementos.")
                self.data = list(yaml.safe_load_all(text))
                self.warnings.append("Se conserva la estructura YAML. Se normalizan la presentación y los comentarios.")
            else:
                if ext == "jsonc":
                    text = clear_jsonc(text)
                    self.warnings.append("Al exportar JSONC se omiten los comentarios y las comas finales.")
                items = [line for line in text.splitlines() if line.strip()] if self.stream else [text]
                self.data = [json.loads(item, object_pairs_hook=_pairs, parse_constant=_invalid_constant) for item in items]
        except (ValueError, TypeError, RecursionError) as err:
            if isinstance(err,FormatError):
                raise
            raise FormatError("El documento de datos es inválido o demasiado anidado.") from err
        except Exception as err:
            if self.yaml_module and isinstance(err,self.yaml_module.YAMLError):
                raise FormatError("El documento YAML no tiene una estructura compatible.") from err
            raise
        self._map(self.data, self._collect)

    def _collect(self, value, label):
        label_hint(self,len(self.blocks),label)
        self.blocks.append(value)
        return value

    def _map(self, node, function, label=None, depth=0, memo=None, active=None):
        if depth > 128:
            raise FormatError("El archivo de datos tiene demasiados niveles.")
        if memo is None:
            memo, active = {}, set()
        if isinstance(node,(list,dict)):
            if id(node) in active:
                raise FormatError("El documento YAML contiene una referencia circular.")
            if id(node) in memo:
                return memo[id(node)]
            active.add(id(node))
        if isinstance(node,(_Pairs,dict)):
            pairs = node if isinstance(node,_Pairs) else node.items()
            result = {}
            for key, value in pairs:
                newkey = function(key,None) if isinstance(key,str) and not SAFE_KEY.fullmatch(key) else key
                if newkey in result:
                    raise FormatError("Un reemplazo convertiría dos claves en una misma clave.")
                result[newkey] = self._map(value,function,key,depth+1,memo,active)
        elif isinstance(node,list):
            result = [self._map(item,function,label,depth+1,memo,active) for item in node]
        elif isinstance(node,str):
            return function(node,label)
        else:
            return node
        active.remove(id(node))
        memo[id(node)] = result
        return result

    def _write(self, path, edits, updated, capsule):
        values = iter(updated)
        output = self._map(self.data, lambda _value,_label: next(values))
        if self.yaml:
            text = self.yaml_module.safe_dump_all(output,allow_unicode=True,sort_keys=False)
        elif self.stream:
            text = "\n".join(json.dumps(row,ensure_ascii=False,allow_nan=False) for row in output)
        else:
            text = json.dumps(output[0],ensure_ascii=False,indent=2,allow_nan=False)
        if self.final_line and not text.endswith("\n"):
            text += "\n"
        write_text(path,text,self.encoding)
        return False

    def _verify(self, path, capsule):
        TreeDocument(self.ext,path.read_bytes())


class MarkupDocument(Document):
    def __init__(self, ext, data, local_links=None):
        super().__init__(ext,[])
        self.local_links = local_links
        self.is_html = ext in HTML_EXTS
        if self.is_html:
            text, _ = decode(data)
            try:
                parser = html.HTMLParser(no_network=True,remove_comments=True,remove_pis=True)
                self.root = html.document_fromstring(text,parser=parser)
            except (etree.ParserError, etree.XMLSyntaxError) as err:
                raise FormatError("No se pudo leer el marcado HTML.") from err
        else:
            safe_doctype = {"xhtml":b"html","ts":b"TS","qph":b"QPH"}.get(ext)
            if safe_doctype:
                data = re.sub(br"\A((?:\xef\xbb\xbf)?(?:<\?xml[^?]*\?>)?\s*)<!DOCTYPE\s+"+safe_doctype+br"\s*>",br"\1",data)
            self.root = parse_xml(data)
            roots = XML_ROOTS[ext]
            if roots and name(self.root) not in roots:
                raise FormatError("La estructura del documento XML no corresponde a su extensión.")
            # Markers created by the exporter are always ASCII, including in UTF-8 XML.
            text = data.decode("utf-8","ignore")
        cap = CAPSULE_COMMENT.search(text)
        self.capsule = capsule_value(cap.group(1).replace("~","-")) if cap else None
        self.slots = []
        self._walk(self.root)

    def _slot(self, node, attr, label):
        value = slot_value((node,attr))
        if value.strip():
            label_hint(self,len(self.blocks),label)
            self.blocks.append(value)
            self.slots.append((node,attr))

    def _walk(self, node):
        root_name = name(node)
        label = node.get("name") or node.get("key") or root_name
        self._slot(node,None,label)
        for key, value in list(node.attrib.items()):
            local = etree.QName(key).localname.casefold()
            keep_link = value.startswith("#") or (local == "href" and self.local_links and self.local_links(value))
            active_css = local == "style" and re.search(r"(?:url\s*\(|@import)",value,re.I)
            if local.startswith("on") or active_css or (local in {"href","src","action","srcset","formaction"} and not keep_link):
                node.attrib.pop(key,None)
            elif local in {"title","alt","label","placeholder","aria-label","value","email","telephone","address","password","api_key","auth_token"}:
                self._slot(node,key,local)
            elif self.ext == "xml" and local not in {"id","name","key","xmlns","type","lang"}:
                self._slot(node,key,local)
        for child in list(node):
            local = name(child).casefold()
            if local in PARSER_UNSAFE or (self.is_html and local in {"meta","style"}):
                self._slot(child,"tail",label)
                child.tag = "span" if self.is_html else "veilmarkRemoved"
                child.attrib.clear()
                child.text = None
                del child[:]
            else:
                self._walk(child)
                self._slot(child,"tail",label)

    def _write(self, path, edits, updated, capsule):
        comment = None
        try:
            for slot, changes, value in zip(self.slots,edits,updated):
                if changes:
                    set_slot(slot,value)
            if capsule:
                comment = etree.Comment(CAPSULE_NAME+":"+capsule.replace("-","~"))
                self.root.append(comment)
            if self.is_html:
                data = etree.tostring(self.root,method="html",encoding="UTF-8",doctype="<!DOCTYPE html>")
            else:
                data = encode_xml(self.root)
            path.write_bytes(data)
        finally:
            if comment is not None:
                self.root.remove(comment)
            for slot, original in zip(self.slots,self.blocks):
                set_slot(slot,original)
        return bool(capsule)

    def _verify(self, path, capsule):
        if MarkupDocument(self.ext,path.read_bytes()).capsule != capsule:
            raise FormatError("No se pudo verificar la escritura de la cápsula XML.")


class CatalogDocument(Document):
    def __init__(self, ext, data):
        import polib
        super().__init__(ext,[])
        text, _ = decode(data)
        try:
            self.catalog = polib.pofile(text,encoding="utf-8",check_for_duplicates=True)
        except (OSError, ValueError) as err:
            raise FormatError("No se pudo leer el catálogo gettext.") from err
        self.slots = []
        self.catalog.header = ""
        for key in list(self.catalog.metadata):
            if key.casefold() in {"last-translator","language-team","report-msgid-bugs-to"}:
                self.catalog.metadata.pop(key)
        self.catalog.metadata["Content-Type"] = "text/plain; charset=UTF-8"
        for entry in list(self.catalog):
            if entry.obsolete:
                self.catalog.remove(entry)
                continue
            for attribute in ("comment","tcomment","previous_msgid","previous_msgid_plural","previous_msgctxt"):
                setattr(entry,attribute,None)
            entry.occurrences = []
            for attribute in ("msgctxt","msgid","msgid_plural","msgstr"):
                value = getattr(entry,attribute)
                if value:
                    self.blocks.append(value)
                    self.slots.append((entry,attribute))
            for index, value in sorted(entry.msgstr_plural.items()):
                if value:
                    self.blocks.append(value)
                    self.slots.append((entry.msgstr_plural,index))
        self.warnings.append("Se omiten referencias a archivos y comentarios de autor del catálogo gettext.")

    def _write(self, path, edits, updated, capsule):
        def slot_put(slot,value):
            entry, key = slot
            if isinstance(entry,dict):
                entry[key] = value
            else:
                setattr(entry,key,value)
        try:
            for slot, value in zip(self.slots,updated):
                slot_put(slot,value)
            self.catalog.save(str(path))
        finally:
            for slot, original in zip(self.slots,self.blocks):
                slot_put(slot,original)
        return False

    def _verify(self, path, capsule):
        CatalogDocument(self.ext,path.read_bytes())


def open_text(path: Path, ext: str) -> Document:
    if path.stat().st_size > LIMIT:
        raise FormatError("El archivo supera el límite de 96 MiB de este lector.")
    data = path.read_bytes()
    if ext in DELIMITED:
        return TableDocument(ext,data)
    if ext in JSON_EXTS or ext in YAML_EXTS:
        return TreeDocument(ext,data)
    if ext in XML_ROOTS or ext in HTML_EXTS:
        return MarkupDocument(ext,data)
    if ext in PO_EXTS:
        return CatalogDocument(ext,data)
    return ProseDocument(ext,data)
