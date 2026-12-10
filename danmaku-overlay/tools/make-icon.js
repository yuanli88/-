#!/usr/bin/env node
'use strict';

/*
  make-icon.js - 从 _big.png（1024 母版）生成控制中心的全套图标。

  为什么要自己解 PNG：这台机器上没有 PIL / ImageMagick / sharp，只能靠 Node 自带
  的 zlib 硬解 PNG，做 premultiplied 面积平均降采样，再自己拼 ICO。
  好处是结果是可复现的 —— 改 icon.svg -> 重渲染母版 -> 跑一遍本脚本，图标全套更新。

  用法：
    node tools/make-icon.js <母版png> <输出目录>

  产物：
    icon-512.png  icon-192.png  icon-64.png  icon-32.png  icon-16.png
    icon.ico      多尺寸（16/32/48 用 BMP 条目，64/128/256 用 PNG 条目）
*/

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ---------- PNG 解码（只支持 8bit RGBA/灰度，够用） ----------
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  let plte = null, trns = null;

  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('不支持隔行扫描的 PNG');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('只支持 8bit，实际 ' + bitDepth);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('不支持的颜色类型 ' + colorType);

  const bpp = channels;
  const stride = w * bpp;
  const cur = Buffer.alloc(stride);
  const prev = Buffer.alloc(stride);
  const out = Buffer.alloc(w * h * 4);
  let p = 0;

  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    raw.copy(cur, 0, p, p + stride);
    p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = cur[i];
      switch (filter) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
          break;
        }
        default: throw new Error('未知的行滤波 ' + filter);
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const s = x * bpp;
      if (colorType === 6) {
        out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3];
      } else if (colorType === 2) {
        out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255;
      } else if (colorType === 0) {
        out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = 255;
      } else if (colorType === 4) {
        out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1];
      } else if (colorType === 3) {
        const idx = cur[s];
        out[o] = plte[idx * 3]; out[o + 1] = plte[idx * 3 + 1]; out[o + 2] = plte[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    cur.copy(prev);
  }
  return { w, h, data: out };
}

// ---------- PNG 编码 ----------
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 降采样：预乘 alpha 的盒式平均，边缘不会发黑 ----------
function resize(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4);
  const sx = sw / dw, sy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.min(sh, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.min(sw, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * sw + xx) * 4;
          const al = src[o + 3] / 255;
          r += src[o] * al; g += src[o + 1] * al; b += src[o + 2] * al;
          a += src[o + 3];
          n++;
        }
      }
      const o = (y * dw + x) * 4;
      const avgA = a / n;
      const oa = avgA / 255;
      out[o] = oa > 0 ? Math.round(r / n / oa) : 0;
      out[o + 1] = oa > 0 ? Math.round(g / n / oa) : 0;
      out[o + 2] = oa > 0 ? Math.round(b / n / oa) : 0;
      out[o + 3] = Math.round(avgA);
    }
  }
  return out;
}

// ---------- ICO：小尺寸用 BMP 条目，大尺寸用 PNG 条目 ----------
function bmpEntry(w, h, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(w, 4);
  header.writeInt32LE(h * 2, 8);   // ICO 里高度要写两倍（图 + 掩码）
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(w * h * 4, 20);

  const pixels = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcY = h - 1 - y;              // BMP 是自下而上
    for (let x = 0; x < w; x++) {
      const s = (srcY * w + x) * 4;
      const d = (y * w + x) * 4;
      pixels[d] = rgba[s + 2];           // B
      pixels[d + 1] = rgba[s + 1];       // G
      pixels[d + 2] = rgba[s];           // R
      pixels[d + 3] = rgba[s + 3];       // A
    }
  }
  const maskRow = Math.ceil(w / 32) * 4; // 1bpp，按 4 字节对齐；全 0 = 不挖空，交给 alpha
  const mask = Buffer.alloc(maskRow * h);
  return Buffer.concat([header, pixels, mask]);
}

function buildIco(entries) {
  const count = entries.length;
  const dir = Buffer.alloc(6 + count * 16);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(count, 4);
  let offset = dir.length;
  const blobs = [];
  entries.forEach((e, i) => {
    const p = 6 + i * 16;
    dir[p] = e.size >= 256 ? 0 : e.size;
    dir[p + 1] = e.size >= 256 ? 0 : e.size;
    dir[p + 2] = 0; dir[p + 3] = 0;
    dir.writeUInt16LE(1, p + 4);
    dir.writeUInt16LE(32, p + 6);
    dir.writeUInt32LE(e.data.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += e.data.length;
    blobs.push(e.data);
  });
  return Buffer.concat([dir, ...blobs]);
}

// ---------- 主流程 ----------
// 两套母版：细节版（>=48px）和小尺寸简化版（16/24/32px）。
// 16px 下细节版的三条弹幕只剩不到 1px 的缝隙，会糊成一团，所以小尺寸单独出图。
const [srcBig, outDir, srcSmall] = process.argv.slice(2);
if (!srcBig || !outDir) {
  console.error('用法：node tools/make-icon.js <细节版母版png> <输出目录> [小尺寸母版png]');
  process.exit(2);
}

function loadMaster(file, label) {
  const m = decodePng(fs.readFileSync(file));
  if (m.w !== m.h) throw new Error(`${label} 母版必须是正方形，实际 ${m.w}x${m.h}`);
  return m;
}

const big = loadMaster(srcBig, '细节版');
const small = srcSmall ? loadMaster(srcSmall, '小尺寸版') : big;
fs.mkdirSync(outDir, { recursive: true });

const made = new Map();
function render(master, size) {
  const px = resize(master.data, master.w, master.w, size, size);
  made.set(size, px);
  return px;
}

for (const s of [512, 256, 192, 128, 64, 48]) render(big, s);
for (const s of [32, 24, 16]) render(small, s);

// 对外暴露的 PNG（manifest / favicon / 文档配图都用得上）
for (const s of [512, 256, 192, 64, 48, 32, 24, 16]) {
  fs.writeFileSync(path.join(outDir, `icon-${s}.png`), encodePng(s, s, made.get(s)));
}

// ICO：<=48 用 BMP 条目（老工具兼容），>=64 用 PNG 条目
const icoEntries = [];
for (const s of [16, 24, 32, 48]) {
  icoEntries.push({ size: s, data: bmpEntry(s, s, made.get(s)) });
}
for (const s of [64, 128, 256]) {
  icoEntries.push({ size: s, data: encodePng(s, s, made.get(s)) });
}
fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIco(icoEntries));

console.log('图标已生成 -> ' + outDir);
console.log('  icon.ico          16/24/32/48 BMP + 64/128/256 PNG');
console.log('  icon-512/256/192/64/48/32/16.png');
