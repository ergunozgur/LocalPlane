"""Single-stream APT list decompression, including optional distro liblz4."""

import re
import sys


class UnsupportedCodec(Exception):
    pass


def _library():
    # Use only the system ABI directory, never a library name from package data,
    # an executable lookup, the injected data root or a user-controlled search path.
    abi = getattr(sys.implementation, "_multiarch", "")
    if not re.fullmatch(r"[a-z0-9_]+-linux-gnu[a-z0-9]*", abi):
        raise UnsupportedCodec
    try:
        import ctypes as C

        lib = C.CDLL(f"/usr/lib/{abi}/liblz4.so.1")
        lib.LZ4F_createDecompressionContext.argtypes = [C.POINTER(C.c_void_p), C.c_uint]
        lib.LZ4F_createDecompressionContext.restype = C.c_size_t
        lib.LZ4F_freeDecompressionContext.argtypes = [C.c_void_p]
        lib.LZ4F_freeDecompressionContext.restype = C.c_size_t
        size = C.POINTER(C.c_size_t)
        lib.LZ4F_decompress.argtypes = [C.c_void_p, C.c_void_p, size, C.c_void_p, size, C.c_void_p]
        lib.LZ4F_decompress.restype = C.c_size_t
        lib.LZ4F_isError.argtypes = [C.c_size_t]
        lib.LZ4F_isError.restype = C.c_uint
    except (ImportError, OSError, AttributeError) as exc:
        raise UnsupportedCodec from exc
    return C, lib


def _lz4(data: bytes, limit: int) -> bytearray:
    C, lib = _library()
    context = C.c_void_p()
    if lib.LZ4F_createDecompressionContext(C.byref(context), 100):
        raise ValueError
    try:
        output = bytearray()
        chunk = C.create_string_buffer(min(limit, 256 * 1024))
        source = C.c_char_p(data)
        start = C.cast(source, C.c_void_p).value
        offset = 0
        while len(output) < limit:
            consumed = C.c_size_t(len(data) - offset)
            produced = C.c_size_t(min(len(chunk), limit - len(output)))
            hint = lib.LZ4F_decompress(context, chunk, C.byref(produced), start + offset,
                                        C.byref(consumed), None)
            if lib.LZ4F_isError(hint) or not (consumed.value or produced.value):
                raise ValueError
            offset += consumed.value
            output.extend(chunk[:produced.value])
            if hint == 0:
                if offset != len(data):
                    raise ValueError
                return output
        raise OverflowError
    finally:
        lib.LZ4F_freeDecompressionContext(context)


def decode(data: bytes, extension: str, limit: int) -> bytes | bytearray:
    if limit <= 0:
        raise OverflowError
    if extension == ".lz4":
        return _lz4(data, limit)
    try:
        if extension == ".gz":
            import zlib
            decoder = zlib.decompressobj(wbits=31)
            error = zlib.error
        elif extension == ".xz":
            import lzma
            decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ, memlimit=32 * 1024 * 1024)
            error = lzma.LZMAError
        else:
            raise UnsupportedCodec
    except ImportError as exc:
        raise UnsupportedCodec from exc
    try:
        output = decoder.decompress(data, max_length=limit)
    except error as exc:
        raise ValueError from exc
    if not decoder.eof and len(output) >= limit:
        raise OverflowError
    if not decoder.eof or decoder.unused_data:
        raise ValueError
    return output
