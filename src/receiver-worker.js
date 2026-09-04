import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { FountainDecoder } from '../lib/fountain.js';
import { crc32, joinBlocks, parsePacket, sameTransfer } from '../lib/wire.js';

const readerReady = prepareZXingModule({
  overrides: {
    locateFile(path, prefix) {
      return path.endsWith('.wasm')
        ? new URL('zxing_reader.wasm', self.location.href).href
        : prefix + path;
    },
  },
  fireImmediately: true,
});

const readerOptions = {
  formats: ['QRCode'],
  maxNumberOfSymbols: 1,
  tryRotate: true,
  tryInvert: false,
  tryHarder: false,
  tryDownscale: false,
};

let canvas = null;
let context = null;
let recvChunks;
let recvTotal;
let recvName;
let recvMeta;
let recvDecoder;
let recvSymbols;
let recvBytesSeen;
let recvComplete;
let transferGeneration = 0;

function resetTransfer() {
  transferGeneration++;
  recvChunks = new Map();
  recvTotal = null;
  recvName = '';
  recvMeta = null;
  recvDecoder = null;
  recvSymbols = 0;
  recvBytesSeen = 0;
  recvComplete = false;
}

resetTransfer();

function startTransfer(packet) {
  recvMeta = packet;
  recvTotal = packet.blockCount;
  recvName = packet.fileName;
  if (packet.codec === 'fountain') {
    recvDecoder = new FountainDecoder(packet.blockCount, packet.blockSize, packet.transferId);
  }
  self.postMessage({ type: 'started', total: recvTotal });
}

function postProgress(codec, received, solvedIndexes) {
  self.postMessage({
    type: 'progress',
    codec,
    total: recvTotal,
    received,
    symbols: recvSymbols,
    bytesSeen: recvBytesSeen,
    solvedIndexes,
  });
}

function finishV2(blocks) {
  const bytes = joinBlocks(blocks, recvMeta.fileSize);
  if (crc32(bytes) !== recvMeta.fileCrc32) {
    recvComplete = true;
    self.postMessage({ type: 'checksum-error' });
    return;
  }
  finish(bytes, recvName || 'xcape.bin');
}

function finish(bytes, fileName) {
  recvComplete = true;
  self.postMessage({ type: 'complete', bytes: bytes.buffer, fileName }, [bytes.buffer]);
}

function handleLegacyPacket(packet) {
  if (recvMeta && recvMeta.version !== 1) return;
  if (recvMeta === null) startTransfer(packet);
  if (packet.blockCount !== recvTotal) return;

  self.postMessage({ type: 'scan' });
  if (packet.fileName) recvName = packet.fileName;
  if (recvChunks.has(packet.symbolId)) return;

  recvChunks.set(packet.symbolId, packet.payload);
  recvSymbols++;
  recvBytesSeen += packet.payload.length;
  postProgress('legacy', recvChunks.size, [packet.symbolId]);
  if (recvChunks.size === recvTotal) {
    const blocks = Array.from({ length: recvTotal }, (_, index) => recvChunks.get(index));
    const size = blocks.reduce((sum, block) => sum + block.length, 0);
    finish(joinBlocks(blocks, size), recvName || 'xcape.bin');
  }
}

function handleCode(bytes) {
  const packet = parsePacket(bytes);
  if (!packet || recvComplete) return;

  if (packet.version === 1) {
    handleLegacyPacket(packet);
    return;
  }

  if (recvMeta === null) startTransfer(packet);
  if (!sameTransfer(packet, recvMeta)) return;

  self.postMessage({ type: 'scan' });
  if (packet.fileName) recvName = packet.fileName;

  if (packet.codec === 'fountain') {
    if (recvDecoder.seenSymbols.has(packet.symbolId)) return;
    recvDecoder.addSymbol(packet.symbolId, packet.payload, packet.degree);
    recvSymbols++;
    recvBytesSeen += packet.payload.length;
    postProgress('fountain', recvDecoder.solvedCount, recvDecoder.lastSolvedIndexes);
    if (recvDecoder.complete) finishV2(recvDecoder.blocks);
    return;
  }

  if (recvChunks.has(packet.symbolId)) return;
  recvChunks.set(packet.symbolId, packet.payload);
  recvSymbols++;
  recvBytesSeen += packet.payload.length;
  postProgress('sequential', recvChunks.size, [packet.symbolId]);
  if (recvChunks.size === recvTotal) {
    finishV2(Array.from({ length: recvTotal }, (_, index) => recvChunks.get(index)));
  }
}

async function scanFrame({ bitmap, imageData }) {
  const generation = transferGeneration;
  try {
    await readerReady;
    if (generation !== transferGeneration) return;
    if (bitmap) {
      if (!canvas || canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        context = canvas.getContext('2d', { willReadFrequently: true });
      }
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      bitmap = null;
      imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    }
    const results = await readBarcodes(imageData, readerOptions);
    if (generation !== transferGeneration) return;
    const result = results.find(candidate => candidate.isValid && candidate.format === 'QRCode');
    if (result) handleCode(result.bytes);
  } catch (error) {
    if (bitmap) bitmap.close();
    self.postMessage({ type: 'scanner-error', message: error.message || String(error) });
  } finally {
    self.postMessage({ type: 'frame-done' });
  }
}

self.onmessage = event => {
  if (event.data.type === 'scan') scanFrame(event.data);
  if (event.data.type === 'reset') resetTransfer();
};

readerReady
  .then(() => self.postMessage({ type: 'ready' }))
  .catch(error => self.postMessage({ type: 'scanner-error', message: error.message || String(error) }));
