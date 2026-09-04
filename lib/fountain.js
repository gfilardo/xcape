'use strict';

// A small LT fountain code. Each encoded symbol is the XOR of a deterministic
// random subset of the source blocks. The robust soliton distribution produces
// mostly small equations, which makes belief-propagation ("peeling") decoding
// practical while still occasionally connecting distant parts of the graph.

const distributionCache = new Map();

function mix32(value) {
  value = Math.imul(value ^ (value >>> 16), 0x21f0aaad);
  value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
  return (value ^ (value >>> 15)) >>> 0;
}

function makeRng(seed) {
  let state = mix32(seed) || 0x6d2b79f5;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function robustSolitonCdf(blockCount, c = 0.1, delta = 0.05) {
  const key = `${blockCount}:${c}:${delta}`;
  if (distributionCache.has(key)) return distributionCache.get(key);

  if (blockCount === 1) {
    const only = new Float64Array([1]);
    distributionCache.set(key, only);
    return only;
  }

  const weights = new Float64Array(blockCount);
  const r = c * Math.log(blockCount / delta) * Math.sqrt(blockCount);
  const spike = Math.max(1, Math.min(blockCount, Math.floor(blockCount / r)));

  weights[0] = 1 / blockCount;
  for (let degree = 2; degree <= blockCount; degree++) {
    weights[degree - 1] = 1 / (degree * (degree - 1));
  }
  for (let degree = 1; degree < spike; degree++) {
    weights[degree - 1] += r / (degree * blockCount);
  }
  weights[spike - 1] += r * Math.log(r / delta) / blockCount;

  let sum = 0;
  for (const weight of weights) sum += Math.max(0, weight);
  const cdf = new Float64Array(blockCount);
  let cumulative = 0;
  for (let i = 0; i < weights.length; i++) {
    cumulative += Math.max(0, weights[i]) / sum;
    cdf[i] = cumulative;
  }
  cdf[cdf.length - 1] = 1;
  distributionCache.set(key, cdf);
  return cdf;
}

function chooseDegree(blockCount, random) {
  const cdf = robustSolitonCdf(blockCount);
  const sample = random();
  let low = 0;
  let high = cdf.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sample <= cdf[mid]) high = mid;
    else low = mid + 1;
  }
  return low + 1;
}

function symbolIndexes(blockCount, transferId, symbolId, encodedDegree) {
  if (!Number.isInteger(blockCount) || blockCount < 1 || blockCount > 0xffff) {
    throw new RangeError('source block count must be between 1 and 65535');
  }

  const seed = (transferId ^ Math.imul(symbolId, 0x9e3779b1)) >>> 0;
  const degree = encodedDegree === undefined
    ? chooseDegree(blockCount, makeRng(seed ^ 0xa5a5a5a5))
    : encodedDegree;
  if (!Number.isInteger(degree) || degree < 1 || degree > blockCount) {
    throw new RangeError('symbol degree must be between 1 and the source block count');
  }
  const random = makeRng(seed ^ 0x5a5a5a5a);
  const selected = new Set();

  // Floyd's algorithm samples `degree` distinct indexes without shuffling all K.
  for (let j = blockCount - degree; j < blockCount; j++) {
    const candidate = Math.floor(random() * (j + 1));
    selected.add(selected.has(candidate) ? j : candidate);
  }
  return Array.from(selected).sort((a, b) => a - b);
}

function xorInto(target, source) {
  for (let i = 0; i < source.length; i++) target[i] ^= source[i];
}

function encodeSymbol(blocks, blockSize, transferId, symbolId) {
  const indexes = symbolIndexes(blocks.length, transferId, symbolId);
  const payload = new Uint8Array(blockSize);
  for (const index of indexes) xorInto(payload, blocks[index]);
  return { degree: indexes.length, indexes, payload };
}

class FountainDecoder {
  constructor(blockCount, blockSize, transferId) {
    this.blockCount = blockCount;
    this.blockSize = blockSize;
    this.transferId = transferId >>> 0;
    this.blocks = new Array(blockCount);
    this.equations = [];
    this.seenSymbols = new Set();
    this.solvedCount = 0;
    this.lastSolvedIndexes = [];
  }

  addSymbol(symbolId, payload, degree) {
    this.lastSolvedIndexes = [];
    symbolId >>>= 0;
    if (this.seenSymbols.has(symbolId)) return false;
    this.seenSymbols.add(symbolId);

    const data = new Uint8Array(this.blockSize);
    data.set(payload.subarray(0, this.blockSize));
    const indexes = new Set(symbolIndexes(this.blockCount, this.transferId, symbolId, degree));

    for (const index of Array.from(indexes)) {
      if (this.blocks[index]) {
        xorInto(data, this.blocks[index]);
        indexes.delete(index);
      }
    }

    if (indexes.size === 0) return false;
    const equation = { indexes, data };
    this.equations.push(equation);
    this.#peel();
    return true;
  }

  #peel() {
    const queue = this.equations.filter(equation => equation.indexes.size === 1);

    while (queue.length) {
      const equation = queue.pop();
      if (equation.indexes.size !== 1) continue;
      const index = equation.indexes.values().next().value;

      if (!this.blocks[index]) {
        this.blocks[index] = equation.data.slice();
        this.solvedCount++;
        this.lastSolvedIndexes.push(index);
      }

      const block = this.blocks[index];
      for (const other of this.equations) {
        if (other === equation || !other.indexes.delete(index)) continue;
        xorInto(other.data, block);
        if (other.indexes.size === 1) queue.push(other);
      }
      equation.indexes.clear();
    }

    this.equations = this.equations.filter(equation => equation.indexes.size > 0);
  }

  get complete() {
    return this.solvedCount === this.blockCount;
  }
}

module.exports = {
  FountainDecoder,
  encodeSymbol,
  robustSolitonCdf,
  symbolIndexes,
  xorInto,
};
