"""Portable encrypted-capsule stream in Windows compound documents.

Only Windows structured-storage APIs write the container. No Office process,
macros, document scripts, registry or certificate-store changes are involved.
"""
from pathlib import Path
import ctypes as ct
import os

MAGIC = bytes.fromhex('d0cf11e0a1b11ae1')
STREAM = 'VeilmarkCapsule.v2'
PREFIX = b'VEILMARK2\n'
MAX_CAPSULE_BYTES = 8 * 1024 * 1024


def _compound(path):
    with open(path, 'rb') as source:
        return source.read(8) == MAGIC


def read_capsule(path):
    """Return an untrusted public capsule, never a decryption key."""
    if not _compound(path):
        return None
    import olefile
    with olefile.OleFileIO(path) as archive:
        if not archive.exists(STREAM):
            return None
        if archive.get_size(STREAM) > MAX_CAPSULE_BYTES + len(PREFIX):
            raise ValueError('La cápsula del documento supera el límite admitido.')
        data = archive.openstream(STREAM).read(MAX_CAPSULE_BYTES + len(PREFIX) + 1)
    if not data.startswith(PREFIX):
        raise ValueError('La cápsula del documento tiene una versión inválida.')
    return data[len(PREFIX):].decode('ascii')


def _method(pointer, index, restype, *arguments):
    table = ct.cast(pointer, ct.POINTER(ct.POINTER(ct.c_void_p))).contents
    return ct.WINFUNCTYPE(restype, ct.c_void_p, *arguments)(table[index])


def _check(code, action):
    if code < 0:
        raise OSError(f'Windows no pudo {action} la cápsula del documento (0x{code & 0xffffffff:08X}).')


def write_capsule(path, capsule):
    """Add/replace a root-level stream in an already staged DOC/XLS/PPT.

    Caller owns atomic publication. Never call with the user's original path.
    """
    if os.name != 'nt':
        raise OSError('El almacenamiento OLE requiere Windows.')
    if not _compound(path):
        raise ValueError('La salida no es un documento compuesto válido.')
    if not isinstance(capsule, str) or not capsule or len(capsule) > MAX_CAPSULE_BYTES:
        raise ValueError('La cápsula del documento tiene un tamaño inválido.')
    data = PREFIX + capsule.encode('ascii')
    ole32 = ct.WinDLL('ole32', use_last_error=True)
    open_storage = ole32.StgOpenStorage
    open_storage.argtypes = [ct.c_wchar_p, ct.c_void_p, ct.c_uint32, ct.c_void_p, ct.c_uint32, ct.POINTER(ct.c_void_p)]
    open_storage.restype = ct.c_long
    storage = ct.c_void_p()
    stream = ct.c_void_p()
    # Read/write + exclusive sharing; direct mode. Only the temporary output is modified.
    _check(open_storage(str(Path(path).resolve()), None, 0x12, None, 0, ct.byref(storage)), 'abrir')
    try:
        create = _method(storage, 3, ct.c_long, ct.c_wchar_p, ct.c_uint32, ct.c_uint32, ct.c_uint32, ct.POINTER(ct.c_void_p))
        _check(create(storage, STREAM, 0x1012, 0, 0, ct.byref(stream)), 'crear')
        try:
            write = _method(stream, 4, ct.c_long, ct.c_void_p, ct.c_uint32, ct.POINTER(ct.c_uint32))
            buffer = ct.create_string_buffer(data)
            written = ct.c_uint32()
            _check(write(stream, buffer, len(data), ct.byref(written)), 'guardar')
            if written.value != len(data):
                raise OSError('Windows no pudo guardar la cápsula completa.')
            _check(_method(stream, 8, ct.c_long, ct.c_uint32)(stream, 0), 'confirmar')
        finally:
            _method(stream, 2, ct.c_uint32)(stream)
        _check(_method(storage, 9, ct.c_long, ct.c_uint32)(storage, 0), 'confirmar')
    finally:
        _method(storage, 2, ct.c_uint32)(storage)
    if read_capsule(path) != capsule:
        raise OSError('La cápsula guardada no pasó su verificación de lectura.')
