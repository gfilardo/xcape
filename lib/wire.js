'use strict';

const { encodeSymbol } = require('./fountain.js');

const VERSION = 2;
const FIXED_HEADER_BYTES = 26;
const MAX_NAME_BYTES = 255 - FIXED_HEADER_BYTES;
const CODEC = Object.freeze({ sequential: 0, fountain: 1 });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function randomUint32() {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    return globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
  }
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function encodeFileName(fileName) {
  const encoder = new TextEncoder();
  const parts = [];
  let length = 0;
  for (const character of String(fileName)) {
    const part = encoder.encode(character);
    if (length + part.length > MAX_NAME_BYTES) break;
    parts.push(part);
    length += part.length;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function createTransfer(rawBytes, fileName, blockSize, codec = 'fountain', transferId = randomUint32()) {
  if (!(rawBytes instanceof Uint8Array)) rawBytes = new Uint8Array(rawBytes);
  if (!Number.isInteger(blockSize) || blockSize < 1 || blockSize > 0xffff) {
    throw new RangeError('block size must be between 1 and 65535');
  }
  if (rawBytes.length > 0xffffffff) throw new RangeError('files larger than 4 GiB are not supported');
  if (!(codec in CODEC)) throw new RangeError(`unknown codec: ${codec}`);

  const blockCount = Math.max(1, Math.ceil(rawBytes.length / blockSize));
  if (blockCount > 0xffff) throw new RangeError('file requires more than 65535 source blocks');

  const blocks = [];
  for (let offset = 0; offset < rawBytes.length; offset += blockSize) {
    blocks.push(rawBytes.slice(offset, offset + blockSize));
  }
  if (blocks.length === 0) blocks.push(new Uint8Array(0));

  const nameBytes = encodeFileName(fileName);
  return {
    version: VERSION,
    codec,
    transferId: transferId >>> 0,
    blockCount,
    blockSize,
    fileSize: rawBytes.length,
    fileCrc32: crc32(rawBytes),
    fileName: new TextDecoder().decode(nameBytes),
    nameBytes,
    blocks,
  };
}

function buildPacket(transfer, symbolId) {
  symbolId >>>= 0;
  let payload;
  let degree = 1;

  if (transfer.codec === 'fountain') {
    const symbol = encodeSymbol(transfer.blocks, transfer.blockSize, transfer.transferId, symbolId);
    payload = symbol.payload;
    degree = symbol.degree;
  } else {
    if (symbolId >= transfer.blockCount) throw new RangeError('sequential symbol index is out of range');
    payload = transfer.blocks[symbolId];
  }

  const headerLength = FIXED_HEADER_BYTES + transfer.nameBytes.length;
  const packet = new Uint8Array(headerLength + payload.length);
  const view = new DataView(packet.buffer);
  view.setUint8(0, VERSION);
  view.setUint8(1, CODEC[transfer.codec]);
  view.setUint8(2, headerLength);
  view.setUint8(3, transfer.nameBytes.length);
  view.setUint32(4, transfer.transferId, false);
  view.setUint32(8, symbolId, false);
  view.setUint16(12, transfer.blockCount, false);
  view.setUint16(14, transfer.blockSize, false);
  view.setUint32(16, transfer.fileSize, false);
  view.setUint32(20, transfer.fileCrc32, false);
  view.setUint16(24, degree, false);
  packet.set(transfer.nameBytes, FIXED_HEADER_BYTES);
  packet.set(payload, headerLength);
  return packet;
}

function parsePacket(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 1) return null;

  if (bytes[0] === 1) {
    if (bytes.length < 6) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const nameLength = view.getUint8(5);
    const symbolId = view.getUint16(1, false);
    const blockCount = view.getUint16(3, false);
    if (6 + nameLength > bytes.length) return null;
    if (blockCount === 0 || symbolId >= blockCount) return null;
    return {
      version: 1,
      codec: 'sequential',
      transferId: null,
      symbolId,
      blockCount,
      blockSize: null,
      fileSize: null,
      fileCrc32: null,
      degree: 1,
      fileName: new TextDecoder().decode(bytes.slice(6, 6 + nameLength)),
      payload: bytes.slice(6 + nameLength),
    };
  }

  if (bytes[0] !== VERSION || bytes.length < FIXED_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const codecId = view.getUint8(1) & 0x03;
  const headerLength = view.getUint8(2);
  const nameLength = view.getUint8(3);
  if (codecId > CODEC.fountain || headerLength < FIXED_HEADER_BYTES ||
      headerLength > bytes.length || FIXED_HEADER_BYTES + nameLength > headerLength) return null;

  const blockCount = view.getUint16(12, false);
  const blockSize = view.getUint16(14, false);
  const fileSize = view.getUint32(16, false);
  const symbolId = view.getUint32(8, false);
  const degree = view.getUint16(24, false);
  if (blockCount === 0 || blockSize === 0 || fileSize > blockCount * blockSize) return null;
  if (codecId === CODEC.sequential && symbolId >= blockCount) return null;
  if (degree < 1 || degree > blockCount || (codecId === CODEC.sequential && degree !== 1)) return null;

  return {
    version: VERSION,
    codec: codecId === CODEC.fountain ? 'fountain' : 'sequential',
    transferId: view.getUint32(4, false),
    symbolId,
    blockCount,
    blockSize,
    fileSize,
    fileCrc32: view.getUint32(20, false),
    degree,
    fileName: new TextDecoder().decode(bytes.slice(FIXED_HEADER_BYTES, FIXED_HEADER_BYTES + nameLength)),
    payload: bytes.slice(headerLength),
  };
}

function sameTransfer(a, b) {
  return a.version === b.version && a.transferId === b.transferId &&
    a.codec === b.codec && a.blockCount === b.blockCount &&
    a.blockSize === b.blockSize && a.fileSize === b.fileSize &&
    a.fileCrc32 === b.fileCrc32;
}

function joinBlocks(blocks, fileSize) {
  const bytes = new Uint8Array(fileSize);
  let offset = 0;
  for (const block of blocks) {
    if (offset >= fileSize) break;
    const length = Math.min(block.length, fileSize - offset);
    bytes.set(block.subarray(0, length), offset);
    offset += length;
  }
  return bytes;
}

module.exports = {
  CODEC,
  FIXED_HEADER_BYTES,
  VERSION,
  buildPacket,
  createTransfer,
  crc32,
  joinBlocks,
  parsePacket,
  sameTransfer,
};
