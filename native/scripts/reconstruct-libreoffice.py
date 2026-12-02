"""Reconstruct official MSI payload files without executing MSI custom actions."""
from pathlib import Path
import shutil
import sys
import xml.etree.ElementTree as ET

source = Path(sys.argv[1]).resolve()
unpacked = Path(sys.argv[2]).resolve()
destination = Path(sys.argv[3]).resolve()
ns = {'w': 'http://schemas.microsoft.com/wix/2006/wi'}
tree = ET.parse(source)
install = tree.find('.//w:Directory[@Id="INSTALLLOCATION"]', ns)
if install is None:
    raise ValueError('Official package install root not found')
destination.mkdir(parents=True, exist_ok=True)
count = 0

def copy_file(element, parent):
    global count
    name = element.attrib.get('Name', element.attrib['Id'])
    if Path(name).name != name:
        raise ValueError('Invalid package filename')
    src = unpacked / 'File' / element.attrib['Id']
    target = parent / name
    if not src.is_file() or not target.resolve().is_relative_to(destination):
        raise ValueError('Invalid package payload path')
    parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, target)
    count += 1

def walk(element, current):
    for child in element:
        kind = child.tag.rsplit('}', 1)[-1]
        if kind == 'Directory':
            name = child.attrib.get('Name', '.')
            if name not in ('.', 'SourceDir') and Path(name).name != name:
                raise ValueError('Invalid package directory')
            walk(child, current if name in ('.', 'SourceDir') else current / name)
        elif kind == 'File':
            copy_file(child, current)
        else:
            walk(child, current)

walk(install, destination)
runtime_names = {'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'concrt140.dll'}
for element in tree.findall('.//w:File', ns):
    if element.attrib.get('Name', '').lower() in runtime_names and '_amd64.' in element.attrib.get('Id', ''):
        copy_file(element, destination / 'program')
print(f'Reconstructed {count} official payload files; no installer actions executed.')
