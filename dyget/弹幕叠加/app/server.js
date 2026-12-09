#!/usr/bin/env node
'use strict';

/*
  server.js - 弹幕采集端 + 控制中心

  两个身份：

  1. 采集端：通过 Edge 调试通道读直播间弹幕，把结果落到 runtime/ 里。
     弹幕窗（danmaku.ps1）读这两个文件，两个进程之间不直接通信。

       runtime/state.json    整体状态，每秒覆盖写
       runtime/danmaku.jsonl 新弹幕，只追加

  2. 控制中心：在 127.0.0.1:8787 挂一个网页，按钮控制 开浏览器 / 开始抓 / 开弹幕窗。

  用法：
    node app/server.js               只跑采集端（老用法，启动即开始抓）
    node app/server.js --ui          连控制中心一起跑（双击 控制中心.bat 走这条）
    node app/server.js --port 9222   指定调试端口
    node app/server.js --ui-port 8787  指定控制台端口
    node app/server.js --keep-danmaku 不隐藏网页弹幕（默认会隐藏）
*/

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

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

const PORT = Number(opt('port', 9222));
const PROFILE = path.join(ROOT, 'edge-profile-' + PORT);
const UI = flag('ui');
const UI_PORT = Number(opt('ui-port', 8787));
const KEEP_PAGE_DANMAKU = flag('keep-danmaku');

// 控制台要显示日志，把输出的最后几百行留一份
const ring = [];
const rawLog = console.log.bind(console);
console.log = (...a) => {
  const s = a.join(' ');
  ring.push(s);
  if (ring.length > 300) ring.shift();
  rawLog(...a);
};

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

// 弹幕条目：用语义类名 webcast-chatroom___item 直接选，别依赖容器嵌套层级
// （实测同一个直播间，容器 ___list 下面有时只包一层 div，`> div > div` 会取空）
const SEL = '[class~="webcast-chatroom___item"]';

class Conn {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.alive = false;
    this.handlers = []; // CDP 事件的回调（Network.* 这类没有 id 的消息）
  }
  onEvent(fn) { this.handlers.push(fn); }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const t = setTimeout(() => reject(new Error('WS 连接超时')), 6000);
      ws.addEventListener('open', () => { clearTimeout(t); this.alive = true; resolve(); });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('WS 连接失败')); });
      ws.addEventListener('message', (ev) => this.handle(ev.data));
      ws.addEventListener('close', () => { this.alive = false; });
    });
  }
  handle(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.id && this.pending.has(m.id)) {
      const { res, rej } = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
      return;
    }
    if (m.method) for (const fn of this.handlers) { try { fn(m); } catch {} }
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      if (!this.alive) return rej(new Error('连接已断开'));
      this.pending.set(id, { res, rej });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { this.pending.delete(id); return rej(e); }
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(method + ' 超时')); }
      }, 8000);
    });
  }
  close() { try { this.ws.close(); } catch {} this.alive = false; }
}

async function api(p) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
  return r.json();
}

async function hasDebug() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 700);
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: ctl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}

function launchBrowser() {
  const exe = BROWSERS.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('没找到 Edge 或 Chrome');
  fs.mkdirSync(PROFILE, { recursive: true });
  const argv = [
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=msEdgeFirstRunFeature,msEdgeFirstRunExperience,msImplicitSignin',
    'https://live.douyin.com',
  ];
  spawn(exe, argv, { detached: true, stdio: 'ignore' }).unref();
}

async function waitDebug(ms) {
  const end = now() + ms;
  while (now() < end) {
    if (await hasDebug()) return true;
    await sleep(300);
  }
  return false;
}

async function ev(c, expr) {
  const r = await c.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false });
  if (r && r.exceptionDetails) {
    const txt = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text;
    throw new Error(String(txt).split('\n')[0]);
  }
  return r && r.result ? r.result.value : undefined;
}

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

const HIDE_CSS = `[class*="webcast-chatroom"]{visibility:hidden !important}`;

const hideExpr = `(() => {
  if (${KEEP_PAGE_DANMAKU}) return false;
  if (document.getElementById('dyget-hide-danmaku')) return false;
  const s = document.createElement('style');
  s.id = 'dyget-hide-danmaku';
  s.textContent = ${JSON.stringify(HIDE_CSS)};
  document.head.appendChild(s);
  return true;
})()`;

// ---------- 状态 ----------

const stats = { total: 0, seq: 0, rate: 0, blocked: 0, startedAt: now() };
let rateWindow = [];

const state = {
  ok: false,
  phase: 'starting',
  port: PORT,
  pageUrl: '',
  room: '',
  anchor: '',
  width: 0,
  height: 0,
  quality: '',
  visibility: '',
  danmakuTotal: 0,
  rate: 0,
  blocked: 0,
  funnel: { page: 0, dup: 0, rule: 0, kw: 0, kept: 0 },
  source: '', // 弹幕从哪来的：ws=弹幕流，dom=网页元素
  hidden: !KEEP_PAGE_DANMAKU,
  updated: 0,
  note: '',
};

// 控制中心：没点「获取弹幕」之前不读，只保持接入
let active = !UI;

// ---------- 弹幕窗的起停 ----------
// 由控制中心拉起，进程句柄留在这里，点「停止」时按 pid 整棵树杀掉
let overlay = null;

// 弹幕窗的显示参数：区域 + 字号 + 渲染方式。改了要重启弹幕窗才生效，存在 runtime 里下次接着用
const CFG_FILE = path.join(RUNTIME, 'overlay-config.json');
const overlayCfg = { region: 'full', fontSize: 30, renderer: 'wpf' };

// 同屏条数上限。0 = 不设上限，能挂多少条由轨道让位自己决定（半屏 10 条轨道，每轨
// 能同时容几条取决于弹幕长度和速度；实测自然上限见项目记录）
const MAX_ITEMS = { full: 0, half: 0, quarter: 0 };
const maxItemsFor = (region) => (region in MAX_ITEMS ? MAX_ITEMS[region] : 0);

try {
  const saved = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
  if (['full', 'half', 'quarter'].includes(saved.region)) overlayCfg.region = saved.region;
  if (Number.isFinite(saved.fontSize)) overlayCfg.fontSize = saved.fontSize;
  if (saved.renderer === 'dib' || saved.renderer === 'wpf') overlayCfg.renderer = saved.renderer;
} catch {}

function saveCfg() {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(CFG_FILE, JSON.stringify(overlayCfg, null, 2), 'utf8');
  } catch {}
}

// 用户自己加的关键词过滤。只存用户加的，程序内置的进场/点赞/送礼规则不进这张表，
// 控制中心也只显示这张表，免得看的人以为内置规则也能删。
const FILTER_FILE = path.join(RUNTIME, 'keyword-filter.json');
const MAX_KEYWORDS = 50;
let keywords = []; // [{ k: '关键词', hits: 0, last: '最近命中到的那句话', lastAt: 0 }]

try {
  const saved = JSON.parse(fs.readFileSync(FILTER_FILE, 'utf8'));
  if (Array.isArray(saved)) {
    keywords = saved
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

function saveFilter() {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(FILTER_FILE, JSON.stringify(keywords, null, 2), 'utf8');
  } catch {}
}

// 命中就记一次，同时留着最后一句话，方便用户确认关键词写对了没有
// 热门词一秒能命中好几次，落盘节流到 1 秒一次，别把磁盘写满
let lastFilterSave = 0;
function hitKeyword(kw, text) {
  kw.hits += 1;
  kw.last = text.slice(0, 60);
  kw.lastAt = now();
  if (kw.hits === 1) console.log(`关键词「${kw.k}」首次命中，已过滤：${kw.last}`);
  if (now() - lastFilterSave > 1000) {
    lastFilterSave = now();
    saveFilter();
  }
}

function matchKeyword(text) {
  if (!keywords.length || !text) return null;
  const low = text.toLowerCase();
  for (const kw of keywords) {
    if (low.includes(kw.k.toLowerCase())) return kw;
  }
  return null;
}

const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function startOverlay(extraArgs) {
  if (overlay) return { ok: true, note: '已经在跑了' };
  // 两套渲染并存：wpf 是原来那份，dib 是 32 位 DIB + UpdateLayeredWindow 那版。
  // 参数、数据源、统计文件都一致，只是画法不同，可以随时切回来
  const scriptName = overlayCfg.renderer === 'dib' ? 'danmaku-dib.ps1' : 'danmaku.ps1';
  const script = path.join(ROOT, 'app', scriptName);
  if (!fs.existsSync(script)) return { ok: false, note: `找不到 app\\${scriptName}` };
  const argv = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Region', overlayCfg.region,
    '-FontSize', String(overlayCfg.fontSize),
    '-MaxItems', String(maxItemsFor(overlayCfg.region)),
  ].concat(extraArgs || []);
  const p = spawn(PS_EXE, argv, { windowsHide: false });
  overlay = p;

  // 把弹幕窗的输出接进日志，它要是启动失败，这里能看到原因
  const tail = (buf) => {
    const s = String(buf).trim();
    if (s) s.split(/\r?\n/).forEach((l) => console.log('[弹幕窗] ' + l.slice(0, 200)));
  };
  if (p.stdout) p.stdout.on('data', tail);
  if (p.stderr) p.stderr.on('data', tail);

  p.on('exit', (code) => {
    if (overlay === p) overlay = null;
    // 我们自己杀的（点「关闭弹幕窗」）不算异常
    if (p.__stopping) return;
    if (code && code !== 0) {
      console.log(`弹幕窗异常退出（代码 ${code}）。排查：在命令行里跑 powershell -NoProfile -STA -File app\\${scriptName} -Demo，看它报什么`);
    } else {
      console.log('弹幕窗已关闭');
    }
  });
  p.on('error', (e) => {
    overlay = null;
    console.log(`弹幕窗起不来：${e.message}`);
  });
  console.log('弹幕窗已启动');
  return { ok: true, note: '已启动' };
}

function stopOverlay() {
  if (!overlay) return { ok: true, note: '本来就没在跑' };
  const pid = overlay.pid;
  overlay.__stopping = true;
  overlay = null;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
  console.log('弹幕窗已停止');
  return { ok: true, note: '已停止' };
}

function writeState() {
  state.updated = now();
  state.danmakuTotal = stats.total;
  state.rate = stats.rate;
  state.blocked = stats.blocked;
  state.funnel = funnel;
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch {}
}

function appendFeed(line) {
  try {
    fs.mkdirSync(RUNTIME, { recursive: true });
    fs.appendFileSync(FEED_FILE, JSON.stringify(line) + '\n', 'utf8');
  } catch {}
}

// ---------- 弹幕解析 ----------

const recent = new Map();

// 同一句话在多少毫秒内算重复。抖音会重渲染列表，同一条会以新节点再出现一次，
// 所以要挡；但窗口开太大，同一个人连发两遍就会被吃掉，700ms 够用
const DEDUP_MS = 700;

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

// 采集漏斗：页面上一共冒出多少条、其中多少被重复/规则/关键词吃掉、最后留下多少。
// 少弹幕的时候看这四个数就知道丢在哪一层了
const funnel = { page: 0, dup: 0, rule: 0, kw: 0, kept: 0 };

// 两条路径（DOM / WebSocket）最后都走这里：去重、关键词、写文件
function pushText(user, text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) { funnel.rule += 1; return; }
  const key = user + '\u0001' + t;
  const last = recent.get(key) || 0;
  if (now() - last < DEDUP_MS) { funnel.dup += 1; return; }
  recent.set(key, now());
  if (recent.size > 500) {
    const cutoff = now() - 60000;
    for (const [k, v] of recent) if (v < cutoff) recent.delete(k);
  }
  const kw = matchKeyword(t);
  if (kw) {
    funnel.kw += 1;
    stats.blocked += 1;
    hitKeyword(kw, t);
    return;
  }
  funnel.kept += 1;
  stats.seq += 1;
  stats.total += 1;
  rateWindow.push(now());
  appendFeed({ id: stats.seq, ts: now(), u: user, t, k: 'chat' });
}

// DOM 路径：拿到「用户名：内容」的原始串，剥前缀、丢系统提示，再进 pushText
function push(raw) {
  const p = clean(raw);
  if (!p) { funnel.rule += 1; return; }
  pushText(p.user, p.text);
}

// ---------- 弹幕流：直接旁听 WebSocket 推送 ----------
//
// 页面上的聊天面板是 DOM。把它收起来、折叠、或者按 F11 全屏，那些节点就没了，
// 读 DOM 的采集也就跟着空转。抖音的弹幕真正走的是页面里一条 WebSocket，
// 内容是 protobuf。这里用 CDP 的 Network 域旁听那条流，跟面板开没开、是不是全屏都无关。
//
// 顺带解决两件事：DOM 只保留最近几十条，刷得快就漏；这条流是逐条推的，一条不少。
// 而且每条消息带 method，「送礼 / 进场 / 点赞 / 粉丝团」各有各的 method，
// 只认 WebcastChatMessage 就行，不用再拿正则猜哪些是系统提示。

function pbVarint(buf, i) {
  let v = 0, s = 0, b;
  do { b = buf[i++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80);
  return [v, i];
}

// 极简 protobuf 遍历，返回 [[字段号, 类型, 值], ...]，类型 0=varint 2=长度 1=64位 5=32位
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

// 最近一次收到弹幕流的时间。15 秒没动静就认为这条流没在给数据（没进直播间、或页面换了），
// 退回读 DOM 的老办法
let lastWsTs = 0;
const WS_IDLE_MS = 15000;

function onWsChat(d) {
  if (!active) return; // 点了「停止抓弹幕」就只旁听不记录
  lastWsTs = now();
  funnel.page += 1;
  pushText(d.user, d.text); // 这里的消息本身就是聊天，不用再过 clean() 的规则
}

function attachWs(conn) {
  conn.onEvent((m) => {
    if (m.method !== 'Network.webSocketFrameReceived') return;
    const r = m.params && m.params.response;
    if (!r || r.opcode !== 2 || !r.payloadData) return;
    for (const d of decodeFrame(r.payloadData)) onWsChat(d);
  });
  conn.send('Network.enable', {}).catch(() => {});
}

// ---------- 主循环 ----------

let conn = null;
let connPage = '';
let lastUrl = '';

async function pickPage() {
  const list = await api('/json/list');
  if (!Array.isArray(list)) return null;
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const live = pages.find((t) => /live\.douyin\.com\/\d/.test(t.url));
  if (live) return live;
  const dy = pages.find((t) => /douyin\.com/.test(t.url));
  return dy || pages[0] || null;
}

async function attach() {
  const page = await pickPage();
  if (!page) return false;
  if (conn && conn.alive && connPage === page.id) return true;
  if (conn) conn.close();
  const c = new Conn(page.webSocketDebuggerUrl);
  await c.open();
  try { await c.send('Runtime.enable'); } catch {}
  attachWs(c);
  conn = c;
  connPage = page.id;
  return true;
}

async function loop() {
  let lastStateWrite = 0;
  let lastAttachTry = 0;
  let lastHide = 0;

  for (;;) {
    try {
      if (!conn || !conn.alive) {
        if (now() - lastAttachTry > 2000) {
          lastAttachTry = now();
          const ok = await attach();
          if (!ok) {
            state.phase = 'no-page';
            state.note = '没有可接入的页面';
          }
        }
      }

      if (conn && conn.alive && active) {
        const r = await ev(conn, readExpr(SEL));

        if (r) {
          if (r.url !== lastUrl) {
            lastUrl = r.url;
            state.pageUrl = r.url;
          }
          state.room = r.room || '';
          state.anchor = r.anchor || '';
          state.visibility = r.vis || '';
          state.width = (r.meta && r.meta.w) || 0;
          state.height = (r.meta && r.meta.h) || 0;
          state.quality = (r.meta && r.meta.quality) || '';

          // 有 WebSocket 弹幕在流，就以它为准：DOM 那套一律不读，
          // 免得同一句话从两条路各算一次。房间号/弹幕面板有没有都不影响
          const wsAlive = now() - lastWsTs < WS_IDLE_MS;
          state.source = wsAlive ? 'ws' : 'dom';
          if (wsAlive) {
            state.phase = 'reading';
            state.note = '';
            state.ok = true;
          } else if (!r.hasChat && !r.room) {
            state.phase = 'waiting-room';
            state.note = '还没进直播间，进去后自动开始';
          } else {
            state.phase = 'reading';
            state.note = '';
            state.ok = true;
            const fresh = r.fresh || [];
            funnel.page += fresh.length;
            for (const t of fresh) push(t);
          }

          // 隐藏网页弹幕：页面导航后会被重置。检查是幂等的，2 秒看一眼就够，
          // 没必要每轮都多跑一次求值（那点时间用来多读一次弹幕更值）
          if (!KEEP_PAGE_DANMAKU && now() - lastHide > 2000) {
            lastHide = now();
            try { await ev(conn, hideExpr); } catch {}
          }
        }
      }
    } catch (e) {
      state.note = String(e.message || e).slice(0, 80);
      if (conn) conn.close();
    }

    if (!active) {
      state.phase = 'idle';
      state.note = '等你在控制中心点「开始抓弹幕」';
    }

    rateWindow = rateWindow.filter((t) => now() - t < 10000);
    stats.rate = rateWindow.length;

    if (now() - lastStateWrite > 800) {
      lastStateWrite = now();
      writeState();
    }

    // 采样间隔：每轮就是一次 CDP 求值，450ms 在刷屏时容易漏（一条弹幕在页面上活的
    // 时间比这短就永远看不到）。压到 200ms，CPU 代价很小
    await sleep(200);
  }
}

// ---------- 控制中心：本地网页 ----------

const UI_HTML = path.join(__dirname, 'control.html');

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 4096) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); }
    });
  });
}

const OVERLAY_STATS_FILE = path.join(RUNTIME, 'overlay-stats.json');

// 弹幕窗每 3 秒自己报一次屏上条数/队列/丢弃数。超过 15 秒没更新就当它没在跑
function readOverlayStats() {
  try {
    const o = JSON.parse(fs.readFileSync(OVERLAY_STATS_FILE, 'utf8'));
    if (!o || typeof o.at !== 'number') return null;
    if (now() / 1000 - o.at > 15) return null;
    return o;
  } catch {
    return null;
  }
}

async function snapshot() {
  return {
    state,
    active,
    overlay: !!overlay,
    overlayPid: overlay ? overlay.pid : 0,
    overlayStats: readOverlayStats(),
    browser: await hasDebug(),
    overlayCfg: Object.assign({}, overlayCfg, { maxItems: maxItemsFor(overlayCfg.region) }),
    filter: { keywords, blocked: stats.blocked },
    log: ring.slice(-120),
    uptime: Math.round((now() - stats.startedAt) / 1000),
  };
}

function startUi() {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = fs.readFileSync(UI_HTML, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }

      if (req.method === 'GET' && p === '/api/state') return json(res, 200, await snapshot());

      if (req.method === 'POST') {
        if (p === '/api/open-browser') {
          if (await hasDebug()) return json(res, 200, { ok: true, note: '浏览器已经开着，直接在那边挑直播间' });
          launchBrowser();
          const up = await waitDebug(20000);
          return json(res, 200, { ok: up, note: up ? '浏览器已打开' : '浏览器调试端口没起来，看日志' });
        }
        if (p === '/api/start') {
          active = true;
          console.log('开始抓弹幕');
          return json(res, 200, { ok: true, note: '开始抓取' });
        }
        if (p === '/api/stop') {
          active = false;
          console.log('停止抓弹幕');
          return json(res, 200, { ok: true, note: '已停止抓取' });
        }
        if (p === '/api/overlay/config') {
          const body = await readBody(req);
          const region = ['full', 'half', 'quarter'].includes(body.region) ? body.region : overlayCfg.region;
          let fontSize = Number(body.fontSize);
          fontSize = Number.isFinite(fontSize) ? Math.min(60, Math.max(18, Math.round(fontSize))) : overlayCfg.fontSize;
          const renderer = body.renderer === 'dib' || body.renderer === 'wpf' ? body.renderer : overlayCfg.renderer;

          const changed = region !== overlayCfg.region || fontSize !== overlayCfg.fontSize || renderer !== overlayCfg.renderer;
          overlayCfg.region = region;
          overlayCfg.fontSize = fontSize;
          overlayCfg.renderer = renderer;
          saveCfg();

          // 弹幕窗是启动时读参数的，正在跑就重启一次让它生效
          if (changed && overlay) {
            stopOverlay();
            startOverlay();
            const label = renderer === 'dib' ? 'DIB' : 'WPF';
            console.log(`显示的设置改了：区域 ${region}，字号 ${fontSize}，渲染 ${label}，弹幕窗已重启`);
            return json(res, 200, { ok: true, note: `已应用，弹幕窗重启了（${label} 渲染）`, cfg: overlayCfg });
          }
          return json(res, 200, { ok: true, note: changed ? '已保存，开弹幕窗时生效' : '没有变化', cfg: overlayCfg });
        }
        if (p === '/api/filter/add') {
          const body = await readBody(req);
          const k = String(body.keyword || '').replace(/\s+/g, ' ').trim();
          if (!k) return json(res, 200, { ok: false, note: '关键词是空的' });
          if (k.length > 30) return json(res, 200, { ok: false, note: '关键词最多 30 个字' });
          if (keywords.some((x) => x.k.toLowerCase() === k.toLowerCase())) {
            return json(res, 200, { ok: false, note: `「${k}」已经在里面了` });
          }
          if (keywords.length >= MAX_KEYWORDS) {
            return json(res, 200, { ok: false, note: `最多 ${MAX_KEYWORDS} 个关键词` });
          }
          keywords.push({ k, hits: 0, last: '', lastAt: 0 });
          saveFilter();
          console.log(`加了过滤关键词：${k}`);
          return json(res, 200, { ok: true, note: `已加「${k}」`, keywords });
        }
        if (p === '/api/filter/remove') {
          const body = await readBody(req);
          const k = String(body.keyword || '').trim();
          const before = keywords.length;
          keywords = keywords.filter((x) => x.k !== k);
          saveFilter();
          const gone = before !== keywords.length;
          if (gone) console.log(`删了过滤关键词：${k}`);
          return json(res, 200, { ok: gone, note: gone ? `已删「${k}」` : '没这个关键词', keywords });
        }
        if (p === '/api/filter/clear') {
          keywords = [];
          saveFilter();
          console.log('清空了过滤关键词');
          return json(res, 200, { ok: true, note: '已清空', keywords });
        }
        if (p === '/api/overlay/start') return json(res, 200, startOverlay());
        if (p === '/api/overlay/stop') return json(res, 200, stopOverlay());
        if (p === '/api/quit') {
          stopOverlay();
          json(res, 200, { ok: true, note: '已退出' });
          setTimeout(() => process.exit(0), 300);
          return;
        }
      }

      json(res, 404, { ok: false, note: '没有这个接口' });
    } catch (e) {
      json(res, 500, { ok: false, note: String(e.message || e) });
    }
  });

  server.on('error', (e) => {
    console.log(`控制台端口 ${UI_PORT} 起不来：${e.message}`);
  });

  server.listen(UI_PORT, '127.0.0.1', () => {
    console.log(`控制中心：http://127.0.0.1:${UI_PORT}`);
  });
}

async function main() {
  fs.mkdirSync(RUNTIME, { recursive: true });
  try { fs.writeFileSync(FEED_FILE, '', 'utf8'); } catch {}

  console.log(`弹幕采集端启动  端口 ${PORT}  隐藏网页弹幕=${!KEEP_PAGE_DANMAKU}`);
  console.log(`输出：${STATE_FILE}`);
  console.log(`      ${FEED_FILE}`);
  console.log('');

  if (UI) {
    startUi();
    state.phase = 'idle';
    state.note = '等你在控制中心点「打开抖音」';
    writeState();
    console.log('控制中心模式：先在网页里点按钮');
    console.log('');
    await loop();
    return;
  }

  if (!(await hasDebug())) {
    console.log('调试端口没开，启动浏览器（复用 dyget 的配置目录，登录态还在）');
    launchBrowser();
    if (!(await waitDebug(20000))) {
      state.phase = 'error';
      state.note = '浏览器调试端口没起来';
      writeState();
      throw new Error('浏览器调试端口没起来');
    }
  } else {
    console.log('调试端口已在线，直接接入');
  }

  state.phase = 'attached';
  writeState();
  console.log('接入成功，监听中……（在浏览器里进直播间即可）');
  console.log('');

  let lastLog = 0;
  setInterval(() => {
    if (now() - lastLog < 5000) return;
    lastLog = now();
    if (state.phase === 'reading') {
      console.log(`[${new Date().toTimeString().slice(0, 8)}] ${state.anchor || '?'}  房间 ${state.room}  ${state.width}x${state.height}  累计 ${stats.total} 条  当前 ${stats.rate}/10秒`);
    } else if (state.phase === 'waiting-room') {
      console.log(`[${new Date().toTimeString().slice(0, 8)}] 等待进入直播间……`);
    }
  }, 1000);

  await loop();
}

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

// 过滤规则自检：node app/server.js --selftest
if (flag('selftest')) {
  const samples = [
    '小林：这波操作可以',
    '阿杰：666',
    '橙子：好',
    '橙子等5人来了',
    '夜行 来了',
    '啊这来了',
    '小明：为主播点赞了',
    '老王：送出了小心心',
    '糖糖：赠送了玫瑰',
    'K：关注了主播',
    '一一：加入了粉丝团',
    '二二：升级为 10 级粉丝',
    '欢迎来到直播间，抖音严禁未成年人直播',
    '小林：我来了',
    '小林：3：2 赢了',
    '泽小屿等57人在说 点关注+新赛季刀皮十连发5',
    '泽小屿等57人在说  666',
    '用户8181099467782 为主播加了 10分',
    '用户8181099467782 为主播送了 5个棒棒糖',
    '小林：这把加了10分',
    '小林：我为主播加了10分',
    '小明等5人在说 我这把加了10分',
  ];
  let kept = 0;
  let kwHit = 0;
  for (const s of samples) {
    const p = clean(s);
    if (p) kept += 1;
    const kw = p ? matchKeyword(p.text) : null;
    if (kw) kwHit += 1;
    console.log((p ? '保留  ' : '丢弃  ') + s + (p ? '   →   ' + p.text : '') + (kw ? `   [关键词「${kw.k}」会拦掉]` : ''));
  }
  console.log(`\n共 ${samples.length} 条，保留 ${kept} 条，丢弃 ${samples.length - kept} 条`);
  console.log(`自定义关键词 ${keywords.length} 个${keywords.length ? '：' + keywords.map((x) => x.k).join('、') : ''}`);
  if (keywords.length) console.log(`上面样例里会被关键词再拦掉 ${kwHit} 条`);
  process.exit(0);
}

// 旁听自检：node app/server.js --wstest 8
// 不启动采集、不写文件，只是接上当前页面，把解码出来的弹幕打出来，用来验证这条流还能不能读
if (flag('wstest')) {
  const secs = Number(opt('wstest', 8)) || 8;
  (async () => {
    if (!(await hasDebug())) {
      console.log(`调试端口 ${PORT} 没开，先开浏览器`);
      process.exit(1);
    }
    const page = await pickPage();
    if (!page) {
      console.log('没有可接入的页面');
      process.exit(1);
    }
    const c = new Conn(page.webSocketDebuggerUrl);
    await c.open();
    let n = 0;
    c.onEvent((m) => {
      if (m.method !== 'Network.webSocketFrameReceived') return;
      const r = m.params && m.params.response;
      if (!r || r.opcode !== 2 || !r.payloadData) return;
      for (const d of decodeFrame(r.payloadData)) {
        n += 1;
        if (n <= 10) console.log(`  ${d.user}：${d.text}`);
      }
    });
    await c.send('Network.enable', {});
    console.log(`${String(page.url).slice(0, 70)}  旁听 ${secs} 秒……`);
    await sleep(secs * 1000);
    console.log(`\n解出 ${n} 条聊天`);
    process.exit(0);
  })();
}

if (flag('wstest')) {
  // 这里只是旁听，别顺手把 main() 也跑起来，否则会写 state/danmaku 文件
} else {
  main().catch((e) => {
    console.error('出错了：' + e.message);
    process.exit(1);
  });
}