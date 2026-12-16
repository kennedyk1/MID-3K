// Decode scalar PNGs before display so uint16 sensor values retain their precision.
// PNG filtering: https://www.w3.org/TR/png-3/#9Filters
import { VIRIDIS } from "./viridis.js";
const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function paeth(left, above, upperLeft) {
  const prediction = left + above - upperLeft;
  const a = Math.abs(prediction - left);
  const b = Math.abs(prediction - above);
  const c = Math.abs(prediction - upperLeft);
  return a <= b && a <= c ? left : b <= c ? above : upperLeft;
}

export async function decodeGrayPng(buffer) {
  const bytes = new Uint8Array(buffer);
  const data = new DataView(buffer);
  if (bytes.length < 33 || signature.some((value, i) => bytes[i] !== value)) {
    throw new Error("Invalid PNG signature.");
  }
  let width, height, bitDepth, ended = false;
  const parts = [];
  for (let offset = 8; offset < bytes.length;) {
    if (offset + 12 > bytes.length) throw new Error("Truncated PNG chunk.");
    const length = data.getUint32(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error("Truncated PNG data.");
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = offset + 8;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== data.getUint32(end - 4)) {
      throw new Error("PNG checksum mismatch.");
    }
    if (type === "IHDR") {
      if (width !== undefined || offset !== 8 || length !== 13) throw new Error("Invalid PNG header.");
      width = data.getUint32(body);
      height = data.getUint32(body + 4);
      bitDepth = bytes[body + 8];
      if (!width || !height || width * height > 4096 * 4096 ||
          ![8, 16].includes(bitDepth) || bytes[body + 9] !== 0 ||
          bytes[body + 10] !== 0 || bytes[body + 11] !== 0 || bytes[body + 12] !== 0) {
        throw new Error("Expected a non-interlaced grayscale PNG with 8 or 16 bits.");
      }
    } else if (type === "IDAT") {
      if (width === undefined) throw new Error("PNG image data precedes its header.");
      parts.push(bytes.subarray(body, body + length));
    } else if (type === "IEND") {
      if (length || !parts.length || end !== bytes.length) throw new Error("Invalid PNG ending.");
      ended = true;
      break;
    } else if (type[0] === type[0].toUpperCase()) {
      throw new Error(`Unsupported critical PNG chunk: ${type}.`);
    }
    offset = end;
  }
  if (!ended) throw new Error("Incomplete PNG image.");
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot display 16-bit maps. Open the original PNG or use a current browser.");
  }
  const stream = new Blob(parts).stream().pipeThrough(new DecompressionStream("deflate"));
  const filtered = new Uint8Array(await new Response(stream).arrayBuffer());
  const pixelBytes = bitDepth / 8;
  const stride = width * pixelBytes;
  if (filtered.length !== (stride + 1) * height) throw new Error("Invalid PNG scanline length.");
  const unfiltered = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = filtered[y * (stride + 1)];
    if (filter > 4) throw new Error("Unsupported PNG row filter.");
    for (let x = 0; x < stride; x++) {
      const position = y * stride + x;
      const left = x >= pixelBytes ? unfiltered[position - pixelBytes] : 0;
      const above = y ? unfiltered[position - stride] : 0;
      const upperLeft = y && x >= pixelBytes ? unfiltered[position - stride - pixelBytes] : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above
        : filter === 3 ? Math.floor((left + above) / 2) : paeth(left, above, upperLeft);
      unfiltered[position] = filtered[y * (stride + 1) + x + 1] + predictor;
    }
  }
  const samples = new Uint16Array(width * height);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = bitDepth === 16 ? unfiltered[i * 2] * 256 + unfiltered[i * 2 + 1] : unfiltered[i];
  }
  return { width, height, samples, bitDepth };
}

export function grayscale(samples, validRange) {
  const values = [];
  for (let i = 0; i < samples.length; i++) if (validRange[i]) values.push(samples[i]);
  values.sort((a, b) => a - b);
  const low = values.length ? values[Math.floor((values.length - 1) * 0.02)] : 0;
  const maximum = values.length ? values[Math.ceil((values.length - 1) * 0.98)] : 1;
  const high = maximum > low ? maximum : low + 1;
  const rgba = new Uint8ClampedArray(samples.length * 4);
  const viridis = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < samples.length; i++) {
    const normalized = Math.max(0, Math.min(1, (samples[i] - low) / (high - low)));
    const shade = validRange[i] ? 40 + Math.round(215 * normalized) : 0;
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = shade;
    rgba[i * 4 + 3] = 255;
    if (validRange[i]) {
      const color = Math.round(normalized * 255) * 3;
      viridis[i * 4] = VIRIDIS[color];
      viridis[i * 4 + 1] = VIRIDIS[color + 1];
      viridis[i * 4 + 2] = VIRIDIS[color + 2];
    }
    viridis[i * 4 + 3] = 255;
  }
  return { rgba, viridis, limits: [low, high] };
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  let active;
  self.onmessage = async ({ data: { revision, urls } }) => {
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const decoded = await Promise.all(["depth", "intensity"].map(async key => {
        const response = await fetch(urls[key], { signal: controller.signal });
        if (!response.ok) throw new Error(`Could not load ${key}.`);
        return decodeGrayPng(await response.arrayBuffer());
      }));
      if (active !== controller) return;
      const [depth, intensity] = decoded;
      if (![depth, intensity].every(image => image.width === 640 && image.height === 512)) {
        throw new Error("Image dimensions do not match MID-3K.");
      }
      const depthMap = grayscale(depth.samples, depth.samples);
      const intensityMap = grayscale(intensity.samples, depth.samples);
      self.postMessage({ type: "maps", revision, width: 640, height: 512,
        depth: depthMap, intensity: intensityMap }, [depthMap.rgba.buffer, depthMap.viridis.buffer,
          intensityMap.rgba.buffer, intensityMap.viridis.buffer]);
    } catch (error) {
      if (active === controller) self.postMessage({ type: "error", revision,
        message: controller.signal.aborted ? "Image loading timed out. Please retry." : error.message });
    } finally {
      clearTimeout(timeout);
    }
  };
}
