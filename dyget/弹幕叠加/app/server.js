#!/usr/bin/env node
'use strict';

/*
  server.js - 弹幕采集端

  职责只有一件：通过 Edge 调试通道读直播间弹幕，把结果落到 runtime/ 里。
  弹幕窗（danmaku.ps1）读这两个文件，两个进程之间不直接通信。

    runtime/state.json    整体状态，每秒覆盖写
    runtime/danmaku.jsonl 新弹幕，只追加

  用法：
    node app/server.js                自动接管/启动浏览器，抓当前直播间
    node app/server.js --port 9222    指定调试端口
    node app/server.js --keep-danmaku 不隐藏网页弹幕（默认会隐藏）
*/

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RUNTIME = path.join(ROOT, 'runtime');
const STATE_FILE = path.join(RUNTIME, 'state.json');
const FEED_FILE = path.join(RUNTIME, 'danmaku.jsonl');

const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  if (i < 0) return d;
  return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};

const PORT = Number(opt('port', 9222));
const PROFILE = path.join(ROOT, 'edge-profile-' + PORT);
const KEEP_PAGE_DANMAKU = flag('keep-danmaku');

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
  }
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
    }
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

const stats = { total: 0, seq: 0, rate: 0, startedAt: now() };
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
  hidden: !KEEP_PAGE_DANMAKU,
  updated: 0,
  note: '',
};

function writeState() {
  state.updated = now();
  state.danmakuTotal = stats.total;
  state.rate = stats.rate;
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

function parse(raw) {
  let user = '';
  let text = raw;
  const i = raw.search(/[：:]/);
  if (i > 0) {
    user = raw.slice(0, i).trim();
    text = raw.slice(i + 1).trim();
  }
  let kind = 'chat';
  if (/送出了|赠送了|送出|打赏/.test(text)) kind = 'gift';
  else if (/为主播点赞了/.test(text)) kind = 'like';
  else if (/来了\s*$/.test(text) || /来了$/.test(raw)) kind = 'enter';
  else if (/关注了主播/.test(text)) kind = 'follow';
  return { user, text, kind };
}

function push(raw) {
  const key = raw;
  const last = recent.get(key) || 0;
  if (now() - last < 1500) return;
  recent.set(key, now());
  if (recent.size > 500) {
    const cutoff = now() - 60000;
    for (const [k, v] of recent) if (v < cutoff) recent.delete(k);
  }
  const p = parse(raw);
  if (!p.text.trim()) return; // 只有表情或空内容，画出来是一行空字
  if (/^欢迎来到直播间/.test(p.text) || /抖音严禁未成年人直播/.test(p.text)) return; // 系统公告，太长且每条都一样
  stats.seq += 1;
  stats.total += 1;
  rateWindow.push(now());
  appendFeed({ id: stats.seq, ts: now(), u: p.user, t: p.text, k: p.kind });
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
  conn = c;
  connPage = page.id;
  return true;
}

async function loop() {
  let lastStateWrite = 0;
  let lastAttachTry = 0;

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

      if (conn && conn.alive) {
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

          if (!r.hasChat && !r.room) {
            state.phase = 'waiting-room';
            state.note = '还没进直播间，进去后自动开始';
          } else {
            state.phase = 'reading';
            state.note = '';
            state.ok = true;
            for (const t of r.fresh || []) push(t);
          }

          // 隐藏网页弹幕：页面导航后会被重置，所以每轮检查一次（幂等，很快）
          if (!KEEP_PAGE_DANMAKU) {
            try { await ev(conn, hideExpr); } catch {}
          }
        }
      }
    } catch (e) {
      state.note = String(e.message || e).slice(0, 80);
      if (conn) conn.close();
    }

    rateWindow = rateWindow.filter((t) => now() - t < 10000);
    stats.rate = rateWindow.length;

    if (now() - lastStateWrite > 800) {
      lastStateWrite = now();
      writeState();
    }

    await sleep(450);
  }
}

async function main() {
  fs.mkdirSync(RUNTIME, { recursive: true });
  try { fs.writeFileSync(FEED_FILE, '', 'utf8'); } catch {}

  console.log(`弹幕采集端启动  端口 ${PORT}  隐藏网页弹幕=${!KEEP_PAGE_DANMAKU}`);
  console.log(`输出：${STATE_FILE}`);
  console.log(`      ${FEED_FILE}`);
  console.log('');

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

main().catch((e) => {
  console.error('出错了：' + e.message);
  process.exit(1);
});
