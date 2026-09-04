'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FountainDecoder, symbolIndexes } = require('../lib/fountain.js');
const { buildPacket, createTransfer, crc32, joinBlocks, parsePacket } = require('../lib/wire.js');

test('fountain symbols are deterministic XOR equations, not a systematic first pass', () => {
  const transferId = 0x12345678;
  const blockCount = 32;
  const firstPass = Array.from({ length: blockCount }, (_, symbolId) =>
    symbolIndexes(blockCount, transferId, symbolId));

  assert(firstPass.some(indexes => indexes.length > 1));
  assert.notDeepEqual(firstPass, Array.from({ length: blockCount }, (_, index) => [index]));
  assert.deepEqual(symbolIndexes(blockCount, transferId, 7), symbolIndexes(blockCount, transferId, 7));
});

test('decoder reports only the blocks solved by the latest symbol', () => {
  const decoder = new FountainDecoder(1, 3, 7);
  decoder.addSymbol(0, Uint8Array.from([1, 2, 3]), 1);
  assert.deepEqual(decoder.lastSolvedIndexes, [0]);
  decoder.addSymbol(0, Uint8Array.from([1, 2, 3]), 1);
  assert.deepEqual(decoder.lastSolvedIndexes, []);
});

test('peeling decoder recovers a transfer from fountain symbols with dropped frames', () => {
  const raw = Uint8Array.from({ length: 9973 }, (_, index) => (index * 29 + 7) & 0xff);
  const transfer = createTransfer(raw, 'sample.bin', 100, 'fountain', 0xaabbccdd);
  const decoder = new FountainDecoder(transfer.blockCount, transfer.blockSize, transfer.transferId);

  for (let symbolId = 0; !decoder.complete && symbolId < transfer.blockCount * 6; symbolId++) {
    if (symbolId % 4 === 0) continue; // lose 25% of the displayed QR frames
    const packet = parsePacket(buildPacket(transfer, symbolId));
    decoder.addSymbol(packet.symbolId, packet.payload, packet.degree);
  }

  assert.equal(decoder.complete, true);
  const decoded = joinBlocks(decoder.blocks, transfer.fileSize);
  assert.deepEqual(decoded, raw);
  assert.equal(crc32(decoded), transfer.fileCrc32);
});

test('v2 packets repeat self-describing metadata so a receiver can join at any symbol', () => {
  const raw = Uint8Array.from([1, 2, 3, 4, 5]);
  const transfer = createTransfer(raw, 'hello.txt', 3, 'fountain', 42);
  const packet = parsePacket(buildPacket(transfer, 9001));

  assert.equal(packet.version, 2);
  assert.equal(packet.codec, 'fountain');
  assert.equal(packet.transferId, 42);
  assert.equal(packet.symbolId, 9001);
  assert.equal(packet.blockCount, 2);
  assert.equal(packet.blockSize, 3);
  assert.equal(packet.fileSize, 5);
  assert.equal(packet.fileName, 'hello.txt');
  assert.equal(packet.fileCrc32, crc32(raw));
  assert(packet.degree >= 1 && packet.degree <= packet.blockCount);
});

test('sequential v2 mode remains a finite series and preserves the final short block', () => {
  const raw = Uint8Array.from([10, 20, 30, 40, 50]);
  const transfer = createTransfer(raw, 'offline.bin', 2, 'sequential', 99);
  const blocks = [];

  for (let index = 0; index < transfer.blockCount; index++) {
    const packet = parsePacket(buildPacket(transfer, index));
    assert.equal(packet.codec, 'sequential');
    blocks.push(packet.payload);
  }

  assert.equal(blocks.at(-1).length, 1);
  assert.deepEqual(joinBlocks(blocks, transfer.fileSize), raw);
});

test('v1 packets are still parseable by the v2 receiver', () => {
  const { buildChunks, buildPacket: buildV1Packet } = require('../lib/chunks.js');
  const packet = parsePacket(buildV1Packet('old.txt', buildChunks(new Uint8Array([1, 2]), 'low'), 0));

  assert.equal(packet.version, 1);
  assert.equal(packet.codec, 'sequential');
  assert.equal(packet.fileName, 'old.txt');
  assert.deepEqual(packet.payload, new Uint8Array([1, 2]));
});
