import QRCode from 'qrcode';
import { DEFAULT_ERROR_CORRECTION, DENSITY } from '../lib/chunks.js';
import { buildPacket, createTransfer } from '../lib/wire.js';

let densityKey = 'high';
let errorCorrectionLevel = DEFAULT_ERROR_CORRECTION;

// ── wake lock ──────────────────────────────────────────────────
let wakeLock = null;

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* denied or unsupported */ }
}

function releaseWakeLock() {
  if (wakeLock) { wakeLock.release(); wakeLock = null; }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (sendTimer !== null || recvStream !== null)) {
    acquireWakeLock();
  }
});

// ── mode toggle ────────────────────────────────────────────────
function setMode(mode) {
  document.getElementById('panel-send').classList.toggle('active', mode === 'send');
  document.getElementById('panel-recv').classList.toggle('active', mode === 'recv');
  document.getElementById('btn-send').classList.toggle('active', mode === 'send');
  document.getElementById('btn-recv').classList.toggle('active', mode === 'recv');
  if (mode === 'send') stopCamera();
}

// ── SEND ───────────────────────────────────────────────────────
let chunks = [];
let rawBytes = null;
let chunkIndex = 0;
let loopCount = 1;
let transfer = null;
let codingMode = 'fountain';
let sendTimer = null;
let sendFps = 15;
let intervalMs = 1000 / sendFps;
let nextFrameAt = 0;
let currentFileName = '';
let currentSizeStr  = '';
let sourceMode = 'file';

const dropZone   = document.getElementById('drop-zone');
const fileInput  = document.getElementById('file-input');
const fileZone   = document.getElementById('file-zone');
const textZone   = document.getElementById('text-zone');
const sendUI     = document.getElementById('send-ui');
const qrCanvas   = document.getElementById('qr-canvas');
const fileInfoEl = document.getElementById('file-info');

function setSourceMode(mode) {
  if (mode === sourceMode) return;
  if (rawBytes !== null) resetSend();
  sourceMode = mode;
  document.getElementById('src-file').classList.toggle('active', mode === 'file');
  document.getElementById('src-text').classList.toggle('active', mode === 'text');
  fileZone.style.display = mode === 'file' ? '' : 'none';
  textZone.style.display = mode === 'text' ? '' : 'none';
}

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (file) loadFile(file);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) loadFile(fileInput.files[0]);
});

document.getElementById('send-progress').parentElement.addEventListener('click', e => {
  if (!chunks.length || codingMode === 'fountain') return;
  const rect = e.currentTarget.getBoundingClientRect();
  const idx  = Math.min(chunks.length - 1, Math.floor((e.clientX - rect.left) / rect.width * chunks.length));
  chunkIndex = idx;
  showChunk(idx);
  if (!dtmfSendOn) restartTimer();
});

function setSendFps(fps) {
  sendFps = fps;
  intervalMs = 1000 / fps;
  [1, 2, 5, 10, 15, 20, 30].forEach(value =>
    document.getElementById('fps-' + value).classList.toggle('active', value === fps));
  if (sendTimer && !dtmfSendOn) restartTimer();
}

function rebuildChunks() {
  transfer = createTransfer(rawBytes, currentFileName, DENSITY[densityKey].bytes, codingMode);
  chunks = transfer.blocks;
}

function updateSendInfo() {
  const units = codingMode === 'fountain' ? 'source blocks' : 'chunks';
  fileInfoEl.innerHTML = `<strong>${escHtml(currentFileName)}</strong> &nbsp;·&nbsp; ${currentSizeStr} &nbsp;·&nbsp; ${chunks.length} ${units} &nbsp;·&nbsp; ${codingMode}`;
  document.getElementById('send-progress-wrap').style.display = codingMode === 'fountain' ? 'none' : '';
  document.getElementById('send-progress-hint').style.display = codingMode === 'fountain' ? 'none' : '';
}

function setCodingMode(mode) {
  if (mode === codingMode) return;
  codingMode = mode;
  document.getElementById('mode-fountain').classList.toggle('active', mode === 'fountain');
  document.getElementById('mode-sequential').classList.toggle('active', mode === 'sequential');
  if (!rawBytes) return;
  rebuildChunks();
  chunkIndex = 0;
  loopCount = 1;
  updateSendInfo();
  showChunk(0);
  if (!dtmfSendOn) restartTimer();
}

function setDensity(key) {
  densityKey = key;
  ['low', 'medium', 'high', 'ultra'].forEach(k =>
    document.getElementById('den-' + k).classList.toggle('active', k === key));
  if (!rawBytes) return;
  rebuildChunks();
  chunkIndex = 0;
  updateSendInfo();
  showChunk(0);
  if (!dtmfSendOn) restartTimer();
}

function setErrorCorrection(level) {
  errorCorrectionLevel = level;
  ['L', 'M', 'Q', 'H'].forEach(value =>
    document.getElementById('ec-' + value).classList.toggle('active', value === level));

  // A 2 KB payload plus the repeated v2 header exceeds QR v40 at Q/H.
  const ultraButton = document.getElementById('den-ultra');
  ultraButton.disabled = level === 'Q' || level === 'H';
  if (ultraButton.disabled && densityKey === 'ultra') {
    setDensity('high');
    return;
  }
  if (rawBytes) showChunk(chunkIndex);
}

async function loadFile(file) {
  const buffer = await file.arrayBuffer();
  loadData(file.name, new Uint8Array(buffer));
}

function loadData(name, bytes) {
  currentFileName = name;
  rawBytes = bytes;

  const len = bytes.length;
  currentSizeStr = len < 1024
    ? len + ' B'
    : len < 1048576
      ? (len / 1024).toFixed(1) + ' KB'
      : (len / 1048576).toFixed(2) + ' MB';

  rebuildChunks();

  updateSendInfo();

  chunkIndex = 0;
  loopCount  = 1;
  fileZone.style.display = 'none';
  textZone.style.display = 'none';
  sendUI.style.display   = 'block';

  showChunk(0);
  if (!dtmfSendOn) restartTimer();
  acquireWakeLock();
}

function showChunk(idx) {
  const symbolId = codingMode === 'fountain' ? idx >>> 0 : idx;
  const packet = buildPacket(transfer, symbolId);
  QRCode.toCanvas(qrCanvas, [{ data: packet, mode: 'byte' }], { width: 480, margin: 2, errorCorrectionLevel }, err => {
    if (err) console.error('QR error', err);
  });
  document.getElementById('send-position').innerHTML = codingMode === 'fountain'
    ? `Fountain symbol <span>${idx + 1}</span> &nbsp;·&nbsp; <span>${chunks.length}</span> source blocks`
    : `Chunk <span>${idx + 1}</span> of <span>${chunks.length}</span> &nbsp;·&nbsp; loop <span>${loopCount}</span>`;
  if (codingMode === 'sequential') {
    const pct = ((idx + 1) / chunks.length * 100).toFixed(0);
    document.getElementById('send-progress').style.width = pct + '%';
  }
}

function restartTimer() {
  if (sendTimer) cancelAnimationFrame(sendTimer);
  nextFrameAt = performance.now() + intervalMs;
  sendTimer = requestAnimationFrame(sendLoop);
}

function sendLoop(now) {
  if (now >= nextFrameAt) {
    advanceChunk();
    nextFrameAt += intervalMs;
    if (nextFrameAt <= now) nextFrameAt = now + intervalMs;
  }
  sendTimer = requestAnimationFrame(sendLoop);
}

function advanceChunk() {
  if (codingMode === 'fountain') {
    chunkIndex = (chunkIndex + 1) >>> 0;
  } else {
    chunkIndex = (chunkIndex + 1) % chunks.length;
  }
  if (codingMode === 'sequential' && chunkIndex === 0) {
    loopCount++;
  }
  showChunk(chunkIndex);
}

function resetSend() {
  if (sendTimer) cancelAnimationFrame(sendTimer);
  sendTimer = null;
  releaseWakeLock();
  if (dtmfSendOn) disableDtmfSend();
  chunks = [];
  transfer = null;
  rawBytes = null;
  chunkIndex = 0;
  loopCount = 1;
  fileInput.value = '';
  fileZone.style.display = sourceMode === 'file' ? '' : 'none';
  textZone.style.display = sourceMode === 'text' ? '' : 'none';
  sendUI.style.display = 'none';
}

// ── RECEIVE ────────────────────────────────────────────────────
let recvStream    = null;
let scanRAF       = null;
let recvSymbols   = 0;
let recvBytesSeen = 0;
let recvComplete  = false;
let recvBlob      = null;
let recvStartTime = null;
let recvEndTime   = null;
let scanPending   = false;
let scannerReady  = false;

const video      = document.getElementById('recv-video');
const recvCanvas = document.getElementById('recv-canvas');
const recvCtx    = recvCanvas.getContext('2d', { willReadFrequently: true });
const receiverWorker = new Worker('receiver-worker.js');

receiverWorker.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'ready') {
    scannerReady = true;
    if (recvStream && recvSymbols === 0) {
      document.getElementById('recv-status-text').textContent = 'Waiting for QR codes…';
    }
    return;
  }
  if (message.type === 'frame-done') {
    scanPending = false;
    return;
  }
  if (message.type === 'scanner-error') {
    document.getElementById('recv-error').textContent = 'QR scanner error: ' + message.message;
    return;
  }
  if (message.type === 'scan') {
    flashScanBox();
    emitDtmfAck();
    return;
  }
  if (message.type === 'started') {
    buildGrid(message.total);
    document.getElementById('recv-status').style.display = '';
    return;
  }
  if (message.type === 'progress') {
    recvSymbols = message.symbols;
    recvBytesSeen = message.bytesSeen;
    for (const index of message.solvedIndexes) markChunk(index);
    const label = message.codec === 'fountain'
      ? `<strong>${message.received}</strong> of <strong>${message.total}</strong> source blocks decoded<br><small>${message.symbols} fountain symbols scanned</small>`
      : `<strong>${message.received}</strong> of <strong>${message.total}</strong> ${message.codec === 'legacy' ? 'legacy ' : ''}chunks received`;
    updateReceiveStats(label);
    return;
  }
  if (message.type === 'checksum-error') {
    recvComplete = true;
    stopCamera();
    document.getElementById('recv-error').textContent = 'Transfer checksum failed. Please start over.';
    return;
  }
  if (message.type === 'complete') {
    finishRecv(new Uint8Array(message.bytes), message.fileName);
  }
});

async function startCamera() {
  const errEl = document.getElementById('recv-error');
  errEl.textContent = '';

  if (!window.isSecureContext || !navigator.mediaDevices) {
    errEl.innerHTML = 'Camera requires HTTPS. Serve with:<br><code>npx http-server . -S -p 8443</code><br>then open <b>https://&lt;your-ip&gt;:8443</b>';
    return;
  }

  try {
    recvStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
      }
    });
    video.srcObject = recvStream;
    await video.play();
    document.getElementById('start-camera-btn').style.display = 'none';
    document.getElementById('video-wrap').style.display = '';
    document.getElementById('recv-status').style.display = '';
    document.getElementById('recv-status-text').textContent = scannerReady
      ? 'Waiting for QR codes…'
      : 'Loading WebAssembly scanner…';
    acquireWakeLock();
    scanLoop();
  } catch (e) {
    errEl.textContent = 'Camera error: ' + e.message;
  }
}

function scanLoop() {
  scanRAF = requestAnimationFrame(async () => {
    if (!scanPending && video.readyState >= 2 && recvStream) {
      scanPending = true;
      const size = Math.floor(Math.min(video.videoWidth, video.videoHeight) * 0.8);
      const x = Math.floor((video.videoWidth - size) / 2);
      const y = Math.floor((video.videoHeight - size) / 2);
      try {
        if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
          const bitmap = await createImageBitmap(video, x, y, size, size);
          if (!recvStream || recvComplete) {
            bitmap.close();
            scanPending = false;
          } else {
            receiverWorker.postMessage({ type: 'scan', bitmap }, [bitmap]);
          }
        } else {
          if (recvCanvas.width !== size) recvCanvas.width = size;
          if (recvCanvas.height !== size) recvCanvas.height = size;
          recvCtx.drawImage(video, x, y, size, size, 0, 0, size, size);
          const imageData = recvCtx.getImageData(0, 0, size, size);
          receiverWorker.postMessage({ type: 'scan', imageData }, [imageData.data.buffer]);
        }
      } catch (error) {
        scanPending = false;
        document.getElementById('recv-error').textContent = 'Camera frame error: ' + error.message;
      }
    }
    if (!recvComplete && recvStream) scanLoop();
  });
}

let flashTimer = null;

function flashScanBox() {
  const box = document.querySelector('.scan-box');
  if (!box) return;
  box.classList.add('flash');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => box.classList.remove('flash'), 200);
}

function emitDtmfAck() {
  if (!dtmfRecvOn) return;
  const now = Date.now();
  if (now - dtmfLastEmit > DTMF_COOLDOWN_MS) {
    dtmfLastEmit = now;
    playDtmf();
  }
}

function markChunk(index) {
  const prev = document.querySelector('.chunk-dot.last');
  if (prev) prev.classList.remove('last');
  const dot = document.querySelector(`.chunk-dot[data-i="${index}"]`);
  if (dot) {
    dot.classList.add('last');
    dot.classList.add('got');
  }
}

function updateReceiveStats(statusHtml) {
  const now = Date.now();
  if (recvSymbols === 1) recvStartTime = now;
  recvEndTime = now;
  if (recvSymbols > 1 && recvEndTime > recvStartTime) {
    const kbps = (recvBytesSeen / 1024 / ((recvEndTime - recvStartTime) / 1000)).toFixed(1);
    document.getElementById('recv-speed').textContent = `≈ ${kbps} KB/s`;
  }
  document.getElementById('recv-status-text').innerHTML = statusHtml;
}

function buildGrid(total) {
  const grid = document.getElementById('chunks-grid');
  grid.innerHTML = '';

  const size = total > 500 ? 3 : total > 200 ? 4 : total > 100 ? 6 : total > 50 ? 8 : 10;
  grid.style.setProperty('--dot-size', size + 'px');

  for (let i = 0; i < total; i++) {
    const d = document.createElement('div');
    d.className = 'chunk-dot';
    d.dataset.i = i;
    grid.appendChild(d);
  }
}

// ── MIME detection ─────────────────────────────────────────────
function sniffMime(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  // no null bytes + valid UTF-8 → text
  const sample = bytes.slice(0, Math.min(bytes.length, 1024));
  if (!sample.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(sample); return 'text/plain'; } catch {}
  }
  return 'application/octet-stream';
}

async function copyToClipboard(bytes, mime) {
  if (mime === 'text/plain') {
    await navigator.clipboard.writeText(new TextDecoder().decode(bytes));
    return;
  }
  if (mime === 'image/png') {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
    return;
  }
  // JPEG / GIF / WebP → rasterise to PNG via canvas
  const img = new Image();
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
  img.src = blobUrl;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width  = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  URL.revokeObjectURL(blobUrl);
  await new Promise((resolve, reject) => {
    canvas.toBlob(async png => {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        resolve();
      } catch (e) { reject(e); }
    }, 'image/png');
  });
}

function finishRecv(bytes, fileName) {
  recvComplete = true;
  stopCamera();

  const mime = sniffMime(bytes);
  recvBlob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(recvBlob);

  document.getElementById('video-wrap').style.display = 'none';
  document.getElementById('recv-status').style.display = 'none';
  document.getElementById('recv-done').style.display = 'block';
  document.getElementById('recv-done-text').textContent =
    `"${fileName}" received (${(bytes.length / 1024).toFixed(1)} KB)`;

  const copyBtn     = document.getElementById('copy-btn');
  const downloadBtn = document.getElementById('download-btn');
  const canCopy = ['text/plain', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime);

  const copyLabel = mime.startsWith('image/') ? 'Copy image' : 'Copy text';
  copyBtn.textContent   = copyLabel;
  copyBtn.style.display = canCopy ? '' : 'none';
  downloadBtn.className = 'btn ' + (canCopy ? 'btn-ghost' : 'btn-primary');

  copyBtn.onclick = async () => {
    try {
      await copyToClipboard(bytes, mime);
      copyBtn.textContent = 'Copied!';
    } catch {
      copyBtn.textContent = 'Copy failed';
    }
    setTimeout(() => { copyBtn.textContent = copyLabel; }, 2000);
  };

  downloadBtn.href     = url;
  downloadBtn.download = fileName;
}

function stopCamera() {
  if (scanRAF) cancelAnimationFrame(scanRAF);
  scanRAF = null;
  if (recvStream) { recvStream.getTracks().forEach(t => t.stop()); recvStream = null; }
  releaseWakeLock();
}

function resetRecv() {
  stopCamera();
  receiverWorker.postMessage({ type: 'reset' });
  scanPending   = false;
  recvSymbols   = 0;
  recvBytesSeen = 0;
  recvComplete  = false;
  recvBlob      = null;
  recvStartTime = null;
  recvEndTime   = null;
  document.getElementById('recv-done').style.display = 'none';
  document.getElementById('recv-status').style.display = 'none';
  document.getElementById('video-wrap').style.display = 'none';
  document.getElementById('start-camera-btn').style.display = '';
  document.getElementById('recv-speed').textContent = '';
  document.getElementById('recv-error').textContent = '';
  const copyBtn = document.getElementById('copy-btn');
  copyBtn.style.display = 'none';
  copyBtn.textContent   = 'Copy';
  document.getElementById('download-btn').className = 'btn btn-primary';
}

// ── utils ──────────────────────────────────────────────────────
function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── DTMF ───────────────────────────────────────────────────────
const DTMF_FREQS        = [1400, 2800];
const DTMF_DURATION     = 0.1;   // seconds
const DTMF_MIN_DB       = -50;   // dBFS floor to consider a signal
const DTMF_SNR_DB       = 18;    // dB above noise floor required
const DTMF_FRAMES_REQ   = 3;     // consecutive frames to confirm
const DTMF_COOLDOWN_MS  = 400;   // silence after detection

let audioCtx       = null;
let dtmfSendOn     = false;
let dtmfRecvOn     = false;
let micStream      = null;
let micAnalyser    = null;
let micRAF         = null;
let dtmfFrameCount  = 0;
let dtmfCooldown    = false;
let dtmfLastEmit    = 0;

function getAudioCtx() {
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function playDtmf() {
  const ctx = getAudioCtx();
  const now = ctx.currentTime;
  DTMF_FREQS.forEach(freq => {
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.4, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + DTMF_DURATION);
    osc.start(now);
    osc.stop(now + DTMF_DURATION + 0.01);
  });
}

async function startMicListen() {
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  } catch {
    alert('Microphone access denied — DTMF ACK disabled');
    disableDtmfSend();
    return;
  }
  const ctx = getAudioCtx();
  const src = ctx.createMediaStreamSource(micStream);
  micAnalyser = ctx.createAnalyser();
  micAnalyser.fftSize = 4096;
  micAnalyser.smoothingTimeConstant = 0;
  src.connect(micAnalyser);
  dtmfFrameCount = 0;
  dtmfCooldown   = false;
  micListenLoop();
}

function stopMicListen() {
  if (micRAF) { cancelAnimationFrame(micRAF); micRAF = null; }
  if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  micAnalyser = null;
}

function micListenLoop() {
  micRAF = requestAnimationFrame(() => {
    if (!micAnalyser || !dtmfSendOn) return;

    const data = new Float32Array(micAnalyser.frequencyBinCount);
    micAnalyser.getFloatFrequencyData(data);

    const sorted = Float32Array.from(data).sort();
    const noiseFloor = sorted[Math.floor(sorted.length / 2)];

    const detected = !dtmfCooldown && DTMF_FREQS.every(freq => {
      const bin   = Math.round(freq * micAnalyser.fftSize / audioCtx.sampleRate);
      const level = Math.max(data[bin - 1], data[bin], data[bin + 1]);
      return level > DTMF_MIN_DB && level > noiseFloor + DTMF_SNR_DB;
    });

    if (detected) {
      if (++dtmfFrameCount >= DTMF_FRAMES_REQ) {
        dtmfFrameCount = 0;
        dtmfCooldown   = true;
        setTimeout(() => { dtmfCooldown = false; }, DTMF_COOLDOWN_MS);
        advanceChunk();
      }
    } else if (!dtmfCooldown) {
      dtmfFrameCount = 0;
    }

    micListenLoop();
  });
}

function enableDtmfSend() {
  dtmfSendOn = true;
  document.getElementById('dtmf-send-btn').classList.add('active');
  document.getElementById('speed-controls').classList.add('disabled');
  if (sendTimer) { cancelAnimationFrame(sendTimer); sendTimer = null; }
  startMicListen();
}

function disableDtmfSend() {
  dtmfSendOn = false;
  document.getElementById('dtmf-send-btn').classList.remove('active');
  document.getElementById('speed-controls').classList.remove('disabled');
  stopMicListen();
  if (chunks.length) restartTimer();
}

function toggleDtmfSend() {
  if (dtmfSendOn) disableDtmfSend(); else enableDtmfSend();
}

function toggleDtmfRecv() {
  dtmfRecvOn = !dtmfRecvOn;
  document.getElementById('dtmf-recv-btn').classList.toggle('active', dtmfRecvOn);
  if (dtmfRecvOn) getAudioCtx(); // warm up audio context on user gesture
}

// ── event listeners ────────────────────────────────────────────
document.getElementById('btn-send').addEventListener('click', () => setMode('send'));
document.getElementById('btn-recv').addEventListener('click', () => setMode('recv'));
document.getElementById('mode-fountain').addEventListener('click', () => setCodingMode('fountain'));
document.getElementById('mode-sequential').addEventListener('click', () => setCodingMode('sequential'));
document.getElementById('den-low').addEventListener('click',    () => setDensity('low'));
document.getElementById('den-medium').addEventListener('click', () => setDensity('medium'));
document.getElementById('den-high').addEventListener('click',   () => setDensity('high'));
document.getElementById('den-ultra').addEventListener('click',  () => setDensity('ultra'));
['L', 'M', 'Q', 'H'].forEach(level =>
  document.getElementById('ec-' + level).addEventListener('click', () => setErrorCorrection(level)));
[1, 2, 5, 10, 15, 20, 30].forEach(fps =>
  document.getElementById('fps-' + fps).addEventListener('click', () => setSendFps(fps)));
document.getElementById('reset-send-btn').addEventListener('click', resetSend);
document.getElementById('start-camera-btn').addEventListener('click', startCamera);
document.getElementById('reset-recv-btn').addEventListener('click', resetRecv);
document.getElementById('reset-recv-early-btn').addEventListener('click', resetRecv);
document.getElementById('dtmf-send-btn').addEventListener('click', toggleDtmfSend);
document.getElementById('dtmf-recv-btn').addEventListener('click', toggleDtmfRecv);
document.getElementById('src-file').addEventListener('click', () => setSourceMode('file'));
document.getElementById('src-text').addEventListener('click', () => setSourceMode('text'));
document.getElementById('send-text-btn').addEventListener('click', () => {
  const text = document.getElementById('text-input').value;
  if (!text) return;
  loadData('message.txt', new TextEncoder().encode(text));
});
