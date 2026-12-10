'use strict';

// Edge/Chrome 调试通道封装：连接管理、浏览器启动、页面选取、表达式求值。
// 不碰弹幕解析，只负责「把命令发到页面、把事件拿回来」。

const fs = require('fs');
const { spawn } = require('child_process');
const cfg = require('./config');
const { now, sleep } = require('./state');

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
  const r = await fetch(`http://127.0.0.1:${cfg.PORT}${p}`);
  return r.json();
}

async function hasDebug() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 700);
    const r = await fetch(`http://127.0.0.1:${cfg.PORT}/json/version`, { signal: ctl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}

function launchBrowser() {
  const exe = cfg.BROWSERS.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('没找到 Edge 或 Chrome');
  fs.mkdirSync(cfg.PROFILE, { recursive: true });
  const argv = [
    `--remote-debugging-port=${cfg.PORT}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${cfg.PROFILE}`,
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

async function pickPage() {
  const list = await api('/json/list');
  if (!Array.isArray(list)) return null;
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const live = pages.find((t) => /live\.douyin\.com\/\d/.test(t.url));
  if (live) return live;
  const dy = pages.find((t) => /douyin\.com/.test(t.url));
  return dy || pages[0] || null;
}

module.exports = { Conn, api, hasDebug, launchBrowser, waitDebug, ev, pickPage };
