'use strict';

// 命令行参数、路径常量、页面注入表达式、配置加载。
// 所有路径以项目根 ROOT 为基准；core/ 在 app/ 下再下一层，所以 ROOT 要退两级。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  if (i < 0) return d;
  return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};

// 测试时可以用 --runtime runtime/test 指到别处，免得跟正在跑的实例抢同一份文件
const RUNTIME = path.join(ROOT, opt('runtime', 'runtime'));
const STATE_FILE = path.join(RUNTIME, 'state.json');
const FEED_FILE = path.join(RUNTIME, 'danmaku.jsonl');
const CFG_FILE = path.join(RUNTIME, 'overlay-config.json');
const FILTER_FILE = path.join(RUNTIME, 'keyword-filter.json');
const OVERLAY_STATS_FILE = path.join(RUNTIME, 'overlay-stats.json');

const PORT = Number(opt('port', 9222));
const PROFILE = path.join(ROOT, 'edge-profile-' + PORT);
const UI = flag('ui');
const UI_PORT = Number(opt('ui-port', 8787));
const KEEP_PAGE_DANMAKU = flag('keep-danmaku');
const UI_HTML = path.join(__dirname, '..', 'control.html');
const OVERLAY_SCRIPT = path.join(ROOT, 'app', 'danmaku-dib.ps1');

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const DEDUP_MS = 700;          // 同句话在多少毫秒内算重复（挡抖音重渲染）
const WS_IDLE_MS = 15000;      // 弹幕流多久没动静就退回读 DOM
const MAX_KEYWORDS = 50;

// 同屏条数上限。0 = 不设上限，能挂多少条由轨道让位自己决定
const MAX_ITEMS = { full: 0, half: 0, quarter: 0 };
const maxItemsFor = (region) => (region in MAX_ITEMS ? MAX_ITEMS[region] : 0);

// 弹幕条目：用语义类名直接选，别依赖容器嵌套层级
const SEL = '[class~="webcast-chatroom___item"]';
const HIDE_CSS = `[class*="webcast-chatroom"]{visibility:hidden !important}`;

// 读页面：房间信息 + 新弹幕，一次求值搞定，减少往返
const readExpr = (sel) => `(() => {
  const out = { url: location.href, title: document.title, vis: document.visibilityState, fresh: [], total: 0, meta: {} };

  // 抖音有两套地址：live.douyin.com/<房间号>，和 www.douyin.com/follow/live/<房间号>（关注页里嵌的播放器）
  // 后者 pathname 不是 /数字 开头，所以房间号改成从整条 path 里捞第一段 6 位以上数字
  const m = location.pathname.match(/(\\d{6,})/);
  out.room = m ? m[1] : '';
  const tm = document.title.match(/^(.*?)的抖音直播间/);
  out.anchor = tm ? tm[1] : '';

  const v = document.querySelector('video');
  if (v && v.videoWidth) { out.meta.w = v.videoWidth; out.meta.h = v.videoHeight; }

  const qBox = document.querySelector('div.douyin-player-controls-right');
  if (qBox) {
    const qt = qBox.textContent || '';
    const hit = qt.match(/原画|蓝光|超清|高清|标清/);
    if (hit) out.meta.quality = hit[0];
  }

  // 有弹幕容器就开始读，不要求一定解析出房间号（关注页那套地址的房间号可能取不到）
  out.hasChat = !!document.querySelector('div[class*="webcast-chatroom___list"]');
  const nodes = document.querySelectorAll(${JSON.stringify(sel)});
  if (!window.__dmSeen) window.__dmSeen = new WeakSet();
  out.total = nodes.length;
  for (const k of nodes) {
    if (window.__dmSeen.has(k)) continue;
    window.__dmSeen.add(k);
    const t = (k.textContent || '').trim().replace(/\\s+/g, ' ');
    if (t) out.fresh.push(t.slice(0, 160));
  }
  return out;
})()`;

const hideExpr = `(() => {
  if (${KEEP_PAGE_DANMAKU}) return false;
  if (document.getElementById('dyget-hide-danmaku')) return false;
  const s = document.createElement('style');
  s.id = 'dyget-hide-danmaku';
  s.textContent = ${JSON.stringify(HIDE_CSS)};
  document.head.appendChild(s);
  return true;
})()`;

// 弹幕窗显示参数：区域 + 字号。启动时从 runtime 读回来，改了要重启弹幕窗才生效
function loadOverlayCfg() {
  const cfg = { region: 'full', fontSize: 30 };
  try {
    const saved = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    if (['full', 'half', 'quarter'].includes(saved.region)) cfg.region = saved.region;
    if (Number.isFinite(saved.fontSize)) cfg.fontSize = saved.fontSize;
  } catch {}
  return cfg;
}

// 用户自己加的关键词。内置规则不进这张表，控制中心也只显示这张表
function loadKeywords() {
  let out = [];
  try {
    const saved = JSON.parse(fs.readFileSync(FILTER_FILE, 'utf8'));
    if (Array.isArray(saved)) {
      out = saved
        .map((x) => (typeof x === 'string' ? { k: x } : x))
        .filter((x) => x && typeof x.k === 'string' && x.k.trim())
        .slice(0, MAX_KEYWORDS)
        .map((x) => ({
          k: x.k.trim(),
          hits: Number.isFinite(x.hits) ? x.hits : 0,
          last: typeof x.last === 'string' ? x.last : '',
          lastAt: Number.isFinite(x.lastAt) ? x.lastAt : 0,
        }));
    }
  } catch {}
  return out;
}

module.exports = {
  ROOT, args, flag, opt,
  RUNTIME, STATE_FILE, FEED_FILE, CFG_FILE, FILTER_FILE, OVERLAY_STATS_FILE,
  PORT, PROFILE, UI, UI_PORT, KEEP_PAGE_DANMAKU, UI_HTML, OVERLAY_SCRIPT,
  BROWSERS, PS_EXE, SEL, readExpr, hideExpr,
  DEDUP_MS, WS_IDLE_MS, MAX_KEYWORDS, MAX_ITEMS, maxItemsFor,
  loadOverlayCfg, loadKeywords,
};
