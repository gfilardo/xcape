'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_ERROR_CORRECTION, DENSITY, buildChunks, buildPacket } = require('../lib/chunks.js');

// buildChunks

test('buildChunks: empty input produces one empty chunk', () => {
  const chunks = buildChunks(new Uint8Array(0), 'low');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, 0);
});

test('buildChunks: single chunk when data fits', () => {
  const bytes = new Uint8Array(100);
  const chunks = buildChunks(bytes, 'low'); // low = 200 bytes
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, 100);
});

test('buildChunks: exact multiple splits evenly', () => {
  const size = DENSITY.low.bytes; // 200
  const bytes = new Uint8Array(size * 3);
  const chunks = buildChunks(bytes, 'low');
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, size);
  assert.equal(chunks[2].length, size);
});

test('buildChunks: last chunk is smaller when not exact multiple', () => {
  const size = DENSITY.low.bytes; // 200
  const bytes = new Uint8Array(size + 50);
  const chunks = buildChunks(bytes, 'low');
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, size);
  assert.equal(chunks[1].length, 50);
});

test('buildChunks: respects density key', () => {
  const bytes = new Uint8Array(2100);
  assert.equal(buildChunks(bytes, 'low').length, 11);   // 200-byte chunks
  assert.equal(buildChunks(bytes, 'medium').length, 5); // 500-byte chunks
  assert.equal(buildChunks(bytes, 'high').length, 3);   // 900-byte chunks
  assert.equal(buildChunks(bytes, 'ultra').length, 2);  // 2,000-byte chunks
});

test('QR error correction defaults to low independently of density', () => {
  assert.equal(DEFAULT_ERROR_CORRECTION, 'L');
  assert.equal(DENSITY.high.bytes, 900);
  assert.equal(DENSITY.ultra.bytes, 2000);
});

test('buildChunks: preserves byte content', () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const chunks = buildChunks(bytes, 'low');
  assert.deepEqual(chunks[0], bytes);
});

// buildPacket

test('buildPacket: first chunk includes filename', () => {
  const chunks = buildChunks(new Uint8Array(10), 'low');
  const packet = buildPacket('hello.txt', chunks, 0);
  const view = new DataView(packet.buffer);
  const nameLen = view.getUint8(5);
  const name = new TextDecoder().decode(packet.slice(6, 6 + nameLen));
  assert.equal(name, 'hello.txt');
});

test('buildPacket: non-first chunk omits filename', () => {
  const chunks = buildChunks(new Uint8Array(500), 'low');
  const packet = buildPacket('hello.txt', chunks, 1);
  const view = new DataView(packet.buffer);
  assert.equal(view.getUint8(5), 0); // nameLen = 0
  assert.equal(packet.length, 6 + chunks[1].length);
});

test('buildPacket: header fields are correct', () => {
  const chunks = buildChunks(new Uint8Array(450), 'low');
  const packet = buildPacket('f.bin', chunks, 1);
  const view = new DataView(packet.buffer);
  assert.equal(view.getUint8(0), 1);              // version
  assert.equal(view.getUint16(1, false), 1);      // chunk index
  assert.equal(view.getUint16(3, false), chunks.length); // total chunks
});

test('buildPacket: total packet length is correct for first chunk', () => {
  const chunks = buildChunks(new Uint8Array(100), 'low');
  const nameBytes = new TextEncoder().encode('test.txt');
  const packet = buildPacket('test.txt', chunks, 0);
  assert.equal(packet.length, 6 + nameBytes.length + chunks[0].length);
});

test('buildPacket: file bytes are present in packet', () => {
  const bytes = new Uint8Array([10, 20, 30]);
  const chunks = buildChunks(bytes, 'low');
  const packet = buildPacket('x', chunks, 0);
  const nameLen = new DataView(packet.buffer).getUint8(5);
  const fileSlice = packet.slice(6 + nameLen);
  assert.deepEqual(fileSlice, bytes);
});
