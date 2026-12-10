'use strict';

// 弹幕文本过滤：只剩用户自己加的关键词。
// 弹幕只从 WebSocket 流来，送礼/进场/点赞/粉丝团那些提示是别的 method，
// 在 protobuf 那一层就丢了，不再需要按正则猜「这句是系统提示还是人话」。

const { now, runtime, saveFilter } = require('./state');

// 命中就记一次，同时留着最后一句话，方便用户确认关键词写对了没有
// 热门词一秒能命中好几次，落盘节流到 1 秒一次，别把磁盘写满
function hitKeyword(kw, text) {
  kw.hits += 1;
  kw.last = text.slice(0, 60);
  kw.lastAt = now();
  if (kw.hits === 1) console.log(`关键词「${kw.k}」首次命中，已过滤：${kw.last}`);
  if (now() - runtime.lastFilterSave > 1000) {
    runtime.lastFilterSave = now();
    saveFilter();
  }
}

function matchKeyword(text) {
  const keywords = runtime.keywords;
  if (!keywords.length || !text) return null;
  const low = text.toLowerCase();
  for (const kw of keywords) {
    if (low.includes(kw.k.toLowerCase())) return kw;
  }
  return null;
}

module.exports = { matchKeyword, hitKeyword };
