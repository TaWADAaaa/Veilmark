"""Exercise every native adapter using the synthetic format corpus."""

import concurrent.futures
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from format_legacy import MODERN, convert
from formats import SUPPORTED_EXTENSIONS, open_document


NATIVE = Path(__file__).resolve().parent.parent
CORPUS = Path(os.environ.get("VEILMARK_TEST_FIXTURES", NATIVE / "fixtures"))
MANIFEST = NATIVE / "native-format-matrix.json"
EMAIL = re.compile(r"[\w.+-]+@(?:example\.(?:org|test)|prueba\.example)")
MARKER = "[CORREO 01]"
CAPSULE = "fictitious-test-ciphertext_2026"
FIXTURE_SOURCE = {
    "doc":("docx",None,None), "ppt":("pptx",None,None),
    "dotx":("docx",b"wordprocessingml.document.main+xml",b"wordprocessingml.template.main+xml"),
    "xltx":("xlsx",b"spreadsheetml.sheet.main+xml",b"spreadsheetml.template.main+xml"),
    "ppsx":("pptx",b"presentationml.presentation.main+xml",b"presentationml.slideshow.main+xml"),
    "potx":("pptx",b"presentationml.presentation.main+xml",b"presentationml.template.main+xml"),
}


def planned(blocks, expression, replace):
    return [[{"start":match.start(),"end":match.end(),"value":replace} for match in expression.finditer(text)]
            for text in blocks]


def evaluate(source):
    ext = source.suffix[1:]
    with tempfile.TemporaryDirectory(prefix="veilmark-native-synthetic-") as scratch:
        output, restored = (Path(scratch) / (stage + source.suffix) for stage in ("output","restore"))
        first = open_document(source)
        match = EMAIL.search("\n".join(first.blocks))
        if not match:
            raise AssertionError("No se extrajo el correo ficticio de la muestra.")
        value = match[0]
        edits = planned(first.blocks,re.compile(re.escape(value)),MARKER)
        embedded = first.save(output,edits,CAPSULE)
        second = open_document(output)
        assert (second.capsule == CAPSULE) == embedded, "capsule"
        protected = "\n".join(second.blocks)
        assert value not in protected, "private value remained"
        assert MARKER in protected, "placeholder was not readable"
        second.save(restored,planned(second.blocks,re.compile(re.escape(MARKER)),value),None)
        third = open_document(restored)
        assert third.capsule is None, "restored capsule remained"
        assert value in "\n".join(third.blocks), "restored value unreadable"
        return {"extension":ext,"success":True,"capsuleEmbedded":embedded}


def check(source):
    try:
        return evaluate(source)
    except Exception as err:
        return {"extension":source.suffix[1:],"success":False,"error":str(err)}


def create_examples(missing, directory):
    sources, errors = [], []
    for extension in missing:
        source_ext, old, new = FIXTURE_SOURCE[extension]
        original = CORPUS/f"nativo-{source_ext}-01.{source_ext}"
        target = directory/f"example.{extension}"
        try:
            if old is None:
                convert(original,target,MODERN[extension][2],directory/extension)
            else:
                with ZipFile(original) as source, ZipFile(target,"w",compression=ZIP_DEFLATED) as derived:
                    for name in source.namelist():
                        data = source.read(name)
                        if name == "[Content_Types].xml":
                            assert old in data
                            data = data.replace(old,new)
                        derived.writestr(name,data)
            sources.append(target)
        except Exception as err:
            errors.append({"extension":extension,"success":False,"error":str(err)})
    return sources, errors


def main():
    exts = set(sys.argv[1:]) or SUPPORTED_EXTENSIONS
    sources = sorted(file for file in CORPUS.iterdir() if file.suffix[1:] in exts)
    missing = exts - {file.suffix[1:] for file in sources}
    derived = sorted(missing & FIXTURE_SOURCE.keys())
    omitted = sorted(missing - FIXTURE_SOURCE.keys())
    with tempfile.TemporaryDirectory(prefix="veilmark-native-matrix-") as temp:
        generated, errors = create_examples(derived,Path(temp))
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            outcomes = list(pool.map(check,sources+generated)) + errors
    for item in outcomes:
        if not item["success"]:
            print(json.dumps(item,ensure_ascii=True))
    count = sum(item["success"] for item in outcomes)
    result = {"pass":count,"testCount":len(outcomes),"derivedSyntheticFixtures":derived,
              "withoutCorpusFixture":omitted,"results":outcomes}
    if not sys.argv[1:]:
        MANIFEST.write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
    print(json.dumps({key:value for key,value in result.items() if key!="results"},ensure_ascii=True))
    return int(count != len(outcomes))


if __name__ == "__main__":
    raise SystemExit(main())
