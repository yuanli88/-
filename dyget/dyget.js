#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = __dirname;
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  if (i < 0) return d;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : d;
};

const PORT = Number(opt('port', 9222));
const PROFILE = path.join(ROOT, 'edge-profile-' + PORT);
// mpv 命名管道：新链接走这里送进已有窗口，不会再开第二个播放器
const PIPE = '\\\\.\\pipe\\dyget-mpv-' + PORT;
const ROOM = opt('room', '');
const PLAY = flag('play');
const INTERP = flag('mpv-interp');
const SELFTEST = flag('selftest');
const ANY = flag('any') || SELFTEST;
const PLAY_ANY = flag('play-any');
const PLAYER_ARG = opt('player', '');
const OPEN = !flag('no-open');

const C = { ok: '\x1b[32m', warn: '\x1b[33m', dim: '\x1b[90m', cy: '\x1b[36m', red: '\x1b[31m', rs: '\x1b[0m' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toTimeString().slice(0, 8);

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const PLAYERS = [
  { kind: 'potplayer', p: 'C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe' },
  { kind: 'potplayer', p: 'C:\\Program Files (x86)\\DAUM\\PotPlayer\\PotPlayerMini.exe' },
  { kind: 'mpv', p: 'C:\\Program Files\\mpv\\mpv.exe' },
  { kind: 'mpv', p: 'C:\\Program Files (x86)\\mpv\\mpv.exe' },
  { kind: 'mpv', p: path.join(ROOT, 'mpv', 'mpv.exe') },
  { kind: 'vlc', p: 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe' },
];

function findFirst(list, get) {
  const hit = list.map(get).find((x) => x.p && fs.existsSync(x.p));
  return hit || null;
}

class Conn {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.onEvent = null;
    this.alive = false;
    this.pageUrl = '';
  }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 6000);
      ws.addEventListener('open', () => { clearTimeout(timer); this.alive = true; resolve(); });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('WS 连接失败')); });
      ws.addEventListener('message', (ev) => this.handle(ev.data));
      ws.addEventListener('close', () => { this.alive = false; });
    });
  }
  handle(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const { res, rej } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method && this.onEvent) {
      this.onEvent(msg.method, msg.params || {});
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

const conns = new Map();
const seen = new Set();
const playedSid = new Set();
let bestUrl = '';
let player = null;
let lastPlayAt = 0;
let spawnedAt = 0;
let skipLogged = false;

// 只有直播间页面才算数：首页推荐卡片、划过的预览也是 flv，一路一个新 stream-id，
// 不拦的话会把它们全当成"要看直播"，一次性开一堆 mpv 窗口。
function roomId(href) {
  const m = String(href || '').match(/^https?:\/\/live\.douyin\.com\/(?:room\/)?(\d{5,})/i);
  return m ? m[1] : '';
}

function qget(u, k) {
  try { return new URL(u).searchParams.get(k) || ''; } catch { return ''; }
}

async function api(p, method = 'GET') {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method });
  return r.json();
}

async function hasDebug() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 800);
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: ctl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}

function launch(url) {
  const exe = findFirst(BROWSERS, (p) => ({ p }));
  if (!exe) throw new Error('没找到 Edge 或 Chrome');
  fs.mkdirSync(PROFILE, { recursive: true });
  const argv = [
    `--remote-debugging-port=${PORT}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeFirstRunExperience,msImplicitSignin',
  ];
  if (SELFTEST || flag('headless')) argv.push('--headless=new');
  if (url) argv.push(url);
  spawn(exe.p, argv, { detached: true, stdio: 'ignore' }).unref();
}

async function waitDebug(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await hasDebug()) return true;
    await sleep(250);
  }
  return false;
}

function looksLikeStream(url, mime) {
  if (!url || !/^https?:/i.test(url) || url.length < 40) return false;
  const m = String(mime || '').toLowerCase();
  if (m.includes('flv') || m.includes('mpegurl') || m.includes('mp2t')) return true;
  if (/\.flv(\?|$)/i.test(url) || /\.m3u8(\?|$)/i.test(url)) return true;
  if (/douyinvod\.com|douyinlive\.com|pull-[a-z0-9]+\./i.test(url) && /\.(flv|m3u8|ts)(\?|$)/i.test(url)) return true;
  return false;
}

function findPlayer() {
  if (PLAYER_ARG) {
    const kind = /mpv/i.test(PLAYER_ARG) ? 'mpv' : /potplayer/i.test(PLAYER_ARG) ? 'potplayer' : 'other';
    return { kind, p: PLAYER_ARG };
  }
  return findFirst(PLAYERS, (x) => x);
}

function setClipboard(text) {
  return new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command', '$t=[Console]::In.ReadToEnd(); Set-Clipboard -Value ($t.Trim())'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    ps.on('exit', (code) => resolve(code === 0));
    ps.on('error', () => resolve(false));
    ps.stdin.end(text, 'utf8');
    setTimeout(() => resolve(false), 3000);
  });
}

// 往 mpv 的命名管道发一条命令，成功返回 true（mpv 没开就是 false）
function mpvSend(cmd, timeout = 1500) {
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    const sock = net.connect(PIPE);
    const fin = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeout, () => fin(false));
    sock.on('connect', () => sock.write(JSON.stringify({ command: cmd, request_id: 1 }) + '\n'));
    sock.on('data', (d) => {
      buf += d.toString();
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.request_id === 1) return fin(msg.error === 'success');
      }
    });
    sock.on('error', () => fin(false));
    sock.on('close', () => fin(false));
  });
}

// 换流到已有 mpv 窗口；tries 给刚启动的实例留出建管道的时间
async function mpvLoad(url, tries = 1) {
  for (let i = 0; i < tries; i++) {
    if (await mpvSend(['loadfile', url, 'replace'])) return true;
    await sleep(600);
  }
  return false;
}

async function play(url) {
  if (!PLAY) return false;
  player = player || findPlayer();
  if (!player) { console.log(`${C.warn}没检测到播放器${C.rs}，链接已复制，手动粘贴到 PotPlayer「打开链接」(Ctrl+U) 即可。`); return false; }

  if (player.kind === 'mpv') {
    // 先试已有窗口：换清晰度、换直播间都走这条路，画面就地切换，弹幕窗不会被打断
    const tries = Date.now() - spawnedAt < 8000 ? 8 : 1;
    if (await mpvLoad(url, tries)) {
      console.log(`${C.ok}已在 mpv 中就地换流（同一个窗口）${C.rs}`);
      return true;
    }
    // 刚开过窗口但管道还没就绪：宁可这次不播，也不重复开第二个 mpv
    if (Date.now() - spawnedAt < 15000) {
      console.log(`${C.warn}播放器窗口还在初始化，这次先不重复开窗${C.rs}`);
      return false;
    }
  }

  const argv = [url];
  if (player.kind === 'mpv') {
    argv.push('--force-window=yes');
    argv.push(`--input-ipc-server=${PIPE}`);
    argv.push('--http-header-fields=Referer: https://live.douyin.com/,User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36');
    if (INTERP) {
      argv.push('--video-sync=display-resample', '--interpolation=yes', '--tscale=sphinx', '--scale=ewa_lanczossharp');
    }
  }
  try {
    spawn(player.p, argv, { detached: true, stdio: 'ignore' }).unref();
    spawnedAt = Date.now();
    console.log(`${C.ok}已在 ${player.kind} 中打开${INTERP && player.kind === 'mpv' ? '（含插帧参数）' : ''}${C.rs}`);
    return true;
  } catch (e) {
    console.log(`${C.warn}播放器启动失败：${e.message}${C.rs}`);
    return false;
  }
}

async function consider(url, mime, source, page) {
  if (!looksLikeStream(url, mime)) return;

  // 不在直播间页面时直接放过：首页推荐卡片的预览流不算"要看直播"
  if (!PLAY_ANY && !roomId(page && page.lastHref)) {
    if (!skipLogged) {
      skipLogged = true;
      console.log(`${C.dim}首页的预览流已跳过（进到某个直播间才会抓流、开播放器）${C.rs}`);
    }
    return;
  }

  if (seen.has(url)) return;
  seen.add(url);

  const isFlv = /\.flv(\?|$)/i.test(url) || String(mime || '').toLowerCase().includes('flv');
  const sid = (url.match(/stream-\d+/) || [''])[0] + '|' + qget(url, 'biz_quality') + '|' + qget(url, 'biz_resolution');

  bestUrl = isFlv ? url : bestUrl || url;
  const copied = await setClipboard(bestUrl);
  try { fs.writeFileSync(path.join(ROOT, 'last-url.txt'), bestUrl, 'utf8'); } catch {}

  if (playedSid.has(sid)) {
    console.log(`${C.dim}[${stamp()}] 直链签名已刷新（同一路流），剪贴板已更新${C.rs}`);
    return;
  }
  playedSid.add(sid);

  const res = qget(url, 'biz_resolution');
  const fps = qget(url, 'biz_fps');
  const vc = qget(url, 'biz_vcodec');
  const q = qget(url, 'biz_quality');
  const meta = [isFlv ? 'FLV' : 'HLS', res, fps ? fps + 'fps' : '', vc, q ? 'quality=' + q : ''].filter(Boolean).join(' · ');

  console.log('');
  console.log(`${C.ok}★ 直播直链${C.rs} ${C.dim}(${meta})${C.rs}`);
  console.log(`  ${C.cy}${url}${C.rs}`);
  console.log(`  ${copied ? '已复制到剪贴板' : '复制失败，手动选中上面的链接'}`);
  if (fps && Number(fps) >= 50) {
    console.log(`  ${C.warn}注意：这个流本身就是 ${fps}fps，补帧收益有限${C.rs}`);
  } else if (fps) {
    console.log(`  ${C.dim}这个流是 ${fps}fps，补到 60/120 才有意义${C.rs}`);
  }
  const now = Date.now();
  if (PLAY && now - lastPlayAt > 6000) {
    lastPlayAt = now;
    play(bestUrl).catch(() => {});
  }
}

const JQ = `(()=>{const v=document.querySelector('video');return {href:location.href,src:v?(v.currentSrc||v.src||''):''}})()`;

async function probe(key) {
  const c = conns.get(key);
  if (!c || !c.alive) return;
  let r;
  try {
    r = await c.send('Runtime.evaluate', { expression: JQ, returnByValue: true, awaitPromise: false });
  } catch { return; }
  const v = r && r.result && r.result.value;
  if (!v) return;
  if (v.href) c.lastHref = v.href;
  if (v.src && /^https?:/i.test(v.src)) await consider(v.src, '', 'video.currentSrc', c);
}

async function attach(target) {
  const key = target.webSocketDebuggerUrl;
  if (conns.has(key)) return;
  const c = new Conn(key);
  c.pageUrl = target.url || '';
  c.lastHref = target.url || '';
  try { await c.open(); } catch { return; }
  c.onEvent = (method, p) => {
    if (method === 'Network.responseReceived' && p.response) {
      consider(p.response.url, p.response.mimeType, 'CDP 网络监听', c).catch(() => {});
    }
  };
  conns.set(key, c);
  console.log(`${C.dim}已接入页面：${c.pageUrl}${C.rs}`);
  try { await c.send('Network.enable'); } catch {}
  try { await c.send('Runtime.enable'); } catch {}
  probe(key).catch(() => {});
}

async function tick() {
  let list;
  try { list = await api('/json/list'); } catch { return; }
  if (!Array.isArray(list)) return;
  for (const t of list) {
    if (t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
    const url = t.url || '';
    const wanted = ANY ? (url.startsWith('http') || url === 'about:blank') : /douyin\.com/i.test(url);
    if (!wanted) continue;
    await attach(t);
  }
  for (const key of [...conns.keys()]) {
    const c = conns.get(key);
    if (!c.alive) { conns.delete(key); continue; }
    probe(key).catch(() => {});
  }
}

function banner() {
  console.log(`${C.cy}dyget - 抖音直播直链提取${C.rs}`);
  console.log(`${C.dim}绕过弹幕干扰：拿到纯画面流，交给播放器，插帧就不会被弹幕顶满帧率${C.rs}`);
  console.log(`${C.dim}端口 ${PORT}  配置目录 ${PROFILE}${C.rs}`);
}

async function selftest() {
  console.log('自检模式：验证 CDP 能不能连上、能不能读到页面、识别规则对不对');
  if (!(await hasDebug())) {
    launch('');
    if (!(await waitDebug(15000))) throw new Error('端口没起来');
  }
  await tick();
  await sleep(1000);
  await tick();

  const list = await api('/json/list');
  const pages = list.filter((t) => t.type === 'page');
  let okCount = 0;
  for (const p of pages) {
    const c = [...conns.values()].find((x) => x.pageUrl === p.url);
    let href = '(未接入)';
    let hasVideo = '-';
    if (c && c.alive) {
      try {
        const r = await c.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
        href = r.result.value;
        const v = await c.send('Runtime.evaluate', { expression: '!!document.querySelector("video")', returnByValue: true });
        hasVideo = String(v.result.value);
        okCount++;
      } catch (e) { href = '(求值失败: ' + e.message + ')'; }
    }
    console.log(`  page: ${p.url}`);
    console.log(`    href=${href}  hasVideo=${hasVideo}`);
  }

  const samples = [
    ['https://pull-f5-va01.douyinvod.com/8c1f2a/stream-1080p.flv?expire=1799999999&sign=abc', 'video/x-flv', true],
    ['https://pull-hls.douyinvod.com/live/room_123/index.m3u8?sign=x', 'application/vnd.apple.mpegurl', true],
    ['https://api.douyin.com/webcast/room/info/?aid=1', 'application/json', false],
    ['https://lf-douyin-pc-web.douyinstatic.com/obj/static/a.js', 'application/javascript', false],
    ['blob:https://live.douyin.com/1a2b-3c4d', '', false],
  ];
  let filterOk = 0;
  for (const [u, m, want] of samples) {
    const got = looksLikeStream(u, m);
    if (got === want) filterOk++;
    else console.log(`  ${C.red}规则判错：${u} → ${got}（应为 ${want}）${C.rs}`);
  }

  console.log('');
  console.log(`CDP 接入：${okCount}/${pages.length} 个页面   识别规则：${filterOk}/${samples.length} 条样本`);
  if (!okCount) throw new Error('一个页面都没接入，CDP 通道不通');
  if (filterOk !== samples.length) throw new Error('识别规则有漏判，先修规则');
  console.log(`${C.ok}自检通过：通道正常，规则正确${C.rs}`);
}

async function main() {
  banner();
  if (SELFTEST) { await selftest(); return; }

  let fresh = false;
  if (await hasDebug()) {
    console.log(`${C.dim}检测到已在运行的调试实例，直接接入${C.rs}`);
  } else {
    const openUrl = ROOM ? `https://live.douyin.com/${ROOM}` : 'https://live.douyin.com';
    console.log(`${C.dim}启动浏览器（独立配置，不碰你原来的 Edge 窗口）...${C.rs}`);
    launch(OPEN ? openUrl : '');
    fresh = true;
    if (!(await waitDebug(20000))) throw new Error('浏览器调试端口没起来，可能被安全软件拦了');
  }

  if (fresh) {
    console.log('');
    console.log(`${C.warn}请在刚弹出的窗口里进到想看的直播间${C.rs}（第一次可能要扫码登录一次，之后就记住了）。`);
    const p = findPlayer();
    console.log(`${C.dim}播放器：${p ? p.p : '未检测到（只复制链接）'}${C.rs}`);
    console.log(`${C.dim}抓不到就刷新一下直播间页面，或者切换一次清晰度。${C.rs}`);
    console.log('');
  }

  let quiet = 0;
  for (;;) {
    await tick();
    quiet++;
    if (quiet % 20 === 0 && !bestUrl) console.log(`${C.dim}[${stamp()}] 还在等流地址……页面是不是还没进直播间？${C.rs}`);
    await sleep(1200);
  }
}

main().catch((e) => {
  console.error(`${C.red}出错了：${e.message}${C.rs}`);
  process.exit(1);
});
