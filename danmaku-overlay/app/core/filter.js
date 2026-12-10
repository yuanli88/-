'use strict';

// 弹幕文本清洗：系统提示规则 + 用户自定义关键词。
// DOM 路径会先过 clean()；WebSocket 路径拿到的本身就是聊天，只过关键词。

const cfg = require('./config');
const { now, runtime, saveFilter } = require('./state');

// 系统消息和互动提示一律丢掉：进场、点赞、送礼、关注、加粉丝团。
// 这些刷得比人说话还快（一场直播里进场能占一多半），留在画面上只会盖住真内容。
const SYS_PATTERNS = [
  /等\s*\d+\s*人?\s*来了/,                    // 小明等 5 人来了
  /(为主播)?点赞了|点赞了主播|点了赞/,           // 为主播点赞了
  /送出了|赠送了|送出|打赏/,                   // 送出了小心心
  /关注了主播|关注了你|加入了粉丝团/,             // 关注了主播
  /升级为|粉丝团灯牌|来到直播间|点亮了?灯牌/,     // 升级为 X 级粉丝
];

// 粉丝团亲密度、打 call 这类提示，字面上和聊天撞得厉害（「这把加了 10 分」就是句人话），
// 只在这些提示身上成立的特征是**没有冒号**：抖音把它当系统提示渲染，不带「用户名：」。
// 真人打字一定带冒号，所以这组规则只在没有冒号时才用
const SYS_NO_COLON = [
  /为主播加了/,                          // 用户818… 为主播加了 10 分
  /为主播送了|为主播点了/,                 // 为主播送了 5 个棒棒糖
  /加了\s*\d+\s*分/,                     // 单独一句「加了 10 分」
];

// 用户名单独存着（画面上不显示），文字剥掉前缀后返回；返回 null 表示这条不要
function clean(raw) {
  let user = '';
  let text = raw;
  const i = raw.search(/[：:]/);
  if (i > 0) {
    user = raw.slice(0, i).trim();
    text = raw.slice(i + 1).trim();
  }
  // 用户名后面有时还挂着一层（表情名、等级标签），再剥一次
  text = text.replace(/^[：:\s]+/, '');

  // 同一句话被一群人刷时，抖音会合并成「小明等 57 人在说 内容」，只留内容
  text = text.replace(/^.{1,24}?等\s*\d+\s*人?\s*在[说看]\s*/, '');

  if (!text) return null;

  // 进场提示没有冒号，形如「小明来了」「小明 来了」。带冒号的「XX：我来了」是真说话，别误杀
  if (i <= 0 && /来了\s*$/.test(raw)) return null;
  // 「小明等 57 人在说 这把加了10分」也没有冒号，但它是真聊天被合并的写法，不能按系统提示杀
  const merged = /等\s*\d+\s*人?\s*在[说看]/.test(raw);
  if (i <= 0 && !merged && SYS_NO_COLON.some((re) => re.test(raw))) return null;
  if (SYS_PATTERNS.some((re) => re.test(raw))) return null;
  if (/^欢迎来到直播间|抖音严禁未成年人/.test(text)) return null; // 系统公告，又长又重复
  return { user, text };
}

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

module.exports = { clean, matchKeyword, hitKeyword, SYS_PATTERNS, SYS_NO_COLON };
