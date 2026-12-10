'use strict';

// 极简 protobuf 遍历 + 抖音弹幕帧解码。纯函数，不依赖任何模块。

const zlib = require('zlib');

function pbVarint(buf, i) {
  let v = 0, s = 0, b;
  do { b = buf[i++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80);
  return [v, i];
}

// 返回 [[字段号, 类型, 值], ...]，类型 0=varint 2=长度 1=64位 5=32位
function pbFields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    let key;
    [key, i] = pbVarint(buf, i);
    const f = key >> 3, t = key & 7;
    if (t === 0) { let v; [v, i] = pbVarint(buf, i); out.push([f, 0, v]); }
    else if (t === 2) { let n; [n, i] = pbVarint(buf, i); out.push([f, 2, buf.subarray(i, i + n)]); i += n; }
    else if (t === 5) { out.push([f, 5, buf.subarray(i, i + 4)]); i += 4; }
    else if (t === 1) { out.push([f, 1, buf.subarray(i, i + 8)]); i += 8; }
    else break;
  }
  return out;
}

const pbOne = (list, f) => { const a = list.filter((x) => x[0] === f); return a.length ? a[0][2] : undefined; };
const pbStr = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : '');

// PushFrame → Response → Message{method, payload}；只留聊天
// 字段号：PushFrame.payload=8，Response.messages=1，Message.method=1/payload=2，
// ChatMessage.common=1/user=2/content=3，User.nickname=3
function decodeFrame(b64) {
  const out = [];
  let frame;
  try { frame = pbFields(Buffer.from(b64, 'base64')); } catch { return out; }
  const payload = pbOne(frame, 8);
  if (!Buffer.isBuffer(payload)) return out;

  let resp = [];
  try { resp = pbFields(payload); } catch {}
  if (!pbOne(resp, 1)) {
    // 偶尔整段还压了一层 gzip
    try { resp = pbFields(zlib.gunzipSync(payload)); } catch { return out; }
  }

  for (const [f, t, mb] of resp) {
    if (f !== 1 || t !== 2) continue;
    let m;
    try { m = pbFields(mb); } catch { continue; }
    if (pbStr(pbOne(m, 1)) !== 'WebcastChatMessage') continue;

    const body = pbOne(m, 2);
    if (!Buffer.isBuffer(body)) continue;
    let cm;
    try { cm = pbFields(body); } catch { continue; }

    const text = pbStr(pbOne(cm, 3)).replace(/\s+/g, ' ').trim();
    if (!text) continue;

    let user = '';
    const ub = pbOne(cm, 2);
    if (Buffer.isBuffer(ub)) { try { user = pbStr(pbOne(pbFields(ub), 3)); } catch {} }
    out.push({ user, text });
  }
  return out;
}

module.exports = { pbVarint, pbFields, pbOne, pbStr, decodeFrame };
