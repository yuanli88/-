'use strict';

// 采集核心：把弹幕从页面/弹幕流读出来、去重过滤、落盘，并维护状态机。
// 两条路径（DOM / WebSocket）最后都走 pushText()：去重 → 关键词 → 写文件。

const cfg = require('./config');
const cdp = require('./cdp');
const pb = require('./protobuf');
const filter = require('./filter');
const { now, sleep, stats, funnel, state, runtime, appendFeed, writeState } = require('./state');

// 采集漏斗：页面上一共冒出多少条、其中多少被重复/规则/关键词吃掉、最后留下多少。
// 少弹幕的时候看这四个数就知道丢在哪一层了

// 两条路径共用：去重、关键词、写文件
function pushText(user, text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) { funnel.rule += 1; return; }
  const key = user + '\u0001' + t;
  const last = runtime.recent.get(key) || 0;
  if (now() - last < cfg.DEDUP_MS) { funnel.dup += 1; return; }
  runtime.recent.set(key, now());
  if (runtime.recent.size > 500) {
    const cutoff = now() - 60000;
    for (const [k, v] of runtime.recent) if (v < cutoff) runtime.recent.delete(k);
  }
  const kw = filter.matchKeyword(t);
  if (kw) {
    funnel.kw += 1;
    stats.blocked += 1;
    filter.hitKeyword(kw, t);
    return;
  }
  funnel.kept += 1;
  stats.seq += 1;
  stats.total += 1;
  runtime.rateWindow.push(now());
  appendFeed({ id: stats.seq, ts: now(), u: user, t, k: 'chat' });
}

// DOM 路径：拿到「用户名：内容」的原始串，剥前缀、丢系统提示，再进 pushText
function push(raw) {
  const p = filter.clean(raw);
  if (!p) { funnel.rule += 1; return; }
  pushText(p.user, p.text);
}

// 弹幕流路径：一次 WS 帧里解出的每条聊天
function onWsChat(d) {
  if (!runtime.active) return; // 点了「停止抓弹幕」就只旁听不记录
  runtime.lastWsTs = now();
  funnel.page += 1;
  pushText(d.user, d.text); // 这里的消息本身就是聊天，不用再过 clean() 的规则
}

// 用 CDP 的 Network 域旁听页面里的 WebSocket 弹幕流，跟面板开没开、是不是全屏都无关
function attachWs(conn) {
  conn.onEvent((m) => {
    if (m.method !== 'Network.webSocketFrameReceived') return;
    const r = m.params && m.params.response;
    if (!r || r.opcode !== 2 || !r.payloadData) return;
    for (const d of pb.decodeFrame(r.payloadData)) onWsChat(d);
  });
  conn.send('Network.enable', {}).catch(() => {});
}

// 真正建立到某个页面的连接：开 Runtime 域、挂弹幕流旁听、更新连接指纹。
// 单独抽出来，让 attach（复用判断）和 reattach（强制重连）共用。
async function connectTo(page) {
  if (runtime.conn) runtime.conn.close();
  const c = new cdp.Conn(page.webSocketDebuggerUrl);
  await c.open();
  try { await c.send('Runtime.enable'); } catch {}
  attachWs(c);
  runtime.conn = c;
  runtime.connPage = page.id;
  runtime.lastUrl = '';        // 换新页面，URL 指纹清零，让主循环重新识别房间
  runtime.lastWsTs = 0;        // 弹幕流时间戳清零，避免误判成「上个间还在流」
  return true;
}

async function attach() {
  const page = await cdp.pickPage();
  if (!page) return false;
  if (runtime.conn && runtime.conn.alive && runtime.connPage === page.id) return true;
  return connectTo(page);
}

// 强制断开并重选当前页面。点「开始抓弹幕」时调用：
// 用户在浏览器里挑好了直播间才点这个按钮，此刻必须连到当前可见的那个间，
// 不能沿用启动时锁定的旧页面。
async function reattach() {
  if (runtime.conn) { runtime.conn.close(); runtime.conn = null; }
  runtime.connPage = '';
  const page = await cdp.pickPage();
  if (!page) return false;
  const ok = await connectTo(page);
  if (ok) console.log(`已接入直播间：${String(page.url).slice(0, 90)}`);
  return ok;
}

async function loop() {
  let lastStateWrite = 0;
  let lastAttachTry = 0;
  let lastHide = 0;
  let hiddenSince = 0;
  let lastReselect = 0;

  for (;;) {
    try {
      if (!runtime.conn || !runtime.conn.alive) {
        if (now() - lastAttachTry > 2000) {
          lastAttachTry = now();
          const ok = await attach();
          if (!ok) {
            state.phase = 'no-page';
            state.note = '没有可接入的页面';
          }
        }
      }

      if (runtime.conn && runtime.conn.alive && runtime.active) {
        const r = await cdp.ev(runtime.conn, cfg.readExpr(cfg.SEL));

        if (r) {
          // 用户切走了当前标签页（visibilityState=hidden）：连续隐藏超过 2 秒，
          // 就重新挑一次当前可见的直播间，避免一直抓着后台那个旧间。
          // 加 lastReselect 节流，别每轮都翻 /json/list。
          if (r.vis === 'hidden') {
            if (!hiddenSince) hiddenSince = now();
            if (now() - hiddenSince > 2000 && now() - lastReselect > 2500) {
              lastReselect = now();
              hiddenSince = 0;
              await reattach();
            }
          } else {
            hiddenSince = 0;
          }

          if (r.url !== runtime.lastUrl) {
            runtime.lastUrl = r.url;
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
          const wsAlive = now() - runtime.lastWsTs < cfg.WS_IDLE_MS;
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
          if (!cfg.KEEP_PAGE_DANMAKU && now() - lastHide > 2000) {
            lastHide = now();
            try { await cdp.ev(runtime.conn, cfg.hideExpr); } catch {}
          }
        }
      }
    } catch (e) {
      state.note = String(e.message || e).slice(0, 80);
      if (runtime.conn) runtime.conn.close();
    }

    if (!runtime.active) {
      state.phase = 'idle';
      state.note = '等你在控制中心点「开始抓弹幕」';
    }

    runtime.rateWindow = runtime.rateWindow.filter((t) => now() - t < 10000);
    stats.rate = runtime.rateWindow.length;

    if (now() - lastStateWrite > 800) {
      lastStateWrite = now();
      writeState();
    }

    // 采样间隔：每轮就是一次 CDP 求值，450ms 在刷屏时容易漏（一条弹幕在页面上活的
    // 时间比这短就永远看不到）。压到 200ms，CPU 代价很小
    await sleep(200);
  }
}

// 旁听自检：接上当前页面，把解码出来的弹幕打出来，验证这条流还能不能读
async function wstest(secs) {
  if (!(await cdp.hasDebug())) {
    console.log(`调试端口 ${cfg.PORT} 没开，先开浏览器`);
    process.exit(1);
  }
  const page = await cdp.pickPage();
  if (!page) {
    console.log('没有可接入的页面');
    process.exit(1);
  }
  const c = new cdp.Conn(page.webSocketDebuggerUrl);
  await c.open();
  let n = 0;
  c.onEvent((m) => {
    if (m.method !== 'Network.webSocketFrameReceived') return;
    const r = m.params && m.params.response;
    if (!r || r.opcode !== 2 || !r.payloadData) return;
    for (const d of pb.decodeFrame(r.payloadData)) {
      n += 1;
      if (n <= 10) console.log(`  ${d.user}：${d.text}`);
    }
  });
  await c.send('Network.enable', {});
  console.log(`${String(page.url).slice(0, 70)}  旁听 ${secs} 秒……`);
  await sleep(secs * 1000);
  console.log(`\n解出 ${n} 条聊天`);
  process.exit(0);
}

module.exports = { pushText, push, onWsChat, attachWs, attach, reattach, loop, wstest };
