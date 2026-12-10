#!/usr/bin/env node
'use strict';

/*
  server.js - 弹幕采集端 + 控制中心（入口 / 编排）

  两个身份：
  1. 采集端：通过 Edge 调试通道读直播间弹幕，把结果落到 runtime/ 里。
     弹幕窗（danmaku-dib.ps1）读这两个文件，两个进程之间不直接通信。
       runtime/state.json    整体状态，每秒覆盖写
       runtime/danmaku.jsonl 新弹幕，只追加
  2. 控制中心：在 127.0.0.1:8787 挂一个网页，按钮控制 开浏览器 / 开始抓 / 开弹幕窗。

  实现按职责拆到 app/core/（采集、CDP、protobuf、过滤、状态、配置）和 app/ui/（HTTP API）。

  用法：
    node app/server.js                  只跑采集端（老用法，启动即开始抓）
    node app/server.js --ui             连控制中心一起跑（双击 控制中心.bat 走这条）
    node app/server.js --port 9222      指定调试端口
    node app/server.js --ui-port 8787   指定控制台端口
    node app/server.js --keep-danmaku   不隐藏网页弹幕（默认会隐藏）
    node app/server.js --selftest       过滤规则自检
    node app/server.js --wstest 8       旁听 8 秒弹幕流，验证还能不能读
*/

const fs = require('fs');
const cfg = require('./core/config');
const cdp = require('./core/cdp');
const collector = require('./core/collector');
const { now, stats, state, writeState } = require('./core/state');
const ui = require('./ui/api');

async function main() {
  fs.mkdirSync(cfg.RUNTIME, { recursive: true });
  try { fs.writeFileSync(cfg.FEED_FILE, '', 'utf8'); } catch {}

  console.log(`弹幕采集端启动  端口 ${cfg.PORT}  隐藏网页弹幕=${!cfg.KEEP_PAGE_DANMAKU}`);
  console.log(`输出：${cfg.STATE_FILE}`);
  console.log(`      ${cfg.FEED_FILE}`);
  console.log('');

  if (cfg.UI) {
    ui.startUi();
    state.phase = 'idle';
    state.note = '等你在控制中心点「打开抖音」';
    writeState();
    console.log('控制中心模式：先在网页里点按钮');
    console.log('');
    await collector.loop();
    return;
  }

  if (!(await cdp.hasDebug())) {
    console.log('调试端口没开，启动浏览器（复用 dyget 的配置目录，登录态还在）');
    cdp.launchBrowser();
    if (!(await cdp.waitDebug(20000))) {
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

  await collector.loop();
}

// 过滤规则自检：node app/server.js --selftest
function selftest() {
  const filter = require('./core/filter');
  const { runtime } = require('./core/state');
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
    const p = filter.clean(s);
    if (p) kept += 1;
    const kw = p ? filter.matchKeyword(p.text) : null;
    if (kw) kwHit += 1;
    console.log((p ? '保留  ' : '丢弃  ') + s + (p ? '   →   ' + p.text : '') + (kw ? `   [关键词「${kw.k}」会拦掉]` : ''));
  }
  console.log(`\n共 ${samples.length} 条，保留 ${kept} 条，丢弃 ${samples.length - kept} 条`);
  console.log(`自定义关键词 ${runtime.keywords.length} 个${runtime.keywords.length ? '：' + runtime.keywords.map((x) => x.k).join('、') : ''}`);
  if (runtime.keywords.length) console.log(`上面样例里会被关键词再拦掉 ${kwHit} 条`);
  process.exit(0);
}

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

if (cfg.flag('selftest')) {
  selftest();
} else if (cfg.flag('wstest')) {
  // 这里只是旁听，别顺手把 main() 也跑起来，否则会写 state/danmaku 文件
  const secs = Number(cfg.opt('wstest', 8)) || 8;
  collector.wstest(secs);
} else {
  main().catch((e) => {
    console.error('出错了：' + e.message);
    process.exit(1);
  });
}
