// PDF.js range streams normally reserve a typed array as large as the input file.
// Keep the parser's missing-range behavior while storing only received chunks.
module.exports = function useBoundedPdfRanges(input) {
  const source = String(input);
  const start = source.indexOf('class ChunkedStream extends Stream {');
  const end = source.indexOf('class ChunkedStreamManager {', start);
  if (start < 0 || end < 0) throw new Error('PDF.js range worker has changed.');
  const classSource = source.slice(start, end);
  const allocate = 'super(new Uint8Array(length), 0, length, null);';
  const readByte = 'return this.bytes[this.pos++];';
  if (!classSource.includes(allocate) || !classSource.includes(readByte)) {
    throw new Error('PDF.js range worker no longer matches the bounded range patch.');
  }
  const sparse = `
class BoundedPdfRangeBytes {
  #chunks = new Map();
  #stored = 0;
  constructor(length, chunkSize) {
    this.length = this.byteLength = length;
    this.chunkSize = chunkSize;
  }
  set(data, position) {
    for (let offset = 0; offset < data.length;) {
      const index = Math.floor(position / this.chunkSize);
      const start = index * this.chunkSize;
      let chunk = this.#chunks.get(index);
      if (!chunk) {
        const size = Math.min(this.chunkSize, this.length - start);
        this.#stored += size;
        if (this.#stored > 192 * 1024 * 1024) {
          throw new Error("PDF supera el límite de contenido activo de 192 MB.");
        }
        chunk = new Uint8Array(size);
        this.#chunks.set(index, chunk);
      }
      const count = Math.min(data.length - offset, chunk.length - (position - start));
      if (count <= 0) throw new Error("Intervalo de PDF inválido.");
      chunk.set(data.subarray(offset, offset + count), position - start);
      offset += count;
      position += count;
    }
  }
  byteAt(position) {
    const index = Math.floor(position / this.chunkSize);
    return this.#chunks.get(index)?.[position - index * this.chunkSize];
  }
  subarray(start, end) {
    start = Math.max(0, start);
    end = Math.min(end, this.length);
    if (end <= start) return new Uint8Array(0);
    const from = Math.floor(start / this.chunkSize);
    const through = Math.floor((end - 1) / this.chunkSize);
    if (from === through) {
      const offset = from * this.chunkSize;
      return this.#chunks.get(from).subarray(start - offset, end - offset);
    }
    if (end - start > 48 * 1024 * 1024) {
      throw new Error("El PDF contiene un objeto individual mayor a 48 MB.");
    }
    const data = new Uint8Array(end - start);
    let position = start;
    for (let index = from; index <= through; index++) {
      const offset = index * this.chunkSize;
      const part = this.#chunks.get(index).subarray(position - offset, end - offset);
      data.set(part, position - start);
      position += part.length;
    }
    return data;
  }
}
`;
  return source.slice(0, start) + sparse + classSource
    .replace(allocate, 'super(new Uint8Array(0), 0, length, null);\n    this.bytes = new BoundedPdfRangeBytes(length, chunkSize);')
    .replace(readByte, 'return this.bytes.byteAt(this.pos++);') + source.slice(end);
};
