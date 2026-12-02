"""Focused synthetic checks for native privacy and type preservation."""

from __future__ import annotations

import io
import json
import re
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import pymupdf
from lxml import etree
from PIL import Image, ImageDraw, ImageFont

from format_office import OFFICE, S, TABLE, TEXT, encode, parse, tag
from format_pdf import Fonts, GLYPH_EQUIVALENTS, ocr_lines, raster, tessdata_path
from formats import open_document
from privacy import Match, Protector, Restorer, fold, propagate_repeated, replace
from test_formats_matrix import CAPSULE, CORPUS, planned
from test_formats_native import JOB_ID, KEY, run_worker


def rewrite(source, destination, transforms):
    with ZipFile(source) as old, ZipFile(destination,"w",compression=ZIP_DEFLATED) as new:
        for item in old.infolist():
            contents = old.read(item)
            if item.filename in transforms:
                root = parse(contents)
                transforms[item.filename](root)
                contents = encode(root)
            new.writestr(item,contents)


def edit_value(document,value,replacement):
    return planned(document.blocks,re.compile(re.escape(value)),replacement)


def excel_types(directory):
    original, masked, restored = (directory/f"{stage}.xlsx" for stage in ("initial","masked","restored"))
    name, number = "private@example.test", "24589473"

    def workbook(root):
        next(root.iter(tag(S,"sheet"))).set("name",name)

    def sheet(root):
        row = etree.SubElement(root.find(tag(S,"sheetData")),tag(S,"row"),r="400")
        cell = etree.SubElement(row,tag(S,"c"),r="A400",t="n",s="0")
        etree.SubElement(cell,tag(S,"v")).text = number
        cell = etree.SubElement(row,tag(S,"c"),r="B400",t="n")
        etree.SubElement(cell,tag(S,"f")).text = f"'{name}'!A400+1"
        etree.SubElement(cell,tag(S,"v")).text = str(int(number)+1)

    rewrite(CORPUS/"nativo-xlsx-01.xlsx",original,{"xl/workbook.xml":workbook,"xl/worksheets/sheet1.xml":sheet})
    source = open_document(original)
    edits = [[*a,*b] for a,b in zip(edit_value(source,name,"[CORREO 01]"),edit_value(source,number,"[DNI 02]"))]
    assert source.save(masked,edits,CAPSULE)
    with ZipFile(masked) as data:
        assert name.encode() not in data.read("xl/workbook.xml")+data.read("xl/worksheets/sheet1.xml")
        assert number.encode() not in data.read("xl/worksheets/sheet1.xml")
        book = parse(data.read("xl/workbook.xml"))
        assert next(book.iter(tag(S,"sheet"))).get("name") == "［CORREO 01］"
        sheet_data = parse(data.read("xl/worksheets/sheet1.xml"))
        assert sheet_data.findtext(f".//{tag(S,'c')}[@r='B400']/{tag(S,'f')}") == "'［CORREO 01］'!A400+1"
    redacted = open_document(masked)
    edits = [[*a,*b] for a,b in zip(edit_value(redacted,"[CORREO 01]",name),edit_value(redacted,"[DNI 02]",number))]
    assert not redacted.save(restored,edits,None)
    with ZipFile(restored) as data:
        sheet_data = parse(data.read("xl/worksheets/sheet1.xml"))
        cell = sheet_data.find(f".//{tag(S,'c')}[@r='A400']")
        assert cell.get("t") == "n" and cell.get("s") == "0" and cell.findtext(tag(S,"v")) == number
        assert sheet_data.findtext(f".//{tag(S,'c')}[@r='B400']/{tag(S,'f')}") == f"'{name}'!A400+1"


def ods_hidden_value(directory):
    original, masked = (directory/f"{stage}.ods" for stage in ("initial","masked"))

    def sheet(root):
        table = next(root.iter(tag(TABLE,"table")))
        row = etree.SubElement(table,tag(TABLE,"table-row"))
        cell = etree.SubElement(row,tag(TABLE,"table-cell"))
        cell.set(tag(OFFICE,"value-type"),"float")
        cell.set(tag(OFFICE,"value"),"25384291")
        etree.SubElement(cell,tag(TEXT,"p")).text = "25.384.291"

    rewrite(CORPUS/"nativo-ods-01.ods",original,{"content.xml":sheet})
    document = open_document(original)
    document.save(masked,edit_value(document,"25.384.291","[DNI 02]"),CAPSULE)
    with ZipFile(masked) as zipped:
        file = zipped.read("content.xml")
        assert b"[DNI 02]" in file and b"25384291" not in file and b"25.384.291" not in file


def pdf_hybrid(directory):
    original, masked, returned = (directory/f"{stage}.pdf" for stage in ("hybrid","masked","restored"))
    names = "Julia Montes", "23456781", "julia.montes@example.test"
    private = "nonvisible-data@example.test"
    with pymupdf.open() as new:
        one = new.new_page(width=620,height=420)
        one.insert_text((32,42),"CERTIFICATE OF SAMPLE ORIGIN",fontsize=16)
        one.insert_text((43,120),f"Nombre: {names[0]}",fontsize=13)
        one.insert_text((43,170),f"DNI: {names[1]}",fontsize=13)
        one.insert_text((43,240),private,fontsize=13,render_mode=3)
        one.draw_rect(pymupdf.Rect(31,261,130,321),color=(0,0,1),fill=(.2,.1,.7))
        two = new.new_page(width=620,height=420)
        scan = Image.new("RGB",(1240,840),(254,253,248))
        draw = ImageDraw.Draw(scan)
        font = ImageFont.truetype(Fonts().path,34)
        draw.text((88,236),f"Correo: {names[2]}",font=font,fill=(23,33,51))
        draw.rectangle((60,56,1180,780),outline=(53,98,121),width=4)
        pixels = io.BytesIO()
        scan.save(pixels,format="PNG")
        two.insert_image(two.rect,stream=pixels.getvalue())
        new.set_metadata({"author":private,"title":"Synthetic hybrid"})
        new.embfile_add("fictitious.txt",private.encode())
        new.save(original)
    shared = {"jobId":JOB_ID,"key":KEY}
    operating, redacted = run_worker(shared|{"action":"anonymize","input":str(original),"output":str(masked)})
    assert not operating and redacted["count"] == 3, redacted
    with pymupdf.open(masked) as protected:
        text = "\n".join(page.get_text() for page in protected)
        assert all(key not in text for key in [*names,private])
        assert not protected.embfile_names() and not protected.metadata.get("author")
        with pymupdf.open(original) as initial:
            safe_logo = pymupdf.Rect(33,263,128,318)
            assert initial[0].get_pixmap(clip=safe_logo).samples == protected[0].get_pixmap(clip=safe_logo).samples
    operating, restored = run_worker(shared|{"action":"restore","input":str(masked),"output":str(returned)})
    assert not operating and restored["count"] == 3 and not restored["missing"], restored
    reopened = open_document(returned)
    assert all(key in "\n".join(reopened.blocks) for key in names)


def pdf_accented_markers(directory):
    original, masked = (directory/f"{stage}.pdf" for stage in ("initial","masked"))
    with pymupdf.open() as fresh:
        page = fresh.new_page(width=620,height=420)
        page.insert_text((50,75),"Domicilio: Calle Los Jacarandás 1842",fontsize=14)
        page.insert_text((50,108),"Teléfono: +1 (202) 555-0147",fontsize=14)
        fresh.save(original)
    source = open_document(original)
    substitutions = [("Calle Los Jacarandás 1842","[DIRECCIÓN 01]"),("+1 (202) 555-0147","[TELÉFONO 02]")]
    edits = [[] for _ in source.blocks]
    updated = list(source.blocks)
    for initial, mark in substitutions:
        for position, changes in enumerate(edit_value(source,initial,mark)):
            edits[position].extend(changes)
            updated[position] = updated[position].replace(initial,mark)
    assert source.save(masked,edits,CAPSULE)
    blocks,cap,_ = source.verify_published(masked,updated,CAPSULE,lambda _p,_s:None)
    assert blocks == updated and cap == CAPSULE
    with pymupdf.open(masked) as protected:
        visible = protected[0].get_text().translate(GLYPH_EQUIVALENTS)
        assert all(marker in visible and initial not in visible for initial,marker in substitutions)


def repeated_values(_directory):
    proper = "Lucía Marín Valdora"
    decomposed = "Luci\u0301a\u202fMARI\u0301N\xa0Valdora"
    joined = "Lucía Marín Valdora-Ruiz"
    registration = "TR-2026-004218"
    blocks = [f"Nombre: {proper}",f"El pedido lo firma {proper}.",decomposed,
              joined,f"XX{proper}",f"{proper}Otra",f"Registro {registration}",f"{registration} / 1",
              "Password: abcDEF123", "abcDEF123", "ABCdef123"]
    seeds = [[Match(8,len(blocks[0]),"name")]] + [[] for _ in blocks[1:]]
    seeds[8] = [Match(10,len(blocks[8]),"credential")]
    selected = propagate_repeated(blocks,seeds)
    assert [len(picks) for picks in selected] == [1,1,1,0,0,0,1,1,1,1,0]
    assert blocks[2][selected[2][0].start:selected[2][0].end] == decomposed
    protector = Protector()
    masked = [replace(block,protector.edits(block,hits)) for block,hits in zip(blocks,selected)]
    restorer = Restorer(protector.items())
    for block in masked:
        restorer.scan(block)
    assert [replace(block,restorer.edits(block)) for block in masked] == blocks


def pdf_repeated_visible_text(directory):
    original, masked, restored = (directory/f"{stage}.pdf" for stage in ("repeat","masked","restored"))
    name = "Lucía Marín Valdora"
    registration = "TR-2026-004218"
    with pymupdf.open() as fresh:
        page = fresh.new_page(width=610,height=780)
        paint = (.125,.153,.141)
        page.insert_text((59,90),f"Registro {registration}",fontsize=11,color=paint)
        page.insert_text((59,135),f"Nombre: {name}",fontsize=11,color=paint)
        page.insert_text((59,175),f"Por medio de la presente se deja constancia de que {name} completó el Programa de",fontsize=10,color=paint)
        page.insert_text((59,572),f"La constancia se extiende a solicitud de {name} para su presentación ante una institución",fontsize=10,color=paint)
        page.insert_text((59,586),"educativa en el exterior. Se autoriza la traducción de su contenido al inglés.",fontsize=10,color=paint)
        page.insert_text((59,745),f"{registration} / 1",fontsize=11,color=paint)
        fresh.save(original)
    common = {"jobId":JOB_ID,"key":KEY}
    code, redacted = run_worker(common|{"action":"anonymize","input":str(original),"output":str(masked)})
    assert not code, redacted
    assert redacted["count"] == 5, redacted
    with pymupdf.open(masked) as output:
        page = output[0]
        logical = fold(page.get_text())
        optical = fold(" ".join(line.text for line in ocr_lines(raster(page),page.rect,tessdata_path())))
        assert all(fold(item) not in logical and fold(item) not in optical for item in (name,registration))
    code, returned = run_worker(common|{"action":"restore","input":str(masked),"output":str(restored)})
    assert not code and returned["count"] == 5 and not returned["missing"], returned
    with pymupdf.open(restored) as output:
        text = fold(output[0].get_text())
        assert text.count(fold(name)) == 3 and text.count(fold(registration)) == 2


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="veilmark-fidelity-") as temp:
        for spec in (excel_types,ods_hidden_value,pdf_hybrid,pdf_accented_markers,repeated_values,pdf_repeated_visible_text):
            path = Path(temp)/spec.__name__
            path.mkdir()
            spec(path)
            print(json.dumps({"check":spec.__name__,"pass":True}),flush=True)
