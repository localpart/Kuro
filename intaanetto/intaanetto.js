#!/usr/bin/env node
// Intaanetto - terminal web browser. Node 18+, built-in modules only.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// ---------------- web engine: Firefox (WebDriver BiDi), Chromium fallback ----------------
const chrome = (() => {
  // Firefox is the default engine: it is driven over WebDriver BiDi (the protocol
  // Mozilla actually supports) through a minimal built-in WebSocket client.
  // If Firefox is missing, any Chromium-based browser still works over the
  // DevTools pipe, exactly like before.
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const net = require('net');
  const crypto = require('crypto');
  const { spawn } = require('child_process');

  function findFF() {
    const names = ['firefox', 'firefox-esr', 'librewolf', 'waterfox', 'waterfox-bin', 'zen-browser', 'zen-alpha', 'floorp'];
    const dirs = (process.env.PATH || '').split(path.delimiter);
    return [process.env.FIREFOX, ...names.flatMap(n => dirs.map(d => path.join(d, n)))].find(f => f && fs.existsSync(f));
  }
  // Linux: look for a Chromium-based browser in PATH (or set CHROME=/path/to/browser)
  function findCR() {
    const names = ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome',
    'brave', 'brave-browser', 'microsoft-edge-stable', 'vivaldi-stable'];
    const dirs = (process.env.PATH || '').split(path.delimiter);
    return [process.env.CHROME, ...names.flatMap(n => dirs.map(d => path.join(d, n)))]
    .find(f => f && fs.existsSync(f));
  }
  const ffBin = findFF(), crBin = findCR();
  // INTAA_BIDI (ws://host:port/session) connects to a Firefox elsewhere and
  // forces the firefox engine even without a local binary
  const ENGINE = (ffBin || process.env.INTAA_BIDI) ? 'firefox' : crBin ? 'chromium' : null;
  const styles = [];          // global table of ANSI style codes
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let proc = null, seq = 0, gen = 0, adHits = 0, dlHook = null;
  const pending = new Map();
  const logs = [], netLog = [];   // devtools feeds: console entries + requests
  const pushLog = e => { logs.push(e); if (logs.length > 300) logs.shift(); };
  const pushNet = e => { netLog.push(e); if (netLog.length > 250) netLog.shift(); };

  /* ----- chromium transport (fallback engine): remote-debugging-pipe ----- */
  function startCR() {
    if (proc) return;
    const child = spawn(crBin, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
                        '--disable-gpu', '--window-size=1100,900', `--user-data-dir=${path.join(os.homedir(), '.intaanetto', 'chrome')}`],
                        { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    proc = child;
    // save downloads to ~/Downloads and report progress through dlHook
    send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(os.homedir(), 'Downloads'), eventsEnabled: true }).catch(() => {});
    const dead = () => {
      if (proc === child) proc = null;
      for (const p of pending.values()) p.reject(new Error('Chromium stopped (is another Intaanetto open?)'));
      pending.clear();
    };
    child.on('exit', dead).on('error', dead);
    child.stdio[3].on('error', () => {});
    let buf = '';
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
      const parts = (buf + chunk).split('\0');
      buf = parts.pop();
      for (const raw of parts) {
        const m = JSON.parse(raw);
        if (m.method === 'Page.javascriptDialogOpening')
          send('Page.handleJavaScriptDialog', { accept: false }, m.sessionId).catch(() => {});
        if (m.method === 'Network.loadingFailed' && m.params?.blockedReason === 'InspectedByDevTools') adHits++;
        if (m.method === 'Browser.downloadWillBegin' && dlHook) dlHook('begin', m.params.suggestedFilename || 'download', 0, 0);
        if (m.method === 'Browser.downloadProgress' && dlHook) dlHook(m.params.state || '', '', m.params.receivedBytes || 0, m.params.totalBytes || 0);
        const p = pending.get(m.id);
        if (!p) continue;
        pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      }
    });
  }
  function cdpSend(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!proc) return reject(new Error('Chromium is not running'));
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Page timed out')); }, 20000);
      pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
                  reject: e => { clearTimeout(timer); reject(e); },
      });
      proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  /* ----- firefox transport (default engine): WebDriver BiDi over WebSocket ----- */
  let ws = null, wsSend = null, wsClose = null, lastCtx = null;
  let interceptOn = false, interceptId = null;
  function wsFrame(opcode, payload) {           // client frames are always masked
    const mask = crypto.randomBytes(4), len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
    return Buffer.concat([head, mask, body]);
  }
  function bidiMsg(m) {
    if (m.method === 'browsingContext.userPromptOpened')          // auto-dismiss alerts
      cmd('browsingContext.handleUserPrompt', { context: m.params?.context, accept: false }).catch(() => {});
    else if (m.method === 'browsingContext.downloadWillBegin' && dlHook)
      dlHook('begin', m.params?.suggestedFilename || 'download', 0, 0);
    else if (m.method === 'browsingContext.downloadEnd' && dlHook)
      dlHook(m.params?.status === 'canceled' ? 'canceled' : 'completed', '', 0, 0);
    else if (m.method === 'log.entryAdded')
      pushLog({ level: m.params?.level || 'log', text: m.params?.text || (m.params?.args || []).map(a => a?.value ?? '').join(' ') || 'console' });
    else if (m.method === 'network.beforeRequestSent') {
      const r = m.params?.request || {};
      pushNet({ id: r.request, method: r.method || 'GET', url: r.url || '', status: '', mime: '', sz: 0, ms: 0 });
      blockAd(m.params);
    } else if (m.method === 'network.responseCompleted') {
      const r = m.params?.request || {}, s = m.params?.response || {};
      const e = [...netLog].reverse().find(x => x.id === r.request);
      const ms = s.headers && s.headers['x-it-ms'];
      if (e) { e.status = s.status ?? e.status; e.mime = s.mimeType || e.mime; e.sz = s.bodySize > 0 ? s.bodySize : e.sz; if (ms) e.ms = ms; }
      else pushNet({ id: r.request, method: r.method || 'GET', url: s.url || r.url || '', status: s.status ?? '', mime: s.mimeType || '', sz: s.bodySize > 0 ? s.bodySize : 0, ms: ms || 0 });
    }
  }
  // block ad/tracker hosts through the BiDi network interceptor
  const exemptContext = ctx => {
    try { const t = tabs.find(x => x.cdp && x.cdp.sid === ctx); return t ? siteExempt(t.hist[t.pos]?.url) : false; } catch { return false; }
  };
  function blockAd(p) {
    const u = p?.request?.url || '';
    if (!cfg.adblock || interceptOn === false || !u) return;
    if (!isAdHost(u) || exemptContext(p.context)) return;
    cmd('network.failRequest', { request: p.request.request }).then(() => { adHits++; }).catch(() => {});
  }
  async function setIntercept() {
    try {
      if (cfg.adblock && !interceptOn) {
        const r = await cmd('network.addIntercept', { phases: ['beforeRequest'], urlPatterns: adPatterns() }).catch(() => null);
        if (r && r.intercept) { interceptId = r.intercept; interceptOn = true; }
      } else if (!cfg.adblock && interceptOn) {
        await cmd('network.removeIntercept', { intercept: interceptId }).catch(() => {});
        interceptOn = false;
      }
    } catch { interceptOn = false; }
  }
  function cmd(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!ws) return reject(new Error('Firefox is not running'));
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Page timed out')); }, 20000);
      pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
                  reject: e => { clearTimeout(timer); reject(e); },
      });
      wsSend(wsFrame(1, Buffer.from(JSON.stringify({ id, method, params }))));
    });
  }
  function waitPort(port, ms) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      const tryOnce = () => {
        const s = net.connect(port, '127.0.0.1');
        s.once('connect', () => { s.destroy(); resolve(); });
        s.once('error', () => { s.destroy(); if (Date.now() - t0 > ms) reject(new Error('Firefox remote agent did not start')); else setTimeout(tryOnce, 250); });
      };
      tryOnce();
    });
  }
  async function startFF() {
    if (proc) return;
    const dir = path.join(os.homedir(), '.intaanetto', 'firefox');
    fs.mkdirSync(dir, { recursive: true });
    const dl = path.join(os.homedir(), 'Downloads');
    fs.mkdirSync(dl, { recursive: true });
    const q = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    fs.writeFileSync(path.join(dir, 'user.js'), [
      'user_pref("browser.download.dir", "' + q(dl) + '");',
                     'user_pref("browser.download.folderList", 2);',
                     'user_pref("browser.download.useDownloadDir", true);',
                     'user_pref("browser.download.always_ask_before_saving_new_downloads", false);',
                     'user_pref("browser.download.alwaysAsk", false);',
                     'user_pref("media.autoplay.default", 0);',
                     'user_pref("media.autoplay.blocking_policy", 0);',
                     'user_pref("browser.shell.checkDefaultBrowser", false);',
                     'user_pref("browser.startup.homepage_override.mstone", "ignore");',
                     'user_pref("browser.sessionstore.resume_from_crash", false);',
                     'user_pref("signon.rememberSignons", false);',
                     'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
                     'user_pref("toolkit.telemetry.enabled", false);',
                     'user_pref("dom.webnotifications.enabled", false);',
                     'user_pref("dom.push.enabled", false);',
                     'user_pref("app.update.auto", false);',
                     'user_pref("permissions.default.image", 1);',
    ].join('\n') + '\n');
    let port = 9222 + (process.pid % 500), wpath = '/session';
    let child = null;
    const EP = process.env.INTAA_BIDI;   // e.g. a remote firefox: ws://host:9222/session
    if (!EP) {
      child = spawn(ffBin, ['--headless', '--no-remote', '--new-instance', '-profile', dir,
                    '--remote-debugging-port', String(port)],
                    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, MOZ_HEADLESS: '1' } });
      proc = child;
      child.stderr.on('data', d => {
        const m = String(d).match(/listening on (ws:\/\/[^ \r\n]+)/);
        // Firefox prints the BiDi URL WITHOUT a path (ws://127.0.0.1:PORT) —
        // keep the /session default in that case
        if (m) { try { const u = new URL(m[1]); if (+u.port) port = +u.port; if (u.pathname && u.pathname !== '/') wpath = u.pathname; } catch {} }
      });
    } else {
      proc = { kill() {} };   // external endpoint: nothing to spawn
      try { const u = new URL(EP); port = +u.port || 9222; wpath = u.pathname || '/session'; } catch { throw new Error('Bad INTAA_BIDI endpoint'); }
    }
    const dead = () => {
      if (proc === child || (EP && proc)) proc = null;
      ws = null;
      for (const p of pending.values()) p.reject(new Error('Firefox stopped (is another Intaanetto open?)'));
      pending.clear();
    };
    if (child) child.on('exit', dead).on('error', dead);
    await waitPort(port, 30000);
    // RFC 6455 handshake + minimal frame handling, built-in modules only
    await new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET ${wpath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let buf = Buffer.alloc(0), frag = '', hand = '', upgraded = false;
      const dispatch = text => {
        let m;
        try { m = JSON.parse(text); } catch { return; }
        if (m && m.id !== undefined && (m.type === 'success' || m.type === 'error' || m.error || m.result)) {
          const p = pending.get(m.id);
          if (!p) return;
          pending.delete(m.id);
          m.type === 'error' ? p.reject(new Error(m.message || m.error || 'command failed')) : p.resolve(m.result);
          return;
        }
        if (m && m.type === 'event') bidiMsg(m);
      };
        const eat = () => {
          for (;;) {
            if (buf.length < 2) return;
            const op = buf[0] & 15, fin = buf[0] & 0x80, masked = buf[1] & 0x80;
            let len = buf[1] & 127, off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); off = 10; }
            let maskKey = null;
            if (masked) { if (buf.length < off + 4) return; maskKey = buf.subarray(off, off + 4); off += 4; }
            if (buf.length < off + len) return;
            let data = buf.subarray(off, off + len);
            buf = buf.subarray(off + len);
            if (maskKey) { data = Buffer.from(data); for (let i = 0; i < data.length; i++) data[i] ^= maskKey[i & 3]; }
            if (op === 9) { wsSend(wsFrame(10, data)); continue; }        // ping -> pong
            if (op === 8) { try { sock.end(); } catch {} dead(); return; }
            if (op === 1 || op === 2 || op === 0) {
              const text = data.toString('utf8');
              if ((op === 1 || op === 2) && fin) { dispatch(text); continue; }
              frag += text;                                             // continuation frame
              if (fin) { dispatch(frag); frag = ''; }
              continue;
            }
          }
        };
        const onData = d => {
          if (upgraded) return;
          buf = Buffer.concat([buf, d]);
          hand += d.toString('latin1');
          const i = hand.indexOf('\r\n\r\n');
          if (i < 0) { buf = Buffer.alloc(0); return; }                 // wait for the full 101 header
          if (!/^HTTP\/1\.[01] 101/.test(hand)) { sock.destroy(); return reject(new Error('Firefox BiDi handshake failed')); }
          buf = Buffer.from(hand.slice(i + 4), 'latin1');               // any frame bytes after the header
          hand = '';
          upgraded = true;
          ws = sock;
          wsSend = s => sock.write(s);
          wsClose = () => { try { wsFrame(8, Buffer.alloc(0)); sock.end(); } catch {} };
          sock.removeListener('data', onData);
          sock.on('data', dd => { buf = Buffer.concat([buf, dd]); eat(); });
          if (buf.length) eat();
          resolve();
        };
        sock.on('data', onData);
        sock.on('close', () => { if (upgraded) { ws = null; if (proc) dead(); } else reject(new Error('Firefox BiDi connection closed')); });
        sock.on('error', e => { if (!upgraded) reject(e); else { ws = null; if (proc) dead(); } });
    });
    await cmd('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } }).catch(() => {});
    for (const ev of ['browsingContext.userPromptOpened', 'browsingContext.downloadWillBegin', 'browsingContext.downloadEnd',
      'network.beforeRequestSent', 'network.responseCompleted', 'log.entryAdded'])
      await cmd('session.subscribe', { events: [ev] }).catch(() => {});
    await setIntercept();
  }

  /* ----- shared front: send() dispatches to the active engine ----- */
  async function start() {
    if (proc) return;
    if (ENGINE === 'firefox') return startFF();
    if (ENGINE === 'chromium') return startCR();
    throw new Error('No browser engine found');
  }
  function send(method, params = {}, sessionId) {
    return ENGINE === 'firefox' ? bidi(method, params, sessionId) : cdpSend(method, params, sessionId);
  }

  // CDP-style call -> WebDriver BiDi command (Firefox)
  async function bidi(method, p = {}, sid) {
    sid = sid || lastCtx;
    switch (method) {
      case 'Page.navigate': return nav(p.url, sid);
      case 'Runtime.evaluate': return { result: { value: await evalValue(p, sid) } };
      case 'Page.captureScreenshot': return shot2(p, sid);
      case 'Page.bringToFront': return cmd('browsingContext.activate', { context: sid }).catch(() => ({}));
      case 'Emulation.setDeviceMetricsOverride':
        return cmd('browsingContext.setViewport', { context: sid,
          viewport: { width: Math.max(1, Math.round(p.width || 800)), height: Math.max(1, Math.round(p.height || 600)) },
                   ...(p.deviceScaleFactor ? { devicePixelRatio: p.deviceScaleFactor } : {}) }).catch(() => ({}));
      case 'Emulation.setEmulatedVisionDeficiency': return monoSet(p.type !== 'none', sid);
      case 'Input.insertText': return cmd('input.insertText', { context: sid, text: String(p.text ?? '') }).catch(() => ({}));
      case 'Input.dispatchKeyEvent': return keysBidi(p, sid);
      case 'Input.dispatchMouseEvent': return mouseBidi(p, sid);
      case 'Network.enable': case 'Network.setUserAgentOverride': case 'Network.setBlockedURLs':
      case 'Browser.setDownloadBehavior': case 'Page.enable': return {};
      case 'Network.clearBrowserCookies': return cmd('storage.deleteCookies', { filter: {} }).catch(() => ({}));
      case 'Network.clearBrowserCache': return evalNow(sid, `(async () => { try { const ks = await caches.keys(); await Promise.all(ks.map(k => caches.delete(k))); } catch (e) {} })()`).then(() => ({})).catch(() => ({}));
      case 'Page.addScriptToEvaluateOnNewDocument': {
        const src = String(p.source || '');
        try { const r = await cmd('script.addPreloadScript', { functionSource: `() => { ${src} }`, contexts: [sid] });
        return { identifier: r.script }; }
        catch { const r = await cmd('script.addPreloadScript', { functionSource: `() => { ${src} }` }).catch(() => ({}));
        return { identifier: r?.script }; }
      }
      case 'Page.removeScriptToEvaluateOnNewDocument': return cmd('script.removePreloadScript', { script: p.identifier }).catch(() => ({}));
      case 'Browser.getVersion': return { userAgent: await evalNow(sid, 'navigator.userAgent').catch(() => 'Firefox') };
      case 'Target.createBrowserContext': { const r = await cmd('browser.createUserContext', {}).catch(() => null); return r ? { browserContextId: r.userContext } : {}; }
      case 'Target.disposeBrowserContext': return cmd('browser.removeUserContext', { userContext: p.browserContextId }).catch(() => ({}));
      case 'Target.createTarget': { const r = await cmd('browsingContext.create', { type: 'tab', url: p.url || 'about:blank',
        ...(p.browserContextId ? { userContext: p.browserContextId } : {}) });
      lastCtx = r.context; return { targetId: r.context }; }
      case 'Target.attachToTarget': return { sessionId: p.targetId };   // BiDi tabs are stable: context id doubles as session id
      case 'Target.closeTarget': return cmd('browsingContext.close', { context: p.targetId }).catch(() => ({}));
      default: return {};
    }
  }
  async function nav(url, sid) {
    try { return await cmd('browsingContext.navigate', { context: sid, url, wait: 'interactive' }); }
    catch (e) { throw new Error(/timed out/i.test(e.message) ? 'Page timed out' : e.message); }
  }
  async function evalValue(p, sid) {
    const src = String(p.expression ?? '');
    const expr = `(async () => { const v = await eval(${JSON.stringify(src)}); return JSON.stringify(v === undefined ? null : v); })()`;
    let r;
    try { r = await cmd('script.evaluate', { expression: expr, target: { context: sid }, awaitPromise: true }); }
    catch (e) { throw new Error(/timed out/i.test(e.message) ? 'Page timed out' : 'Page script error'); }
    const v = r && r.result;
    if (!v || v.type === 'undefined' || v.type === 'null') return null;
    if (v.type !== 'string') return v.value;
    try { return JSON.parse(v.value); } catch { return v.value; }
  }
  const evalNow = (sid, src) => evalValue({ expression: src }, sid);
  async function monoSet(on, sid) {
    return cmd('script.evaluate', { expression: `(async () => { window.__itMono = ${on ? 'true' : 'false'};
    const d = document.documentElement; if (d) d.style.filter = ${on ? "'grayscale(1)'" : "''"}; })()`,
               target: { context: sid }, awaitPromise: true }).catch(() => ({}));
  }
  async function keysBidi(p, sid) {
    if (p.type !== 'keyDown' && p.type !== 'keyUp' && p.type !== 'char') return {};
    const BKEY = { Enter: '\uE007', Backspace: '\uE003', Tab: '\uE004', Delete: '\uE017', Escape: '\uE00C',
      ArrowLeft: '\uE012', ArrowUp: '\uE013', ArrowRight: '\uE014', ArrowDown: '\uE015' };
      const val = BKEY[p.key] || (p.text && [...p.text].length === 1 ? p.text : p.key && [...p.key].length === 1 ? p.key : null);
      if (!val) return {};
      return cmd('input.performActions', { context: sid, actions: [{ type: 'key', id: 'k',
        actions: [{ type: p.type === 'keyUp' ? 'keyUp' : 'keyDown', value: val }] }] }).catch(() => ({}));
  }
  async function mouseBidi(p, sid) {
    if (p.type === 'mouseWheel') {   // BiDi has no wheel event here: scroll the page directly
      return evalNow(sid, `window.scrollBy(${Math.round(p.deltaX || 0)}, ${Math.round(p.deltaY || 0)})`).then(() => ({})).catch(() => ({}));
    }
    if (p.type !== 'mousePressed' && p.type !== 'mouseReleased') return {};
    const b = Math.max(0, ['left', 'middle', 'right'].indexOf(p.button || 'left'));
    const acts = [{ type: 'pointerMove', x: Math.round(p.x || 0), y: Math.round(p.y || 0), origin: 'viewport' },
                { type: p.type === 'mousePressed' ? 'pointerDown' : 'pointerUp', button: b }];
                return cmd('input.performActions', { context: sid, actions: [{ type: 'pointer', id: 'm',
                  parameters: { pointerType: 'mouse' }, actions: acts }] }).catch(() => ({}));
  }
  async function shot2(p, sid) {
    if (!p.clip) return cmd('browsingContext.captureScreenshot', { context: sid }).catch(() => ({}));
    const c = p.clip;
    // never trust the evaluated values: a missing field used to poison the clip
    // with NaN and silently skip the capture, which crashed the decoder later
    const num = v => (Number.isFinite(+v) ? +v : 0);
    const off0 = (await evalNow(sid, '({x: scrollX, y: scrollY})').catch(() => null)) || {};
    const s0 = { x: Math.round(num(off0.x)), y: Math.round(num(off0.y)) };
    const vp0 = (await evalNow(sid, '({w: innerWidth, h: innerHeight})').catch(() => null)) || {};
    const vw = num(vp0.w) || 1280, vh = num(vp0.h) || 720;
    // regions wider/taller than the viewport are centered instead of top-aligned
    const sx = c.width > vw ? c.x + c.width / 2 - vw / 2 : c.x - 4;
    const sy = c.height > vh ? c.y + c.height / 2 - vh / 2 : c.y - 4;
    await evalNow(sid, `(async () => { window.scrollTo(Math.max(0, ${Math.round(sx)}), Math.max(0, ${Math.round(sy)}));
    await new Promise(r => setTimeout(r, 40)); })()`).catch(() => {});
    const off1 = (await evalNow(sid, '({x: scrollX, y: scrollY})').catch(() => null)) || {};
    const s1 = { x: Math.round(num(off1.x)), y: Math.round(num(off1.y)) };
    let x = Math.round(num(c.x) - s1.x), y = Math.round(num(c.y) - s1.y);
    let w = Math.max(1, Math.round(num(c.width))), h = Math.max(1, Math.round(num(c.height)));
    // clamp hard to the viewport: Firefox rejects clips that run past the edge
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    w = Math.min(w, vw - x); h = Math.min(h, vh - y);
    let r = null;
    if (w > 1 && h > 1) {
      const base = { context: sid, clip: { type: 'viewport', x, y, width: w, height: h } };
      // try with the caller's zoom first; some Firefox builds reject `scale`
      r = await cmd('browsingContext.captureScreenshot', { ...base, scale: c.scale || 1 }).catch(() => null);
      if (!r || !r.data) r = await cmd('browsingContext.captureScreenshot', base).catch(() => null);
    }
    if (!r || !r.data) {
      // last resort while still scrolled into place: one full viewport capture,
      // cropped to the clip rectangle in JS by the caller — correct output, and
      // never the squeezed whole-page "image" of the old fallback
      const full = await cmd('browsingContext.captureScreenshot', { context: sid }).catch(() => null);
      if (full && full.data) r = { data: full.data, crop: { x: Math.max(0, x), y: Math.max(0, y), width: Math.max(1, w), height: Math.max(1, h) } };
    }
    await evalNow(sid, `window.scrollTo(${s0.x}, ${s0.y})`).catch(() => {});
    return r && r.data ? r : {};
  }

  // WebTUI-style theme: preload script for every new document + apply to the open one
  async function themeSet(t, on) {
    if (!t.cdp || t.cdp.proc !== proc) return;
    const sid = t.cdp.sid;
    try { if (t.cdp.themeScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: t.cdp.themeScript }, sid); } catch {}
    t.cdp.themeScript = 0;
    try { if (on) t.cdp.themeScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: TUI_THEME }, sid)).identifier; } catch {}
    js(t, on ? TUI_THEME : TUI_OFF).catch(() => {});
  }

  async function session(t) {
    await start();
    if (t.cdp?.proc === proc) return t.cdp.sid;
    // private tabs get their own browser context: separate cookies, wiped on close
    const ctx = t.priv ? (await send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId : undefined;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    // keep target=_blank and popups inside the same tab
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "addEventListener('click', e => { const a = e.target.closest?.('a[target=_blank]'); if (a) a.target = '_self'; }, true); window.open = u => { if (u) location.href = u; return null; };" }, sessionId);
    const { userAgent } = await send('Browser.getVersion');
    await send('Network.setUserAgentOverride', { userAgent: userAgent.replace('Headless', '') }, sessionId);
    t.cdp = { proc, sid: sessionId, targetId, ctx };
    if (cfg.tui && visual) await themeSet(t, true).catch(() => {});
    // ad blocker: block ad/tracker requests + hide ad elements in every new document
    if (cfg.adblock && !siteExempt(t.hist?.[t.pos]?.url)) {
      try {
        await send('Network.enable', {}, sessionId);
        await send('Network.setBlockedURLs', { urls: adPatterns() }, sessionId);
        t.cdp.adScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: AD_COSMETIC }, sessionId)).identifier;
      } catch {}
    }
    return sessionId;
  }
  async function js(t, expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, t.cdp.sid);
    if (r.exceptionDetails) throw new Error('Page script error');
    return r.result.value;
  }
  // evaluate on a tab, creating the engine session on demand (used by devtools)
  async function evalJS(t, expression) {
    if (!t.cdp || t.cdp.proc !== proc) await session(t);
    return js(t, expression);
  }
  // wait until loaded and the DOM stops growing
  async function settle(t) {
    let last = -1;
    await sleep(300);
    for (let i = 0; i < 30; i++) {
      const n = await js(t, 'document.readyState === "complete" ? document.body?.innerHTML.length || 0 : -1').catch(() => -1);
      if (n >= 0 && n === last) return;
      last = n;
      await sleep(300);
    }
  }

  // runs inside the page: DOM + computed CSS -> styled text
  function snapshot(cols, cw, ch, boxes) {
    const items = [], frags = [], pics = [];
    window.__it = [];
    const clean = s => String(s).replace(/[\x00-\x1F\x7F-\x9F\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/gu, ' ').replace(/\s+/g, ' ').trim();
    const label = el => clean(el.getAttribute('aria-label') || el.title || el.getAttribute('alt') || el.querySelector('[aria-label],[title],img[alt]')?.getAttribute('alt') || el.querySelector('[aria-label]')?.getAttribute('aria-label') || '').slice(0, 40);

    // make every character exactly one terminal cell, so the browser's own layout fits the grid
    const probe = document.createElement('span'), fs = cw / 0.6;
    probe.textContent = 'M'.repeat(100);
    probe.style.cssText = `position:absolute;white-space:pre;font:${fs}px monospace`;
    document.body.append(probe);
    const spacing = cw - probe.getBoundingClientRect().width / 100;
    probe.remove();
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`*,*::before,*::after{font:${fs}px/${ch}px monospace!important;letter-spacing:${spacing}px!important;word-spacing:0!important}
    a[data-n]::after,summary[data-n]::after,[role=button][data-n]::after,[onclick][data-n]::after{content:" (" attr(data-n) ")"!important}
    button[data-n]::before{content:"[ "!important} button[data-n]::after{content:" ] (" attr(data-n) ")"!important}`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

    const seen = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const media = el => /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(el.tagName);
    const marked = [];
    // WebTUI text view: big page sections get a titled box; padding keeps the frame off the text
    const BOX = [];
    let bsheet = null;
    if (boxes) {
      for (const e of document.querySelectorAll('header,nav,aside,main,footer,section,article,[role=navigation],[role=main],[role=banner],[role=complementary],[role=contentinfo],[role=search],[role=region]')) {
        if (BOX.length >= 40 || !seen(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < cw * 20 || r.height < ch * 3) continue;
        e.setAttribute('data-itb', e.getAttribute('aria-label') || e.getAttribute('role') || e.tagName.toLowerCase());
        BOX.push(e);
      }
      bsheet = new CSSStyleSheet();
      bsheet.replaceSync(`[data-itb]{padding:${ch}px ${cw * 2}px!important}`);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, bsheet];
    }
    for (const el of document.querySelectorAll('a[href],button,summary,[role=button],[onclick],input,textarea,select,img,video,canvas,iframe,audio')) {
      const r = el.getBoundingClientRect(), tag = el.tagName;
      if (tag !== 'AUDIO' && (!seen(el) || r.width < 2 || r.height < 2 || el.type === 'hidden')) continue;
      if (media(el) && (r.width < 48 || r.height < 32)) continue;
      const field = /^(INPUT|TEXTAREA|SELECT)$/.test(tag), link = tag === 'A';
      if (!field && !media(el) && tag !== 'AUDIO' && !clean(el.innerText) && !label(el) && !el.querySelector('img,video,canvas')) continue;
      const toggle = field && /^(checkbox|radio|submit|button|reset|image)$/.test(el.type);
      const url = link && /^https?:/.test(el.href) ? el.href : null;
      const audio = tag === 'AUDIO' || url && /\.(mp3|ogg|oga|wav|flac|m4a|aac|opus)(\?|$)/i.test(url);
      const kind = audio ? 'audio' : media(el) ? 'media' : field && !toggle ? 'input' : 'click';
      window.__it.push(el);
      items.push({ kind, url, video: tag === 'VIDEO', secret: el.type === 'password', label: url || label(el) || el.name || tag.toLowerCase() });
      el.setAttribute('data-n', items.length);
      marked.push(el);
    }

    const add = (x, y, text) => {
      if (text && x + scrollX > -cw && x < innerWidth) frags.push({ x: Math.max(0, x + scrollX), y: y + scrollY, text });
    };
    const range = document.createRange();
    const text = (node, upper) => {
      const re = /\S+/g;
      let m, run;
      const flush = () => run && add(run.left, run.mid, run.text);
      while ((m = re.exec(node.nodeValue))) {
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const r = range.getBoundingClientRect(), word = clean(upper ? m[0].toUpperCase() : m[0]);
        if (!r.width || !word) continue;
        const mid = r.top + r.height / 2;
        if (run && Math.abs(mid - run.mid) < ch / 2 && r.left >= run.right - 1 && r.left - run.right < cw * 1.5) { run.text += ' ' + word; run.right = r.right; }
        else { flush(); run = { left: r.left, right: r.right, mid, text: word }; }
      }
      flush();
    };
    const walk = el => {
      const s = getComputedStyle(el), tag = el.tagName.toUpperCase(), r = el.getBoundingClientRect(), n = el.getAttribute('data-n');
      if (tag === 'AUDIO') return add(r.left, frags.length ? frags[frags.length - 1].y - scrollY + ch : ch, `\u266A ${items[n - 1]?.label || 'audio'} (${n})`);
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/.test(tag) || s.display === 'none' || s.opacity === '0') return;
      if (s.position === 'absolute' && s.clip !== 'auto') return;
      const shown = s.visibility !== 'hidden';
      if (media(el)) {
        if (!n) return;
        if (tag === 'IMG' && pics.length < 24) {
          const w = Math.max(2, Math.min(cols, Math.round(r.width / cw))), h = Math.max(1, Math.min(30, Math.round(r.height / ch)));
          const mark = String.fromCharCode(0xE100 + pics.length);
          pics.push({ el, cols: w, rows: h });
          for (let i = 0; i < h; i++) add(r.left, r.top + (i + 0.5) * ch, mark.repeat(w) + (i === h - 1 && !el.closest('a[href],button') ? ` (${n})` : ''));
          return;
        }
        const w = Math.max(12, Math.min(cols, Math.round(r.width / cw))), h = Math.min(30, Math.round(r.height / ch));
        const name = `${tag === 'VIDEO' ? '\u25B6 video' : tag === 'IMG' ? 'image' : tag.toLowerCase()} (${n}) ${label(el)}`.slice(0, w - 2);
        if (h < 3) return add(r.left, r.top + ch / 2, `[${name}]`);
        for (let i = 0; i < h; i++) {
          const mid = i === (h >> 1) ? name : '';
          const pad = Math.floor((w - 2 - mid.length) / 2);
          add(r.left, r.top + (i + 0.5) * ch, i === 0 ? '\u250C' + '\u2500'.repeat(w - 2) + '\u2510' : i === h - 1 ? '\u2514' + '\u2500'.repeat(w - 2) + '\u2518'
          : '\u2502' + ' '.repeat(pad) + mid + ' '.repeat(w - 2 - pad - mid.length) + '\u2502');
        }
        return;
      }
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) {
        if (!n) return;
        const y = r.top + Math.min(r.height, ch * 2) / 2;
        if (/^(checkbox|radio)$/.test(el.type)) return add(r.left, y, `[${el.checked ? 'x' : ' '}](${n})`);
        if (/^(submit|button|reset|image)$/.test(el.type)) return add(r.left, y, `[ ${clean(el.value) || el.type} ] (${n})`);
        const value = el.type === 'password' ? '*'.repeat(el.value.length) : clean(el.value || el.placeholder || el.getAttribute('aria-label') || el.name);
        const room = Math.max(6, Math.round(r.width / cw) - 2 - n.length - 2);
        return add(r.left, y, `[${value.slice(0, room).padEnd(room, '_')}](${n})`);
      }
      if (tag === 'HR') return add(r.left, r.top, '\u2500'.repeat(Math.max(1, Math.round(r.width / cw))));
      const start = frags.length;
      const kids = el.shadowRoot ? el.shadowRoot.childNodes : tag === 'SLOT' && el.assignedNodes().length ? el.assignedNodes() : el.childNodes;
      for (const k of kids) {
        if (k.nodeType === 1) walk(k);
        else if (k.nodeType === 3 && shown) text(k, s.textTransform === 'uppercase');
      }
      if (tag === 'LI' && s.listStyleType !== 'none' && frags.length > start) add(frags[start].x - scrollX - cw * 2, frags[start].y - scrollY, '\u2022');
      if (!n || !shown) return;
      if (frags.length === start) add(r.left, r.top + r.height / 2, label(el));
      if (frags.length === start) return;
      const first = frags[start], last = frags[frags.length - 1];
      if (tag === 'A') for (const f of frags.slice(start)) f.text = '\uE000' + f.text + '\uE001';
      if (tag === 'BUTTON') { first.text = '[ ' + first.text; last.text += ' ]'; }
      last.text += ` (${n})`;
    };
    walk(document.body);
    const VB = new Map(), HB = [], taken = [];   // vertical bars (overlay, safe margin cols) + standalone border/title rows
    const setVB = (r, c, ch) => { let a = VB.get(r); if (!a) VB.set(r, a = Array(cols + 2).fill(' ')); if (c >= 0 && c < a.length && a[c] === ' ') a[c] = ch; };
    for (const e of BOX) {
      const r = e.getBoundingClientRect();
      const x0 = Math.max(0, Math.round((r.left + scrollX) / cw)), x1 = Math.min(cols - 1, Math.round((r.right + scrollX) / cw) - 1);
      const y0 = Math.max(0, Math.round((r.top + scrollY) / ch)), y1 = Math.round((r.bottom + scrollY) / ch) - 1, w = x1 - x0 + 1;
      if (w < 12 || y1 - y0 < 2 || y1 - y0 > 300) continue;
      if (taken.some(t => Math.abs(t[0] - x0) < 4 && Math.abs(t[1] - x1) < 4 && Math.abs(t[2] - y0) < 4 && Math.abs(t[3] - y1) < 4)) continue;   // nested twin of a box already drawn
      if (!frags.some(f => f.x >= x0 * cw && f.x < (x1 + 1) * cw && f.y >= y0 * ch && f.y < (y1 + 1) * ch)) continue;   // empty section: no frame
      taken.push([x0, x1, y0, y1]);
      const title = '\u2500 ' + e.getAttribute('data-itb').replace(/[^\w .-]/g, '').toUpperCase().slice(0, w - 8) + ' ';
      // top/bottom borders are their own rows (never merged into real text), so two boxes'
      // titles landing on the same pixel row can never eat each other's letters
      HB.push({ k: y0 - 0.4, x0, w, text: '\u250C\u2500' + title + '\u2500'.repeat(Math.max(0, w - 3 - title.length)) + '\u2510' });
      HB.push({ k: y1 + 0.4, x0, w, text: '\u2514' + '\u2500'.repeat(w - 2) + '\u2518' });
      for (let y = y0 + 1; y < y1; y++) { setVB(y, x0, '\u2502'); setVB(y, x1, '\u2502'); }   // sits in the box's own padding margin
    }
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(x => x !== sheet && x !== bsheet);
    BOX.forEach(el => el.removeAttribute('data-itb'));
    marked.forEach(el => el.removeAttribute('data-n'));

    // fragment position in px -> row and column
    const len = t => [...t.replace(/[\uE000\uE001]/g, '')].reduce((a, c) => a + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/.test(c) ? 2 : 1), 0);
    frags.sort((a, b) => a.y - b.y || a.x - b.x);
    const byRow = new Map();
    for (const f of frags) {
      const k = Math.max(0, Math.round(f.y / ch - 0.5));
      if (!byRow.has(k)) byRow.set(k, []);
      byRow.get(k).push(f);
    }
    // vertical bars only replace blanks, so they never cover or shift real text
    const MK = /[\uE000-\uE003\u{F0000}-\u{FFFFD}]/u;
    const overlayVB = (line, vb) => {
      const cs = [];
      let pre = '';
      for (const ch of line) {
        if (MK.test(ch)) {
          // end markers close the previous cell, so padding added after a link can never extend its underline
          if ((ch === '\uE001' || ch === '\uE003') && cs.length) cs[cs.length - 1] += ch;
          else pre += ch;
          continue;
        }
        cs.push(pre + ch); pre = '';
        if (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/.test(ch)) cs.push('');
      }
      for (let c = 0; c < vb.length; c++) {
        if (vb[c] === ' ') continue;
        while (cs.length < c) cs.push(' ');
        if (cs.length === c) cs.push(vb[c]);
        else if (cs[c] !== '' && cs[c].replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '') === ' ') cs[c] = cs[c].replace(' ', () => vb[c]);
      }
      return cs.join('') + pre;
    };
    const entries = [];
    for (const [k, list] of byRow) {
      let line = '', n = 0;
      for (const f of list.sort((a, b) => a.x - b.x)) {
        let col = Math.round(f.x / cw);
        if (col < n) col = n + 1;
        line += ' '.repeat(col - n) + f.text;
        n = col + len(f.text);
      }
      entries.push({ k, text: line });
    }
    // border rows are their own lines; boxes whose top or bottom share a row share one line when they do not overlap
    const hbRows = [];
    for (const h of HB) {
      let row = hbRows.find(r => r.k === h.k && r.parts.every(p => h.x0 >= p.x0 + p.w || h.x0 + h.w <= p.x0));
      if (!row) hbRows.push(row = { k: h.k, parts: [] });
      row.parts.push(h);
    }
    for (const r of hbRows) {
      let line = '', n = 0;
      for (const p of r.parts.sort((a, b) => a.x0 - b.x0)) { line += ' '.repeat(Math.max(0, p.x0 - n)) + p.text; n = Math.max(n, p.x0) + p.w; }
      entries.push({ k: r.k, text: line });
    }
    entries.sort((a, b) => a.k - b.k);
    // side bars go on every line a box spans, blank lines and border lines included
    const bars = (text, r) => VB.has(r) ? overlayVB(text, VB.get(r)) : text;
    const out = [];
    let prev = -1;
    for (const e of entries) {
      const r = Math.round(e.k);
      for (let i = 1; i <= Math.min(r - prev - 1, 4); i++) out.push(bars('', prev + i));
      prev = r;
      out.push(bars(e.text, r));
    }
    const shots = pics.map(p => { const r = p.el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height, cols: p.cols, rows: p.rows }; });
    return { title: clean(document.title), url: location.href, text: out.join('\n').replace(/^\n+/, ''), items, table: [], media: shots };
  }

  // full PNG support for terminal art: gray / RGB / palette (+tRNS) / alpha,
  // 8- and 16-bit depth; alpha is composited over black
  function png(buf) {
    let pos = 8, w = 0, h = 0, depth = 8, ct = 0, pal = null, trns = null;
    const idat = [];
    while (pos + 8 < buf.length) {
      const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), d = buf.subarray(pos + 8, pos + 8 + len);
      if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ct = d[9]; }
      else if (type === 'PLTE') pal = Buffer.from(d);
      else if (type === 'tRNS') trns = Buffer.from(d);
      else if (type === 'IDAT') idat.push(d);
      pos += len + 12;
    }
    const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct] || 1;
    if (!w || !h || !idat.length) return { w: 1, h: 1, ch: 1, px: Buffer.alloc(1) };
    const raw = require('zlib').inflateSync(Buffer.concat(idat));
    const row = Math.max(1, Math.ceil(w * bpp * depth / 8));
    const px = Buffer.alloc(row * h);
    for (let y = 0, i = 0; y < h; y++) {
      const f = raw[i++];
      for (let x = 0; x < row; x++, i++) {
        const o = y * row + x, a = x >= bpp ? px[o - bpp] : 0, b = y ? px[o - row] : 0, c = x >= bpp && y ? px[o - row - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        px[o] = (raw[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
      }
    }
    const sample = (y, x) => {
      if (depth === 8) { const o = y * row + x * bpp; return Array.from({ length: bpp }, (_, c) => px[o + c]); }
      if (depth === 16) { const o = y * row + x * bpp * 2; return Array.from({ length: bpp }, (_, c) => px[o + c * 2]); }
      const bit = y * row * 8 + x * depth, v = (px[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
      return [ct === 3 ? v : Math.round(v * 255 / ((1 << depth) - 1))];
    };
    const outCh = ct === 2 || ct === 3 || ct === 6 ? 3 : 1;
    const outp = Buffer.alloc(w * h * outCh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const s = sample(y, x), o = y * w * outCh + x * outCh;
      if (ct === 0) outp[o] = s[0];
      else if (ct === 2) { outp[o] = s[0]; outp[o + 1] = s[1]; outp[o + 2] = s[2]; }
      else if (ct === 3) {
        if (!pal || s[0] * 3 + 2 >= pal.length) continue;
        let r = pal[s[0] * 3], g = pal[s[0] * 3 + 1], b = pal[s[0] * 3 + 2];
        if (trns && trns[s[0]] !== undefined) { const al = trns[s[0]] / 255; r = Math.round(r * al); g = Math.round(g * al); b = Math.round(b * al); }
        outp[o] = r; outp[o + 1] = g; outp[o + 2] = b;
      }
      else if (ct === 4) outp[o] = Math.round(s[0] * s[1] / 255);
      else if (ct === 6) { const al = s[3] / 255; outp[o] = Math.round(s[0] * al); outp[o + 1] = Math.round(s[1] * al); outp[o + 2] = Math.round(s[2] * al); }
    }
    return { w, h, ch: outCh, px: outp };
  }
  const style = code => {
    const full = `\x1b[${code}m`;
    let i = styles.indexOf(full);
    if (i < 0) i = styles.push(full) - 1;
    return String.fromCodePoint(0xF0000 + i);
  };
  // crop a decoded PNG to a viewport rect (fallback path: full capture + crop)
  function cropImg(img, c) {
    const x = Math.max(0, Math.min(c.x | 0, img.w - 1)), y = Math.max(0, Math.min(c.y | 0, img.h - 1));
    const w = Math.max(1, Math.min(c.width | 0, img.w - x)), h = Math.max(1, Math.min(c.height | 0, img.h - y));
    const px = Buffer.alloc(w * h * img.ch);
    for (let yy = 0; yy < h; yy++) {
      const src = ((y + yy) * img.w + x) * img.ch;
      img.px.copy(px, yy * w * img.ch, src, Math.min(src + w * img.ch, img.px.length));
    }
    return { w, h, ch: img.ch, px };
  }
  async function shot(t, m, maxW, maxH, enlarge) {
    const mx = Number(m.x) || 0, my = Number(m.y) || 0;
    const mw = Number(m.w) > 0 ? m.w : 320, mh = Number(m.h) > 0 ? m.h : 160;
    let w = Math.max(1, Math.min(maxW || 80, enlarge ? (maxW || 80) : Math.round(mw / 8)));
    let h = Math.max(1, Math.round(mh / mw * w / 2));
    if (h > (maxH || 30)) { h = maxH || 30; w = Math.max(1, Math.min(maxW || 80, Math.round(h * 2 * mw / mh))); }
    if (m.cols && !enlarge) { w = m.cols; h = m.rows; }
    const blank = () => Array.from({ length: Math.max(1, h) }, () => ' '.repeat(Math.max(1, w)));
    await send('Page.bringToFront', {}, t.cdp.sid);
    // capture at up to 2x the target pixel density so the block average below
    // has real data to work with instead of point-sampling one noisy pixel
    const scale = Math.min(1, Math.max(w / mw, (2 * w) / mw));
    let r = null;
    try {
      r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
        clip: { x: mx, y: my, width: mw, height: mh, scale } }, t.cdp.sid);
    } catch {}
    if (!r || !r.data) return blank();   // never crash the page load on a failed capture
    let img;
    try {
      img = png(Buffer.from(r.data, 'base64'));
      if (r.crop) img = cropImg(img, r.crop);
    } catch { return blank(); }
    if (img.w < 2 || img.h < 2) return blank();
    const at = (x, y) => {   // average the pixel block that maps to this half-cell
      const x0 = Math.floor(x * img.w / w), x1 = Math.min(img.w, Math.max(x0 + 1, Math.ceil((x + 1) * img.w / w)));
      const y0 = Math.floor(y * img.h / (h * 2)), y1 = Math.min(img.h, Math.max(y0 + 1, Math.ceil((y + 1) * img.h / (h * 2))));
      const sx = Math.max(1, Math.floor((x1 - x0) / 4)), sy = Math.max(1, Math.floor((y1 - y0) / 4));
      let rr = 0, gg = 0, bb = 0, n = 0;
      for (let yy = y0; yy < y1; yy += sy) for (let xx = x0; xx < x1; xx += sx) {
        const o = (yy * img.w + xx) * img.ch;
        rr += img.px[o]; gg += img.ch === 1 ? img.px[o] : img.px[o + 1]; bb += img.ch === 1 ? img.px[o] : img.px[o + 2]; n++;
      }
      return n ? [rr / n | 0, gg / n | 0, bb / n | 0] : [0, 0, 0];
    };
    const lum = v => Math.round(0.299 * v[0] + 0.587 * v[1] + 0.114 * v[2]);
    const gq = v => Math.round(v / 11) * 11, cq = v => Math.round(v / 17) * 17;
    return Array.from({ length: h }, (_, y) => {
      let line = '\uE001', last = '';
      for (let x = 0; x < w; x++) {
        const a = at(x, y * 2), b = at(x, y * 2 + 1);
        // monochrome mode keeps the grayscale art; color mode uses true RGB halves
        const code = mono
        ? `38;2;${gq(lum(a))};${gq(lum(a))};${gq(lum(a))};48;2;${gq(lum(b))};${gq(lum(b))};${gq(lum(b))}`
        : `38;2;${cq(a[0])};${cq(a[1])};${cq(a[2])};48;2;${cq(b[0])};${cq(b[1])};${cq(b[2])}`;
        if (code !== last) line += style(last = code);
        line += '\u2580';
      }
      return line + style('0');
    });
  }
  async function frame(t, i, maxW, maxH) {
    const m = await js(t, `{ const e = window.__it[${i}];
    if (e.tagName === 'VIDEO') { e.muted = false; e.play().catch(() => {}); }
    const r = e.getBoundingClientRect(); ({ x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height }); }`);
    const art = await shot(t, m, maxW, maxH, true);
    const meta = await js(t, `{ const e = window.__it[${i}];
    (e.tagName === 'VIDEO' || e.tagName === 'AUDIO') ? { t: e.currentTime || 0, dur: e.duration || 0, playing: !e.paused, vol: e.volume, muted: e.muted } : null }`).catch(() => null);
    return { art, meta };
  }
  async function read(t, cols) {
    // lay the page out like a browser window the size of this terminal (at least 800px wide)
    // (a split pane passes its own width so the layout matches the pane)
    const grid = Math.max(40, (cols || process.stdout.columns || 80) - 2);
    const cw = Math.max(cell.w, 800 / grid), ch = cw * cell.h / cell.w;
    await send('Emulation.setDeviceMetricsOverride', { width: Math.round(grid * cw), height: Math.round(Math.max(10, (process.stdout.rows || 24) - 4) * ch), deviceScaleFactor: 1, mobile: false }, t.cdp.sid);
    t.view = null;
    await sleep(250);
    const s = await js(t, `(${snapshot})(${grid}, ${cw}, ${ch}, ${cfg.tui !== false})`);
    const remap = s.table.map(style);
    let text = s.text.replace(/[\u{F0000}-\u{FFFFD}]/gu, c => remap[c.codePointAt(0) - 0xF0000]);
    // draw each picture into the space reserved for it
    for (const [i, m] of s.media.entries()) {
      const art = await shot(t, m, m.cols, m.rows).catch(() => []);
      let row = 0;
      text = text.replace(new RegExp(String.fromCharCode(0xE100 + i) + '+', 'g'), run => art[row++] ?? ' '.repeat(run.length));
    }
    t.live = ++gen;
    return { url: s.url, title: s.title || s.url, text, items: s.items, links: s.items.map(i => i.url || i.label),
      web: true, gen, ok: true, scroll: 0 };
  }
  async function open(t, url, cols) {
    await session(t);
    const r = await send('Page.navigate', { url }, t.cdp.sid);
    if (r.errorText) throw new Error(r.errorText);
    await settle(t);
    // load lazy images
    await js(t, `(async () => {
      document.querySelectorAll('img[loading=lazy]').forEach(i => i.loading = 'eager');
      for (let y = 0; y < Math.min(document.body?.scrollHeight || 0, 8000); y += 800) { scrollTo(0, y); await new Promise(r => setTimeout(r, 80)); }
      scrollTo(0, 0);
    })()`).catch(() => {});
    await settle(t);
    // wait for video frames, then stay quiet until the user presses play
    await js(t, `(async () => {
      for (let i = 0; i < 20 && [...document.querySelectorAll('video')].some(v => v.currentSrc && v.readyState < 2); i++) await new Promise(r => setTimeout(r, 150));
      document.querySelectorAll('video,audio').forEach(m => m.pause());
    })()`).catch(() => {});
    return read(t, cols);
  }
  // play/pause one item, or (no index) everything on the page
  async function toggle(t, i) {
    return js(t, `(async () => {
      const all = window.__au ||= [];
      let list;
      if (${i ?? -1} >= 0) {
        let e = window.__it[${i ?? -1}];
        if (e.tagName === 'A') { e = e.__a ||= new Audio(e.href); if (!all.includes(e)) all.push(e); }
        list = [e];
      } else list = [...document.querySelectorAll('video,audio'), ...all];
      if (!list.length) return 'No audio or video on this page';
      if (list.some(m => !m.paused)) { list.forEach(m => m.pause()); return 'Paused'; }
      const m = list.find(m => m.currentSrc || m.src) || list[0];
      m.muted = false; m.volume = 1;
      try { await m.play(); return 'Playing (m = pause)'; } catch (e) { return 'Cannot play: ' + e.name; }
    })()`);
  }
  const pause = t => js(t, `document.querySelectorAll('video,audio').forEach(m => m.pause())`).catch(() => {});
  async function activate(t, i, cols) {
    await js(t, `{ const e = window.__it[${i}]; e.removeAttribute('target'); e.click(); }`);
    await settle(t);
    return read(t, cols);
  }
  async function fill(t, i, value, cols) {
    const v = JSON.stringify(value);
    const isSelect = await js(t, `{ const e = window.__it[${i}]; e.focus();
    if (e.tagName === 'SELECT') {
      const o = [...e.options].find(o => o.text.toLowerCase().includes(${v}.toLowerCase()));
      if (o) { e.value = o.value; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); }
    } else e.select?.();
    e.tagName === 'SELECT'; }`);
      if (!isSelect) {
        const sid = t.cdp.sid;
        await send('Input.insertText', { text: value }, sid);
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }, sid);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, sid);
      }
      await settle(t);
      return read(t, cols);
  }
  // flip ad blocking for a live target (toggle key / settings page)
  async function adblockSet(t, on) {
    if (ENGINE === 'firefox') await setIntercept();
    if (!t.cdp || t.cdp.proc !== proc) return;
    const sid = t.cdp.sid;
    try {
      await send('Network.enable', {}, sid);
      await send('Network.setBlockedURLs', { urls: on ? adPatterns() : [] }, sid);
    } catch {}
    try {
      if (t.cdp.adScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: t.cdp.adScript }, sid);
      t.cdp.adScript = 0;
      if (on) t.cdp.adScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: AD_COSMETIC }, sid)).identifier;
    } catch {}
    js(t, on ? AD_COSMETIC : AD_UNCOSMETIC).catch(() => {});
  }
  function close(t) {
    if (proc && t.cdp?.proc === proc) {
      send('Target.closeTarget', { targetId: t.cdp.targetId }).catch(() => {});
      if (t.cdp.ctx) send('Target.disposeBrowserContext', { browserContextId: t.cdp.ctx }).catch(() => {});
    }
  }
  const kill = () => { try { wsClose?.(); } catch {}; proc?.kill(); };

  const cdp = async (t, method, params) => send(method, params, await session(t));
  async function load(t, url) {
    const r = await send('Page.navigate', { url }, await session(t));
    if (r.errorText) throw new Error(r.errorText);
  }
  return { available: !!ENGINE, engineName: ENGINE === 'firefox' ? 'Firefox' : ENGINE ? 'Chromium' : '', js, evalJS, cdp, load, styles, toggle, pause, frame, open, read, activate, fill, close, kill, adblock: adblockSet, theme: themeSet, adCount: () => adHits, downloadHook: f => dlHook = f, logs, netLog };
})();

const DIR = path.join(os.homedir(), '.intaanetto');
const UA = 'Intaanetto/1.0';
const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=',
  google: 'https://www.google.com/search?q=',
  bing: 'https://www.bing.com/search?q=',
  brave: 'https://search.brave.com/search?q=',
  startpage: 'https://www.startpage.com/sp/search?query=',
  mojeek: 'https://www.mojeek.com/search?q=',
};
const BANGS = { yt: 'https://www.youtube.com/results?search_query=', gh: 'https://github.com/search?q=',
  w: 'https://en.wikipedia.org/w/index.php?search=', so: 'https://stackoverflow.com/search?q=',
  mdn: 'https://developer.mozilla.org/en-US/search?q=', aw: 'https://wiki.archlinux.org/index.php?search=',
  dd: ENGINES.duckduckgo, g: ENGINES.google, b: ENGINES.bing };
  function searchURL(q) {
    const m = String(q).match(/^(\w+)\s+(.+)$/);
    if (m && BANGS[m[1].toLowerCase()]) return BANGS[m[1].toLowerCase()] + encodeURIComponent(m[2]);
    const eng = String(cfg.search?.engine || 'duckduckgo').toLowerCase();
    if (eng === 'custom' && cfg.search?.custom) {
      const tpl = String(cfg.search.custom);
      return tpl.includes('%s') ? tpl.replace('%s', encodeURIComponent(q)) : tpl + encodeURIComponent(q);
    }
    return (ENGINES[eng] || ENGINES.duckduckgo) + encodeURIComponent(q);
  }
  const out = process.stdout;
  try { fs.rmSync(path.join(DIR, 'index.json'), { force: true }); } catch {}   // local index feature removed

  /* ---------------- ad blocker ---------------- */
  let adsBlocked = 0;   // this session: ad links and ad images filtered in text mode

  const AD_HOSTS = ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "google-analytics.com", "googletagmanager.com", "adnxs.com", "adsrvr.org", "adroll.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "mgid.com", "revcontent.com", "zedo.com", "adform.net", "casalemedia.com", "pubmatic.com", "rubiconproject.com", "openx.net", "smartadserver.com", "teads.tv", "yieldmo.com", "bidswitch.net", "sharethrough.com", "sonobi.com", "gumgum.com", "media.net", "amazon-adsystem.com", "moatads.com", "adsafeprotected.com", "doubleverify.com", "demdex.net", "agkn.com", "rlcdn.com", "scorecardresearch.com", "quantserve.com", "hotjar.com", "mixpanel.com", "amplitude.com", "mouseflow.com", "fullstory.com", "clarity.ms", "luckyorange.com", "crazyegg.com", "bat.bing.com", "ads.yahoo.com", "advertising.com", "static.ads-twitter.com", "analytics.twitter.com", "ads.linkedin.com", "ads.reddit.com", "ads.tiktok.com", "an.facebook.com", "ct.pinterest.com", "ads.snapchat.com", "popads.net", "popcash.net", "hilltopads.net", "adsterra.com", "clickadu.com", "exoclick.com", "exosrv.com", "realsrv.com", "juicyads.com", "trafficjunky.net", "inmobi.com"];
  const hostOf = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
  // host-based check only: path patterns like /sponsors/, /banner/ or /affiliate/ also
  // match legitimate pages (github.com/sponsors/...), so they are never blocked here
  function isAdHost(u) {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return AD_HOSTS.some(d => h === d || h.endsWith('.' + d));
    } catch { return false; }
  }
  // per-site whitelist: :adblock off situs.com adds the host to cfg.exceptions
  function siteExempt(u) {
    const h = hostOf(u);
    return !!h && (cfg.exceptions || []).some(d => h === d || h.endsWith('.' + d));
  }
  function adsBlockedOn(u) { return cfg.adblock && !siteExempt(u); }
  const AD_TRACK = new Set(['gclid', 'gclsrc', 'dclid', 'wbraid', 'gbraid', 'fbclid', 'msclkid', 'yclid', 'twclid',
                           'ttclid', 'li_fat_id', 'mc_cid', 'mc_eid', 'igshid', 'ref_src', 'ref_url', 'spm', 'scm', 'si', 'vd_source', '_ga', '_gl']);
  const stripTrack = u => {
    try {
      const x = new URL(u);
      const keep = [...x.searchParams].filter(([k]) => !AD_TRACK.has(k.toLowerCase()) && !/^utm_/i.test(k));
      x.search = '';
      for (const [k, v] of keep) x.searchParams.append(k, v);
      return x.href;
    } catch { return u; }
  };
  // patterns handed to Chromium's Network.setBlockedURLs in the web view
  const adPatterns = () => AD_HOSTS.flatMap(d => [`*://*.${d}/*`, `*://${d}/*`, `*://*.${d}:*/*`, `*://${d}:*/*`]).concat(['*pagead/*']);
  // cosmetic hiding for the web view: runs in every new document while the blocker is on
  const AD_COSMETIC = `(function(){
    var H = ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "google-analytics.com", "googletagmanager.com", "adnxs.com", "adsrvr.org", "adroll.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "mgid.com", "revcontent.com", "zedo.com", "adform.net", "casalemedia.com", "pubmatic.com", "rubiconproject.com", "openx.net", "smartadserver.com", "teads.tv", "yieldmo.com", "bidswitch.net", "sharethrough.com", "sonobi.com", "gumgum.com", "media.net", "amazon-adsystem.com", "moatads.com", "adsafeprotected.com", "doubleverify.com", "demdex.net", "agkn.com", "rlcdn.com", "scorecardresearch.com", "quantserve.com", "hotjar.com", "mixpanel.com", "amplitude.com", "mouseflow.com", "fullstory.com", "clarity.ms", "luckyorange.com", "crazyegg.com", "bat.bing.com", "ads.yahoo.com", "advertising.com", "static.ads-twitter.com", "analytics.twitter.com", "ads.linkedin.com", "ads.reddit.com", "ads.tiktok.com", "an.facebook.com", "ct.pinterest.com", "ads.snapchat.com", "popads.net", "popcash.net", "hilltopads.net", "adsterra.com", "clickadu.com", "exoclick.com", "exosrv.com", "realsrv.com", "juicyads.com", "trafficjunky.net", "inmobi.com"];
    document.documentElement.setAttribute('data-it-adb', '1');
    function adHost(u) { try { var h = new URL(u, location.href).hostname; for (var i = 0; i < H.length; i++) { var d = H[i]; if (h === d || h.endsWith('.' + d)) return true; } } catch (e) {} return false; }
    function scan() {
      if (document.documentElement.getAttribute('data-it-adb') !== '1' || !document.body) return;
      if (!document.getElementById('it-adb')) { var s = document.createElement('style'); s.id = 'it-adb'; s.textContent = '[data-it-ad]{display:none!important}'; (document.head || document.documentElement).appendChild(s); }
      document.querySelectorAll('iframe,img,video,source,a,embed').forEach(function(e) {
        var u = e.currentSrc || e.getAttribute('src') || e.getAttribute('href') || '';
        if (u && adHost(u)) e.setAttribute('data-it-ad', 'y');
      });
        document.querySelectorAll('ins.adsbygoogle,[id^="google_ads"],[id^="div-gpt-ad"],[id^="google_dart"],[id^="taboola-"],[class*="OUTBRAIN"],[class*="ad-banner"],[aria-label="Advertisement"]').forEach(function(e) { e.setAttribute('data-it-ad', 'y'); });
        overlays();
    }
    // cookie banners + popups: hide big fixed overlays that cover the text,
    // and click a reject/close button once if there is one
    function overlays() {
      document.querySelectorAll('[id*="cookie" i],[class*="cookie" i],[id*="onetrust" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[class*="overlay" i],[class*="modal" i],[class*="popup" i],[role="dialog"][aria-modal="true"]').forEach(function(e) {
        var s = getComputedStyle(e);
        if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return;
        var r = e.getBoundingClientRect();
        if ((s.position === 'fixed' || s.position === 'absolute') && r.width > innerWidth * 0.55 && r.height > innerHeight * 0.45) e.setAttribute('data-it-ad', 'y');
      });
        if (window.__itConsent || !document.body) return;
        var btns = Array.prototype.slice.call(document.querySelectorAll('button,[role=button],a[role=button]')).filter(function(b) {
          var t = ((b.innerText || b.getAttribute('aria-label') || '') + '').trim().toLowerCase();
          return t.length > 0 && t.length < 32 && /^(reject( all)?|tolak( semua)?|necessary( cookies)?( only)?|only necessary|essential only|deny|decline|no thanks|tutup|close|dismiss|got it|\u00d7|\u2715|\u2716)$/.test(t);
        });
        if (btns.length) { window.__itConsent = 1; try { btns[0].click(); } catch (e) {} }
    }
    scan();
    document.addEventListener('DOMContentLoaded', scan);
    var n = 0, t = setInterval(function() { if (++n > 12 || document.readyState === 'complete') clearInterval(t); scan(); }, 500);
  })();`;
  const AD_UNCOSMETIC = `(function(){ document.documentElement.removeAttribute('data-it-adb');
    document.querySelectorAll('[data-it-ad]').forEach(function(e) { e.removeAttribute('data-it-ad'); });
    var s = document.getElementById('it-adb'); s && s.remove(); })();`;
    /* ---------------- WebTUI-style page theme (picture view): dark, monospace, square boxes with title badges ---------------- */
    const TUI_THEME = `(function(){
      if (window.__itTuiT) clearInterval(window.__itTuiT);
      function init() {
        var root = document.documentElement;
        if (!root) { new MutationObserver(function(m, o) { if (document.documentElement) { o.disconnect(); init(); } }).observe(document, { childList: true }); return; }
        if (root.getAttribute('data-it-tui') === '1') return;
        root.setAttribute('data-it-tui', '1');
        var F = '"JetBrains Mono","Fira Code","Cascadia Code",ui-monospace,Menlo,Consolas,monospace';
        var NI = ':not(i):not(svg):not([class*="icon" i]):not([class*="material" i]):not([class*="fa-"]):not([class*="glyph" i])';
        var H = 'html[data-it-tui] ', BG = '#0b0b0b', FG = '#d6d6d6', LN = '#8a8a8a';
        var SEL = H + '[aria-selected="true"],' + H + '[aria-current="page"],' + H + '[aria-pressed="true"],' + H + '.active,' + H + '.selected';
        var css = [
          H + ',' + H + 'body{background:' + BG + '!important;color:' + FG + '!important;scrollbar-color:' + LN + ' ' + BG + ';scrollbar-width:thin}',
          H + '*{background-color:' + BG + '!important;color:' + FG + '!important;border-color:#6f6f6f!important;border-radius:0!important;box-shadow:none!important;text-shadow:none!important;outline-color:' + FG + '!important}',
          H + '*' + NI + '{font-family:' + F + '!important}',
          H + 'a,' + H + 'a *{color:#fff!important}',
          H + 'h1,' + H + 'h2,' + H + 'h3,' + H + 'h4,' + H + 'h5,' + H + 'h6{font-weight:700!important;text-transform:uppercase!important;letter-spacing:.04em}',
          H + 'button,' + H + 'input,' + H + 'select,' + H + 'textarea{border:1px solid ' + LN + '!important;color:#eee!important}',
          H + 'button:hover,' + H + 'a:hover > button{background-color:' + FG + '!important;color:' + BG + '!important}',
          H + 'td,' + H + 'th{border:1px solid #4a4a4a!important}',
          H + 'img,' + H + 'video,' + H + 'canvas,' + H + 'picture{background-color:transparent!important}',
          SEL + '{background-color:' + FG + '!important;color:' + BG + '!important}',
          SEL.split(',').join(' *,') + ' *{background-color:transparent!important;color:' + BG + '!important}',
                        H + '[data-it-box]{border:1px solid ' + LN + '!important}',
                        H + '[data-it-box]::before{content:attr(data-it-box);position:absolute;top:0;left:1.5ch;transform:translateY(-50%);padding:0 .6ch;background:' + BG + ';color:#a0a0a0;font:11px/1.2 ' + F + ';text-transform:uppercase;letter-spacing:.08em;z-index:5}',
                        H + '[data-it-in]::before{top:0;left:0;transform:none;border-right:1px solid ' + LN + ';border-bottom:1px solid ' + LN + '}',
                        '::selection{background:' + FG + ';color:' + BG + '}'
        ].join('\\n');
        var TAGS = 'header,nav,aside,main,footer,section,article,form,dialog,fieldset,table,[role=navigation],[role=main],[role=banner],[role=complementary],[role=contentinfo],[role=search],[role=region],[role=dialog]';
        function scan() {
          if (root.getAttribute('data-it-tui') !== '1') { clearInterval(window.__itTuiT); return; }
          if (!document.getElementById('it-tui')) { var s = document.createElement('style'); s.id = 'it-tui'; s.textContent = css; (document.head || root).appendChild(s); }
          if (!document.body) return;
          var made = 0;
          document.querySelectorAll(TAGS).forEach(function(e) {
            if (e.hasAttribute('data-it-box') || made > 60) return;
            var r = e.getBoundingClientRect();
            if (r.width < 160 || r.height < 48) return;
            var cs = getComputedStyle(e);
            if (cs.display === 'none' || cs.visibility === 'hidden') return;
            var name = (e.getAttribute('aria-label') || e.getAttribute('role') || e.tagName.toLowerCase()).replace(/[^\\w .-]/g, '').slice(0, 24);
            if (cs.position === 'static') { e.style.position = 'relative'; e.setAttribute('data-it-rel', '1'); }
            if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') e.setAttribute('data-it-in', '1');
            e.setAttribute('data-it-box', name || 'box');
            made++;
          });
        }
        scan();
        window.__itTuiT = setInterval(scan, 1500);
      }
      init();
    })();`;
    const TUI_OFF = `(function(){
      clearInterval(window.__itTuiT);
      document.documentElement.removeAttribute('data-it-tui');
      document.querySelectorAll('[data-it-box]').forEach(function(e) {
        e.removeAttribute('data-it-box'); e.removeAttribute('data-it-in');
        if (e.hasAttribute('data-it-rel')) { e.style.position = ''; e.removeAttribute('data-it-rel'); }
      });
      var s = document.getElementById('it-tui'); s && s.remove();
    })();`;
    // picture view: injected page theme; text view: titled boxes drawn in the snapshot
    const applyTheme = () => Promise.all(tabs.filter(x => x.cdp).map(x => chrome.theme(x, !!(cfg.tui && visual)).catch(() => {})));
    function toggleTui() {
      cfg.tui = !cfg.tui;
      saveCfg();
      status = 'Web TUI theme ' + (cfg.tui ? 'ON' : 'OFF') + (visual ? '  ·  press r to reload' : '  ·  press u to re-read the page');
      applyTheme();
      render();
    }
    function toggleAds(force) {
      cfg.adblock = force === undefined ? !cfg.adblock : !!force;
      saveCfg();
      status = 'Ad blocker ' + (cfg.adblock ? 'ON' : 'OFF') + (/^https?:/.test(page().url) ? '  \u00b7  press r to reload' : '');
      applyAds();
      render();
    }
    const applyAds = () => { for (const t of tabs) if (t.cdp) chrome.adblock(t, adsBlockedOn(t.hist[t.pos]?.url)).catch(() => {}); };

    /* ---------------- fetch + HTML to text ---------------- */
    const clean = s => s.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
    const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
    const decode = s => clean(s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n <= 0x10FFFF ? String.fromCodePoint(n) : m;
    }));
    const attr = (tag, name) => {
      const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
      return m ? decode(m[1] ?? m[2] ?? m[3]) : '';
    };
    const resolve = (href, base) => {
      try {
        const u = new URL(href, base);
        u.hash = '';
        return /^https?:$/.test(u.protocol) ? u.href : null;
      } catch { return null; }
    };

    function parse(html, base) {
      const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
      html = html.replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(head|script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ');
      const links = [];
      let text = '', pre = false, href = null;
      const br = (n = 1) => {
        const have = text.length - text.replace(/\n+$/, '').length;
        if (text && have < n) text += '\n'.repeat(n - have);
      };
        for (const [tok] of html.matchAll(/<[a-zA-Z\/!][^>]*>|[^<]+|</g)) {
          if (tok[0] !== '<' || tok === '<') {
            let t = decode(tok);
            if (!pre) {
              t = t.replace(/\s+/g, ' ');
              if (/[\s]$/.test(text) || !text) t = t.replace(/^ /, '');
            }
            text += t;
            continue;
          }
          const close = tok[1] === '/';
          const name = (tok.match(/^<\/?([a-z0-9]+)/i) || [])[1]?.toLowerCase();
          if (name === 'a') {
            if (href) { links.push(href); text += `\uE001[${links.length}]`; href = null; }
            if (!close) {
              href = resolve(attr(tok, 'href'), base);
              if (adsBlockedOn(base) && href) {
                if (isAdHost(href)) { adsBlocked++; href = null; }
                else href = stripTrack(href);
              }
              if (href) text += '\uE000';
            }
          } else if (/^h[1-6]$/.test(name)) { br(2); text += close ? '\uE003' : '\uE002'; if (close) br(2); }
          else if (name === 'br') text += '\n';
          else if (name === 'li') { if (!close) { br(); text += '• '; } }
          else if (name === 'pre') { br(2); pre = !close; }
          else if (/^(p|ul|ol|table|blockquote|article|section)$/.test(name)) br(2);
          else if (/^(div|tr|header|footer|nav|main|form|dt|dd)$/.test(name)) br();
          else if (/^(td|th)$/.test(name) && close) text += '  ';
          else if (name === 'img') {
            const a = attr(tok, 'alt'), src = attr(tok, 'src') || attr(tok, 'data-src');
            if (adsBlockedOn(base) && src && isAdHost(src)) adsBlocked++;
            else if (a) text += `(img: ${a}) `;
          }
        }
        if (href) { links.push(href); text += `\uE001[${links.length}]`; }
        return { title, text: text.trim(), links };
    }

    async function download(url) {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,text/plain,*/*;q=0.5' },
        signal: AbortSignal.timeout(15000),
      });
      const type = res.headers.get('content-type') || '';
      const disp = res.headers.get('content-disposition') || '';
      // attachments and non-text content are downloaded to ~/Downloads
      if (/attachment/i.test(disp) || (type && !/text|html|xml|json/i.test(type))) return saveFile(res, url);
      const chunks = [];
      let size = 0;
      for await (const c of res.body || []) {
        chunks.push(c);
        if ((size += c.length) > 2e6) break;
      }
      const buf = Buffer.concat(chunks);
      const charset = (type + buf.subarray(0, 2000)).match(/charset=["']?([\w-]+)/i)?.[1] || 'utf-8';
      let body;
      try { body = new TextDecoder(charset).decode(buf); } catch { body = buf.toString(); }
      const isHtml = /html/i.test(type) || /^\s*<(!doctype|html)/i.test(body);
      const page = isHtml ? parse(body, res.url) : { title: '', text: clean(body), links: [] };
      return { ...page, url: res.url, title: page.title || res.url, ok: res.ok, scroll: 0 };
    }

    // stream a non-text response to ~/Downloads with a progress indicator
    async function saveFile(res, url) {
      const dir = path.join(os.homedir(), 'Downloads');
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      const disp = res.headers.get('content-disposition') || '';
      let base = '';
      try { base = new URL(url).pathname.split('/').filter(Boolean).pop() || ''; } catch {}
      base = decodeURIComponent(disp.match(/filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i)?.[1] || base || 'download').trim().replace(/[\\/\x00-\x1F]/g, '_') || 'download';
      let name = base;
      for (let i = 1; fs.existsSync(path.join(dir, name)); i++) name = base.replace(/(\.[^.]+)?$/, ` (${i})$1`);
      const ws = fs.createWriteStream(path.join(dir, name));
      const total = +res.headers.get('content-length') || 0;
      const kb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
      let got = 0, last = 0;
      for await (const c of res.body || []) {
        ws.write(c);
        got += c.length;
        if (Date.now() - last > 300) { last = Date.now(); status = `Downloading ${name}  ${kb(got)}${total ? ' / ' + kb(total) : ''}`; render(); }
      }
      await new Promise(r => ws.end(r));
      status = `Saved ${name} (${kb(got)}) to ~/Downloads`;
      return makePage(res.url, 'Download', `Downloaded file.\n\n\uE002${name}\uE003\n\n${kb(got)}${total ? ' of ' + kb(total) : ''}\nSaved to ~/Downloads/${name}`, []);
    }

    /* ---------------- internal pages ---------------- */
    const makePage = (url, title, text, links = []) => ({ url, title, text, links, scroll: 0 });
    const FONT = {
      A: [' █████╗ ', '██╔══██╗', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
      B: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██████╔╝', '╚═════╝ '],
      C: [' ██████╗', '██╔════╝', '██║     ', '██║     ', '╚██████╗', ' ╚═════╝'],
      D: ['██████╗ ', '██╔══██╗', '██║  ██║', '██║  ██║', '██████╔╝', '╚═════╝ '],
      E: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗', '╚══════╝'],
      F: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '██║     ', '╚═╝     '],
      G: [' ██████╗ ', '██╔════╝ ', '██║  ███╗', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
      H: ['██╗  ██╗', '██║  ██║', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
      I: ['██╗', '██║', '██║', '██║', '██║', '╚═╝'],
      J: ['     ██╗', '     ██║', '     ██║', '██   ██║', '╚█████╔╝', ' ╚════╝ '],
      K: ['██╗  ██╗', '██║ ██╔╝', '█████╔╝ ', '██╔═██╗ ', '██║  ██╗', '╚═╝  ╚═╝'],
      L: ['██╗     ', '██║     ', '██║     ', '██║     ', '███████╗', '╚══════╝'],
      M: ['███╗   ███╗', '████╗ ████║', '██╔████╔██║', '██║╚██╔╝██║', '██║ ╚═╝ ██║', '╚═╝     ╚═╝'],
      N: ['███╗   ██╗', '████╗  ██║', '██╔██╗ ██║', '██║╚██╗██║', '██║ ╚████║', '╚═╝  ╚═══╝'],
      O: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
      P: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔═══╝ ', '██║     ', '╚═╝     '],
      Q: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║▄▄ ██║', '╚██████╔╝', ' ╚═════╝ '],
      R: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██║  ██║', '╚═╝  ╚═╝'],
      S: ['███████╗', '██╔════╝', '███████╗', '     ██║', '███████║', '╚══════╝'],
      T: ['████████╗', '╚══██╔══╝', '   ██║   ', '   ██║   ', '   ██║   ', '   ╚═╝   '],
      U: ['██╗  ██╗', '██║  ██║', '██║  ██║', '██║  ██║', '███████║', '╚══════╝'],
      V: ['██╗   ██╗', '██║   ██║', '██║   ██║', '╚██╗ ██╔╝', ' ╚████╔╝ ', '  ╚═══╝  '],
      W: ['██╗    ██╗', '██║    ██║', '██║    ██║', '██║    ██║', '╚██╗  ██╔╝', ' ╚══════╝ '],
      X: ['██╗  ██╗', '╚██╗██╔╝', ' ╚███╔╝ ', ' ██╔██╗ ', '██╔╝ ██╗', '╚═╝  ╚═╝'],
      Y: ['██╗   ██╗', '╚██╗ ██╔╝', ' ╚████╔╝ ', '  ╚██╔╝  ', '   ██║   ', '   ╚═╝   '],
      Z: ['███████╗', ' ╚════██║', '  █████╔╝', '  ╚═══██╗', ' ██████╔╝', ' ╚═════╝ '],
    };
    const FONTH = {
      A: ['  #  ', ' # # ', '#####', '#   #', '#   #'],
      B: ['#### ', '#   #', '#### ', '#   #', '#### '],
      C: [' ####', '#    ', '#    ', '#    ', ' ####'],
      D: ['#### ', '#   #', '#   #', '#   #', '#### '],
      E: ['#####', '#    ', '#### ', '#    ', '#####'],
      F: ['#####', '#    ', '#### ', '#    ', '#    '],
      G: [' ####', '#    ', '#  ##', '#   #', ' ####'],
      H: ['#   #', '#   #', '#####', '#   #', '#   #'],
      I: ['###', ' # ', ' # ', ' # ', '###'],
      J: ['  ###', '   # ', '   # ', '#  # ', ' ##  '],
      K: ['#   #', '#  # ', '###  ', '#  # ', '#   #'],
      L: ['#    ', '#    ', '#    ', '#    ', '#####'],
      M: ['#   #', '## ##', '# # #', '#   #', '#   #'],
      N: ['#   #', '##  #', '# # #', '#  ##', '#   #'],
      O: [' ### ', '#   #', '#   #', '#   #', ' ### '],
      P: ['#### ', '#   #', '#### ', '#    ', '#    '],
      Q: [' ### ', '#   #', '#  ##', ' ## #', '#### '],
      R: ['#### ', '#   #', '#### ', '#  # ', '#   #'],
      S: [' ####', '#    ', ' ### ', '    #', '#### '],
      T: ['#####', '  #  ', '  #  ', '  #  ', '  #  '],
      U: ['#   #', '#   #', '#   #', '#   #', ' ### '],
      V: ['#   #', '#   #', '#   #', ' # # ', '  #  '],
      W: ['#   #', '#   #', '# # #', '## ##', '#   #'],
      X: ['#   #', ' # # ', '  #  ', ' # # ', '#   #'],
      Y: ['#   #', ' # # ', '  #  ', '  #  ', '  #  '],
      Z: ['#####', '   # ', '  #  ', ' #   ', '#####'],
    };
    function home(avail) {
      const w = Math.max(10, Math.min((avail ?? (out.columns || 80)) - 4, 96));
      const center = (s, n = dlen(s)) => ' '.repeat(Math.max(0, Math.floor((w - n) / 2))) + s;
      const T = cfg.theme, B = fg(T.border), A = fg(T.accent, true), TX = fg(T.text), D = fg(T.dim);
      const inner = Math.min(w - 4, 60);
      const box = (name, rows, bc) => {
        const b = bc ? fg(bc) : B;
        return [b + '╭─ ' + A + name + b + ' ' + '─'.repeat(Math.max(0, inner - dlen(name) - 1)) + '╮',
        ...rows.map(r => b + '│ ' + TX + r + ' '.repeat(Math.max(0, inner - dlen(r))) + b + ' │'),
        b + '╰' + '─'.repeat(inner + 2) + '╯'].map(l => center(l, inner + 4));
      };
      const typing = mode === 'search';
      const query = typing ? [...input].slice(-(inner - 6)).join('') + '█' : String(cfg.searchHint);
      const sites = ['about:config'];
      const L = ['', ...logoLines(w).map(l => center(l)), ''];
      if (String(cfg.greeting).trim()) L.push(center(D + cfg.greeting));
      if (cfg.show.stats) L.push(center(D + `JS + CSS ${chrome.available ? 'ON · ' + chrome.engineName : 'OFF (install firefox)'}  ·  adblock ${cfg.adblock ? 'ON' : 'OFF'}  ·  ads blocked: ${adsBlocked + chrome.adCount()}`));
      L.push('');
      L.push(...box('SEARCH · ' + (cfg.search?.engine || 'duckduckgo'), ['', '  ' + A + '»  ' + (typing ? TX : D) + query, ''], T.accent), '');
      if (cfg.show.keys) L.push(...box('KEYS', [
        'g  URL / search        number+Enter  open', 't  new tab             x  close tab',
        '\\  split view (pick tab)  w  switch pane',
                                       'Tab  switch tab        b ]  back/forward', 'j k Space  scroll      r  reload   u  re-read',
                                       'h  home                q  quit', 's  search box          ctrl+s  spotlight (center)',
                                       'ctrl+f  find in page   P  private tab', 'd  bookmark            T  reopen closed tab',
                                       '?  menu (or click ☰)   v  picture view', 'F12 devtools (JS/CSS/DOM)', 'B bookmarks  Y history :clear history|all',
                                       ',  home settings       n  open link in new tab', 'a  adblock ON/OFF      m  play / pause sound']), '');
      L.push('', center(D + 'customize this page: press ' + A + ',' + D + ' or open ' + `\uE000settings\uE001[1]`));
      return makePage('about:home', 'Home', L.join('\n'), sites);
    }

    /* ---------------- tabs + navigation ---------------- */
    let tabs = [], cur = 0, mode = 'normal', input = '', caret = 0, num = '', newTabLink = false, status = '', field = 0, secret = false;
    let closed = [];   // closed tabs, for reopen (T)
    let split = null;  // split view: { dir: 'v' side-by-side | 'h' stacked, cur2: other pane's tab, side: position of the focused pane }
    const TYPE_MODES = new Set(['url', 'search', 'field', 'cfginput', 'find', 'spotlight']);
    const tab = () => tabs[cur];
    const page = () => tab().hist[tab().pos];

    /* ---------------- split view: two panes, one tab each ---------------- */
    // split.dir 'v' = panes left|right, 'h' = panes stacked. tabs[cur] (the focused
    // tab) is shown at pane position split.side (0 left/top, 1 right/bottom);
    // tabs[split.cur2] fills the other pane. Swapping focus swaps cur/cur2 and
    // flips side, so nothing moves on screen.
    const SGAP = 3;   // columns of empty space between side-by-side panes
    const paneTab = pos => tabs[split.side === pos ? cur : split.cur2];
    function splitGeom() {   // width and content height of both panes
      const W = out.columns || 80, H = viewHeight();
      if (split.dir === 'v') {
        const half = Math.floor((W - SGAP) / 2);
        return [{ w: Math.max(10, half), vh: Math.max(1, H) }, { w: Math.max(10, W - SGAP - half), vh: Math.max(1, H) }];
      }
      const h0 = Math.max(1, Math.floor((H - 1) / 2));
      return [{ w: W, vh: h0 }, { w: W, vh: Math.max(1, H - 1 - h0) }];
    }
    function paneCols(t) {   // layout width for a page (re)loading into t's pane; undefined = full terminal
      if (!split) return undefined;
      const g = splitGeom();
      if (t === tabs[cur]) return g[split.side].w;
      if (t === tabs[split.cur2]) return g[1 - split.side].w;
      return undefined;
    }
    function splitToggle(dir, other) {
      if (split && split.dir === dir) {           // same key again: close, keep both tabs
        split = null;
        status = 'Split view closed';
        out.write('\x1b[2J');
        return render();
      }
      if (viewHeight() < 3 || (out.columns || 80) < 21) { status = 'Terminal too small to split'; return render(); }
      if (visual) { visual = false; clearImage(); out.write('\x1b[2J'); }   // no kitty graphics in panes
      if (tabs.length < 2) {                     // nothing to put next to this tab: open one
        tabs.push({ hist: [home()], pos: 0, req: 0, loading: false, priv: false });
        saveSession();
      }
      split = { dir, cur2: other ?? (cur + 1) % tabs.length, side: 0 };
      for (const t of [tab(), tabs[split.cur2]]) {   // stale or visual pages become readable text
        if (t.hist[t.pos].visual) go(t.hist[t.pos].url, t, true);
        else wake(t);
      }
      status = (dir === 'v' ? 'Side-by-side' : 'Stacked') + ' split  ·  w / Tab switch pane  ·  | or \\ close';
      out.write('\x1b[2J');
      render();
    }
    function swapPane() {
      if (!split) return;
      [cur, split.cur2] = [split.cur2, cur];      // panes keep their content; only focus moves
      split.side ^= 1;
      wake(tab());
      status = 'Focused the ' + (split.dir === 'v' ? (split.side ? 'right' : 'left') : (split.side ? 'bottom' : 'top')) + ' pane';
      render();
    }
    function retab(i) {   // after tabs.splice(i, 1): keep both panes on valid, different tabs
      if (!split) return;
      if (split.cur2 === i) split.cur2 = -1;
      else if (split.cur2 > i) split.cur2--;
      if (split.cur2 < 0 || split.cur2 === cur) split.cur2 = tabs.findIndex((_, k) => k !== cur);
      if (split.cur2 < 0 || tabs.length < 2) split = null;
    }
    const vlen = s => [...String(s).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')].reduce((n, c) => n + width(c), 0);
    const pad = (s, w) => s + ' '.repeat(Math.max(0, w - vlen(s)));
    const rowOf = (p, L, li) => paint(p.find?.hits?.some(h => h.li === li) ? markLine(p, L[li] || '', li) : L[li] || '');
    function splitRows(g) {   // the H content rows of a split screen
      const W = out.columns || 80, A = paneTab(0), B = paneTab(1);
      const pa = A.hist[A.pos], pb = B.hist[B.pos], rows = [];
      if (split.dir === 'v') {
        const div = ' '.repeat(SGAP);   // empty gap between the panes
        const La = paneLines(A, g[0].w, g[0].vh), Lb = paneLines(B, g[1].w, g[1].vh);
        for (let i = 0; i < g[0].vh; i++)
          rows.push(pad(rowOf(pa, La, pa.scroll + i), g[0].w) + div + pad(rowOf(pb, Lb, pb.scroll + i), g[1].w));
      } else {
        const La = paneLines(A, g[0].w, g[0].vh), Lb = paneLines(B, g[1].w, g[1].vh);
        for (let i = 0; i < g[0].vh; i++) rows.push(pad(rowOf(pa, La, pa.scroll + i), W));
        rows.push('\x1b[2m' + '\u2500'.repeat(W) + '\x1b[0m');
        for (let i = 0; i < g[1].vh; i++) rows.push(pad(rowOf(pb, Lb, pb.scroll + i), W));
      }
      return rows;
    }
    function splitHit(x, y) {   // content-area click -> pane, row inside it, column
      const g = splitGeom();
      if (split.dir === 'v') {
        let pane, col;
        if (x <= g[0].w) { pane = 0; col = x - 1; }
        else if (x <= g[0].w + SGAP) return null;   // gap
        else { pane = 1; col = x - g[0].w - SGAP - 1; }
        return { pane, row: y - 4, col };
      }
      const top = 3 + g[0].vh;                  // last content row of the top pane
      if (y <= top) return { pane: 0, row: y - 4, col: x - 1 };
      if (y === top + 1) return null;             // divider row
      return { pane: 1, row: y - top - 2, col: x - 1 };
    }
    function linkAt(L, p, row, col) {   // the [n] nearest to a click, like the reader view
      const line = (L[p.scroll + row] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
      const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
      return hit ? hit[1] : null;
    }
    function splitClick(x, y) {
      const q = splitHit(x, y);
      if (!q) return;
      if ((q.pane === 0) !== (split.side === 0)) swapPane();   // clicking a pane focuses it
      const g = splitGeom()[split.side], L = paneLines(tab(), g.w, g.vh), p = page();
      if (p.visual || CFG_URL.test(p.url)) return render();
      const n = linkAt(L, p, q.row, q.col);
      if (n) { num = n; onKey('\r', { name: 'return' }); } else render();
    }

    function newTab(priv) {
      tabs.push({ hist: [home()], pos: 0, req: 0, loading: false, priv: !!priv });
      cur = tabs.length - 1;
      saveSession();
    }
    function reopenTab() {
      if (!closed.length) { status = 'No closed tab to reopen'; return render(); }
      const t = closed.pop();
      tabs.push(t);
      cur = tabs.length - 1;
      img.data = '';
      saveSession();
      render();
    }
    function push(t, p) {
      t.hist.splice(t.pos + 1);
      t.hist.push(p);
      t.pos = t.hist.length - 1;
      saveSession();
    }
    async function go(url, t = tab(), replace = false) {
      if (visual && !split && /^https?:/i.test(url)) return visit(url, t, replace);
      const id = ++t.req;
      if (url.startsWith('about:')) {
        const p = internal(url);
        if (replace) t.hist[t.pos] = p; else push(t, p);
        t.loading = false;
        return render();
      }
      t.loading = true; status = 'Loading ' + url; chrome.pause(t); render();
      try {
        const p = chrome.available && /^https?:/i.test(url) ? await chrome.open(t, url, paneCols(t)) : await download(url);
        if (id !== t.req) return;
        if (replace) t.hist[t.pos] = p; else push(t, p);
        if (p.ok && !t.priv) remember(p.url, p.title);
        applyAds();
        status = p.ok ? '' : 'Server returned an error page';
      } catch (e) {
        if (id !== t.req) return;
        status = 'Failed: ' + (e.cause?.code || e.message);
      }
      t.loading = false;
      render();
    }

    // click or type into a live page (JavaScript runs in Chromium)
    async function act(i, value) {
      const t = tab(), id = ++t.req;
      let p = page();
      t.loading = true; status = 'Working...'; render();
      try {
        if (t.live !== p.gen) { p = await chrome.open(t, p.url, paneCols(t)); t.hist[t.pos] = p; }
        const next = value === undefined ? await chrome.activate(t, i, paneCols(t)) : await chrome.fill(t, i, value, paneCols(t));
        if (id !== t.req) return;
        if (next.url !== p.url) push(t, next);
        else { next.scroll = p.scroll; t.hist[t.pos] = next; }
        status = '';
      } catch (e) {
        if (id !== t.req) return;
        status = 'Failed: ' + e.message;
      }
      t.loading = false;
      render();
    }
    async function reread() {
      const t = tab(), p = page();
      if (!p.web || t.live !== p.gen) return go(p.url, t, true);
      try {
        const next = await chrome.read(t, paneCols(t));
        next.scroll = p.scroll;
        t.hist[t.pos] = next;
      } catch (e) { status = 'Failed: ' + e.message; }
      render();
    }

    async function sound(i) {
      const t = tab(), p = page();
      try {
        if (!p.visual && t.live !== p.gen) { status = 'Press r to reload this page first'; return render(); }
        status = await chrome.toggle(t, i);
      } catch (e) { status = 'Failed: ' + e.message; }
      render();
    }

    let viewing = 0, viewingItem = 0;
    const fmtT = s => { s = Math.max(0, s || 0); return Math.floor(s / 60) + ':' + String(Math.floor(s) % 60).padStart(2, '0'); };
    async function view(i) {
      const t = tab(), id = ++viewing;
      viewingItem = i;
      let p = page();
      mode = 'view';
      out.write('\x1b[H\x1b[2J Loading... (any key to close)');
      try {
        if (t.live !== p.gen) { p = await chrome.open(t, p.url); t.hist[t.pos] = p; }
        do {
          const r = await chrome.frame(t, i, (out.columns || 80) - 2, (out.rows || 24) - 3);
          if (id !== viewing) return;
          const m = r.meta, isVid = !!p.items[i]?.video && m && m.dur;
          const bar = isVid
          ? ` ${m.playing ? '▶' : '‖'} ${fmtT(m.t)} / ${fmtT(m.dur)}${m.muted ? ' ·muted' : ''}   ← → seek 10s · space play/pause · ↑↓ volume · m mute · other key close`
          : m && m.vol !== undefined ? ` ${m.muted ? 'muted' : 'volume ' + Math.round((m.vol || 0) * 100) + '%'}   ↑↓ volume · space play · m mute · other key close`
          : ' any key to close';
          out.write('\x1b[H' + r.art.map(l => ' ' + paint(l) + '\x1b[K').join('\r\n') + '\r\n\x1b[2m' + bar.slice(0, (out.columns || 80) - 2) + '\x1b[0m\x1b[J');
          if (!p.items[i]?.video) break;
          await new Promise(r2 => setTimeout(r2, 80));
        } while (id === viewing);
      } catch (e) {
        if (id !== viewing) return;
        mode = 'normal'; status = 'Failed: ' + e.message; render();
      }
    }
    // keys inside the media viewer: seek / play / volume; anything else closes it
    function viewKey(str, key) {
      const i = viewingItem, t = tab(), k = key.name;
      const acts = {
        left: 'e.currentTime = Math.max(0, e.currentTime - 10)',
        right: 'e.currentTime = Math.min(e.duration || 1e9, e.currentTime + 10)',
        up: 'e.volume = Math.min(1, e.volume + 0.1); e.muted = false',
        down: 'e.volume = Math.max(0, e.volume - 0.1)',
        space: 'e.paused ? e.play().catch(() => {}) : e.pause()',
        m: 'e.muted = !e.muted',
      }[k] || (str === 'm' ? 'e.muted = !e.muted' : null);
      if (acts) {
        chrome.js(t, `{ const e = window.__it[${i}]; if (e && (e.tagName === 'VIDEO' || e.tagName === 'AUDIO')) { ${acts}; } }`).catch(() => {});
        return;   // the viewer loop repaints with the new state
      }
      viewing++; chrome.pause(tab()); mode = 'normal'; out.write('\x1b[2J'); return render();
    }

    function submit(raw) {
      const s = raw.trim();
      if (!s) return render();
      if (s === ':config' || s === ':settings') return go('about:config');
      if (s.startsWith(':adblock')) {
        const parts = s.split(/\s+/), arg = parts[1];
        const host = (parts[2] || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
        if ((arg === 'on' || arg === 'off') && host) {
          cfg.exceptions = (cfg.exceptions || []).filter(d => d !== host);
          if (arg === 'off') cfg.exceptions.push(host);
          saveCfg();
          applyAds();
          status = `Ad blocker ${arg === 'off' ? 'OFF' : 'ON'} for ${host}  ·  press r to reload`;
          return render();
        }
        return toggleAds(arg === 'on' ? true : arg === 'off' ? false : undefined);
      }
      if (s.startsWith(':clear')) {
        const what = s.slice(6).trim().toLowerCase() || 'all';
        const t = tab();
        if (what === 'history' || what === 'all') { data.hist = []; if (page().url === 'about:history') t.hist[t.pos] = internal('about:history'); }
        if (what === 'bookmarks' || what === 'all') { data.marks = []; if (page().url === 'about:bookmarks') t.hist[t.pos] = internal('about:bookmarks'); }
        if (what === 'cookies' || what === 'cache' || what === 'all') {
          (async () => {
            let n = 0;
            for (const x of tabs) if (x.cdp) {
              try {
                await chrome.cdp(x, 'Network.enable');
                if (what !== 'cookies') await chrome.cdp(x, 'Network.clearBrowserCache');
                await chrome.cdp(x, 'Network.clearBrowserCookies');
                n++;
              } catch {}
            }
            status = what === 'cookies' ? `Cookies cleared (${n} tab${n === 1 ? '' : 's'})` : 'Cookies + cache cleared';
            render();
          })();
        }
        saveData();
        status = what === 'all' ? 'History, bookmarks, cookies + cache cleared' : `Cleared ${what}`;
        return render();
      }
      if (/^(https?:\/\/|about:)/i.test(s)) return go(s);
      if (!/\s/.test(s) && !s.startsWith('?') && /^(localhost(:\d+)?|[^/]+\.[a-z]{2,}(:\d+)?|\d+(\.\d+){3}(:\d+)?)(\/|$)/i.test(s))
        return go((/^(localhost|127\.)/.test(s) ? 'http://' : 'https://') + s);
        return go(searchURL(s.replace(/^\?/, '')));
    }

    /* ---------------- rendering ---------------- */
    const width = ch => {
      const c = ch.codePointAt(0);
      if ((c >= 0xE000 && c <= 0xE003) || c >= 0xF0000) return 0;
      if (/\p{Mn}|\u200D/u.test(ch)) return 0;
      return (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0xA4CF) || (c >= 0xAC00 && c <= 0xD7A3) ||
      (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFF00 && c <= 0xFF60) || c >= 0x1F300 ? 2 : 1;
    };
    const STYLE = ['\x1b[4;97m', '\x1b[24;39m', '\x1b[1;97m', '\x1b[22;39m'];
    const paint = s => s.replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, c => {
      const n = c.codePointAt(0);
      return n >= 0xF0000 ? chrome.styles[n - 0xF0000] : STYLE[n - 0xE000];
    }) + '\x1b[0m';
    const fit = (s, w) => {
      let r = '', n = 0;
      for (const ch of s.replace(/\s/g, ' ')) {
        if (n + width(ch) > w) break;
        r += ch; n += width(ch);
      }
      return r + ' '.repeat(Math.max(0, w - n));
    };

    function wrap(text, w) {
      const lines = [];
      let link = false, bold = false, css = '';
      for (const para of text.replace(/\t/g, '  ').split('\n')) {
        const open = () => (link ? '\uE000' : '') + (bold ? '\uE002' : '') + css;
        let line = open(), n = 0;
        for (let word of para.split(/(?<= )/)) {
          const size = [...word].reduce((a, c) => a + width(c), 0);
          if (n && n + size > w && size <= w) { lines.push(line); line = open(); n = 0; }
          for (const ch of word) {
            if (n + width(ch) > w) { lines.push(line); line = open(); n = 0; }
            line += ch; n += width(ch);
            if (ch.codePointAt(0) >= 0xF0000) css = ch;
            if (ch === '\uE000') link = true;
            if (ch === '\uE001') link = false;
            if (ch === '\uE002') bold = true;
            if (ch === '\uE003') bold = false;
          }
        }
        lines.push(line);
      }
      return lines;
    }

    // ---- find in page (ctrl+f): live highlight, Enter jumps to the next hit ----
    function findHits(p) {
      const q = input.trim().toLowerCase();
      if (!q || !p.lines) return { q, hits: [], idx: 0 };
      const hits = [];
      p.lines.forEach((line, li) => {
        const chars = [...line], vis = [], map = [];
        for (let ci = 0; ci < chars.length; ci++) if (width(chars[ci]) > 0) { map.push(ci); vis.push(chars[ci].toLowerCase()); }
        const v = vis.join('');
        let at = v.indexOf(q);
        while (at >= 0 && hits.length < 500) {
          hits.push({ li, s: map[at], e: map[at + q.length - 1] + 1 });
          at = v.indexOf(q, at + 1);
        }
      });
      return { q, hits, idx: 0 };
    }
    function markLine(p, raw, li) {
      const hs = p.find.hits.filter(h => h.li === li);
      if (!hs.length) return raw;
      const cur = p.find.hits[p.find.idx];
      const chars = [...raw];
      let res = '';
      for (let ci = 0; ci <= chars.length; ci++) {
        for (const h of hs) if (ci === h.s) res += h === cur ? '\x1b[43m' : '\x1b[7m';
        if (ci < chars.length) res += chars[ci];
        for (const h of hs) if (ci === h.e) res += h === cur ? '\x1b[49m' : '\x1b[27m';
      }
      return res;
    }
    function jumpToHit() {
      const p = page(), h = p.find?.hits?.[p.find.idx];
      if (!h) return;
      const vh = split ? splitGeom()[split.side].vh : viewHeight();
      p.scroll = Math.max(0, Math.min(Math.max(0, (p.lines?.length || 1) - vh), h.li - (vh >> 1)));
    }
    function findKey(str, key) {
      const p = page(), k = key.name;
      if (k === 'escape' || (key.ctrl && k === 'f')) { mode = 'normal'; status = ''; p.find = null; return render(); }
      if (k === 'return') {
        if (!p.find?.hits?.length) return render();
        p.find.idx = (p.find.idx + 1) % p.find.hits.length;
        jumpToHit();
        status = `Hit ${p.find.idx + 1}/${p.find.hits.length}  Enter=next · Esc=close`;
        return render();
      }
      editKey(str, key);
    }

    const viewHeight = () => Math.max(1, (out.rows || 24) - 4);
    // wrapped lines of any tab's page at any width and height (split panes included)
    function paneLines(t, w, vh) {
      const p = t.hist[t.pos];
      w = Math.max(10, p.web ? w : Math.min(w, 96));
      if (p.url === 'about:home' || CFG_URL.test(p.url)) p.w = null;
      if (p.w !== w) {
        if (p.url === 'about:home') p.text = home(w).text;
        else if (CFG_URL.test(p.url)) p.text = cfgText(p.url, w);
        p.w = w; p.lines = wrap(p.text, w);
      }
      p.scroll = Math.max(0, Math.min(p.scroll, Math.max(0, p.lines.length - vh)));
      return p.lines;
    }
    function lines() {
      const p = page(), w = Math.max(10, p.web ? (out.columns || 80) - 2 : Math.min((out.columns || 80) - 4, 96));
      return paneLines(tab(), w, viewHeight());
    }

    // tab bar; a title that does not fit slowly scrolls to the right (the marquee timer redraws row 1)
    let marq = 0, barLong = false;
    function tabBar(W) {
      const each = Math.max(6, Math.min(22, Math.floor(W / tabs.length)));
      const from = Math.max(0, cur - Math.floor(W / each) + 1);
      // the focused pane's tab is inverted, the other pane's tab is accent-colored
      const pane2 = (() => { const r = hex2rgb(cfg.theme.accent); return r ? `\x1b[38;2;${r[0]};${r[1]};${r[2]}m` : '\x1b[36m'; })();
      barLong = false;
      return tabs.slice(from, from + Math.floor(W / each)).map((tt, i) => {
        const idx = i + from, avail = each - 1;
        const head = ` ${idx + 1}${tt.priv ? '*' : ''}:`, body = ((tt.loading ? '\u2026 ' : '') + tt.hist[tt.pos].title).replace(/\s+/g, ' ');
        let txt = head + body;
        if (vlen(txt) > avail) {
          barLong = true;
          const room = Math.max(1, avail - vlen(head)), cs = [...(body + '   \u00b7   ')];
          const pos = Math.max(0, (marq % (cs.length + 4)) - 4);   // rest a moment on the start of the title
          let win = '', used = 0;
          for (let k = 0; k < cs.length; k++) {
            const c = cs[(pos + k) % cs.length];
            if (used + width(c) > room) break;
            win += c; used += width(c);
          }
          txt = head + win;
        }
        return (idx === cur ? '\x1b[7;1m' : split && idx === split.cur2 ? pane2 : '\x1b[2m') + fit(txt, avail) + '\x1b[0m\u2502';
      }).join('') + (tabs.length * each + 3 <= W ? ' + ' : '');
    }

    function render() {
      if (mode === 'view') return;
      if (!page().visual) clearImage();
      if (mode === 'menu') return drawMenu();
      if (mode === 'pick') return drawPick();
      if (mode === 'dev') return drawDev();
      const W = out.columns || 80, H = viewHeight(), p = page(), t = tab();
      const bar = tabBar(W);

      const label = ' ←  →  ⟳  ⌂ ' + (mode === 'field' ? ' TEXT ▸ ' : mode === 'cfginput' ? ` ${String(cfgInput?.label || 'edit').slice(0, 14)} ▸ `
      : mode === 'find' ? ' FIND ▸ ' : mode === 'spotlight' ? ' SPOTLIGHT ▸ ' : ' ▸ ');
      const span = a => a.reduce((n, c) => n + width(c), 0);
      let shown = p.url, col = 0;
      // only real text-entry modes show the typed text; everything else keeps the URL visible
      if (TYPE_MODES.has(mode) && mode !== 'spotlight') {
        const chars = secret ? [...input].map(() => '*') : [...input];
        let start = 0;
        while (span(chars.slice(start, caret)) > W - label.length - 4) start++;
        shown = chars.slice(start).join('');
        col = label.length + span(chars.slice(start, caret)) + 1;
      }
      const screen = [bar, '\x1b[7;1m' + fit(label + shown, W - 3) + ' ☰ \x1b[0m', '\x1b[2m' + '─'.repeat(W) + '\x1b[0m'];
      let L, vh;
      if (split) {                      // split view: focused tab's pane + one other
        const g = splitGeom();
        L = paneLines(t, g[split.side].w, g[split.side].vh);
        vh = g[split.side].vh;
        screen.push(...splitRows(g));
      } else {
        L = lines();
        vh = H;
        for (let i = 0; i < H; i++) {
          const li = p.scroll + i, raw = L[li] || '';
          const seg = p.find?.hits?.some(h => h.li === li) ? markLine(p, raw, li) : raw;
          screen.push(' '.repeat(Math.max(1, Math.floor((W - p.w) / 2))) + paint(seg));
        }
      }
      const pct = L.length <= vh ? 100 : Math.round(100 * p.scroll / Math.max(1, L.length - vh));
      const info = (num || newTabLink ? `${newTabLink ? 'New tab link' : 'Link'}: ${num}  → ${p.links[num - 1] || ''}`
      : status || (CFG_URL.test(p.url) ? 'j k move · Enter change · Esc back · , settings · q quit'
      : p.visual ? 'click/f links   i type   j k scroll   a adblock   v text view   c color   +/- zoom   ? menu'
      : 'click/number+Enter  g url  t tab  ^f find  ^s search  ? menu  q quit' + (split ? '  ·  split: w pane · | or \\ off' : ''))) + (t.priv ? '  ·  PRIVATE TAB' : '');
      screen.push('\x1b[7m' + fit(' ' + info, W - 6) + fit(pct + '%', 6) + '\x1b[0m');

      let spot = null;
      if (mode === 'spotlight') {          // centered spotlight-style search box
        const bw = Math.min(64, Math.max(24, W - 10)), left = Math.max(1, Math.floor((W - bw - 4) / 2));
        const top = 3 + Math.max(0, Math.floor(H / 2) - 4);
        const b = fg(cfg.theme.accent) || '\x1b[36m', TX2 = fg(cfg.theme.text), D2 = fg(cfg.theme.dim), R2 = '\x1b[0m';
        const q = [...input].slice(0, caret).slice(-(bw - 6)).join('') + '█';
        const hint = 'url, search or :command · Enter';
        const rows = [
          b + '╭' + '─'.repeat(bw + 2) + '╮' + R2,
          b + '│' + R2 + ' ' + fg(cfg.theme.accent, true) + '» ' + R2 + TX2 + q + ' '.repeat(Math.max(0, bw - 2 - dlen(q))) + b + ' │' + R2,
          b + '│' + R2 + ' ' + D2 + hint + ' '.repeat(Math.max(0, bw - dlen(hint))) + b + ' │' + R2,
          b + '╰' + '─'.repeat(bw + 2) + '╯' + R2,
        ];
        // paint() is what turns the deferred style markers (U+F0000+) that fg()
        // returns into real ANSI codes; without it the raw private-use characters
        // reached the terminal and Konsole rendered them as font-fallback icon
        // glyphs ("ghost icons" around and inside the spotlight box)
        rows.forEach((r, i) => { if (screen[top + i] !== undefined) screen[top + i] = ' '.repeat(left) + paint(r); });
        spot = { row: top + 2, col: left + 5 + Math.min(span([...input].slice(0, caret).slice(-(bw - 6))), bw - 5) };
      }
      const typeCursor = mode === 'url' || mode === 'field' || mode === 'cfginput' || mode === 'find';
      if (p.visual) {
        const blank = img.id ? '' : Array.from({ length: H + 1 }, (_, i) => `\x1b[${i + 3};1H\x1b[2K`).join('');
        return out.write('\x1b[?25l\x1b[H' + screen[0] + '\x1b[K\r\n' + screen[1] + blank + `\x1b[${out.rows};1H` + screen[screen.length - 1] +
        (typeCursor ? `\x1b[2;${col}H\x1b[?25h` : ''));
      }
      out.write('\x1b[?25l\x1b[H' + screen.map(s => s + '\x1b[K').join('\r\n') +
      (spot ? `\x1b[${spot.row};${spot.col}H\x1b[?25h` : typeCursor ? `\x1b[2;${col}H\x1b[?25h` : ''));
    }

    /* ---------------- web view: real page pixels via kitty graphics ---------------- */
    const env = process.env;
    const GFX = chrome.available && (env.INTAA_GFX ? env.INTAA_GFX === '1'
    : !!(env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || /kitty|ghostty/.test(env.TERM) || env.TERM_PROGRAM === 'WezTerm'));
    let visual = false, mono = true, zoom = 1, cell = { w: 9, h: 18 }, img = { id: 0, data: '' }, hint = '', menuAt = 0, drawing = false;
    const DATA = path.join(DIR, 'data.json');
    let data = { marks: [], hist: [], session: [] };
    try { data = { ...data, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch {}
    const saveData = () => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(data), { mode: 0o600 }); } catch {} };
    // session: the open tabs come back on the next start (private tabs are never saved)
    const saveSession = () => {
      try {
        data.session = tabs.filter(x => !x.priv && x.hist[x.pos] && /^(https?:|about:)/.test(x.hist[x.pos].url))
        .map(x => ({ url: x.hist[x.pos].url, title: x.hist[x.pos].title, scroll: x.hist[x.pos].scroll || 0 }));
        saveData();
      } catch {}
    };
    const restoreSession = () => {
      const saved = Array.isArray(data.session) ? data.session.filter(s => s && /^(https?:|about:)/.test(s.url || '')) : [];
      if (!saved.length) return false;
      for (const s of saved.slice(0, 12)) {
        const p = makePage(s.url, s.title || s.url, '');
        p.stale = true;
        tabs.push({ hist: [p], pos: 0, req: 0, loading: false, stale: true });
      }
      cur = 0;
      return true;
    };
    // a restored tab reloads its page the first time it is shown
    const wake = t => { if (t?.stale) { t.stale = false; go(t.hist[t.pos].url, t, true); return true; } return false; };
    const visualPage = (url, title) => ({ ...makePage(url, title || url, ''), visual: true });
    const remember = (url, title) => { data.hist = [{ url, title }, ...data.hist.filter(h => h.url !== url)].slice(0, 200); saveData(); };
    const listPage = (url, title, list) => makePage(url, title,
                                                    `\uE002${title.toUpperCase()}\uE003\n\n` + (list.map((e, i) => `\uE000${e.title}\uE001[${i + 1}]\n  ${e.url}`).join('\n\n') || 'Nothing here yet.'),
                                                    list.map(e => e.url));
    const internal = url => url === 'about:home' ? home() : url === 'about:bookmarks' ? listPage(url, 'Bookmarks', data.marks)
    : url === 'about:history' ? listPage(url, 'History', data.hist)
    : CFG_URL.test(url) ? cfgPage(url)
    : makePage(url, 'Intaanetto', `No such page.\n\n\uE002${url}\uE003\n\n\uE000Go home\uE001[1]`, ['about:home']);

    /* ---------------- home page config (homeconfig.json) ---------------- */
    const CFG_URL = /^about:(config|palette)/;
    const CFG_FILE = path.join(DIR, 'homeconfig.json');
    const DEF_CFG = {
      logo: { text: 'INTAANETTO', font: 'shadow', colors: ['#ffffff'] },
      theme: { accent: '#00d7ff', border: '#767676', text: '#e6e6e6', dim: '#8a8a8a' },
      preset: 'default',
      search: { engine: 'duckduckgo', custom: '' },
      greeting: 'インターネット  ·  terminal browser by vin',
      searchHint: 'Search the web...   (press s)',
      adblock: true,
      exceptions: [],
      tui: true,
      show: { keys: true, stats: true },
    };
    const THEMES = {
      default: { theme: { accent: '#00d7ff', border: '#767676', text: '#e6e6e6', dim: '#8a8a8a' }, colors: ['#ffffff'] },
        sunset:  { theme: { accent: '#ff5f87', border: '#af5f5f', text: '#ffd7af', dim: '#af875f' }, colors: ['#ff5f87', '#ffd75f'] },
        fire:    { theme: { accent: '#ff8700', border: '#af5f5f', text: '#ffafaf', dim: '#af5f5f' }, colors: ['#ff8700', '#d70000'] },
        gold:    { theme: { accent: '#ffd75f', border: '#af875f', text: '#ffefc0', dim: '#8a8a8a' }, colors: ['#ffd75f', '#ff8700'] },
        matrix:  { theme: { accent: '#5fd700', border: '#005f00', text: '#afff5f', dim: '#585858' }, colors: ['#5fd700'] },
        ocean:   { theme: { accent: '#00afff', border: '#005f87', text: '#bde8ff', dim: '#5f87af' }, colors: ['#00d7ff', '#005fff'] },
        violet:  { theme: { accent: '#af5fff', border: '#5f5f87', text: '#e0d0ff', dim: '#8787af' }, colors: ['#af5fff', '#ff5fd7'] },
        mono:    { theme: { accent: '#eeeeee', border: '#888888', text: '#cccccc', dim: '#777777' }, colors: ['#ffffff'] },
    };
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch {}
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
    cfg = {
      ...DEF_CFG, ...cfg,
      logo: {
        text: String(cfg.logo?.text || DEF_CFG.logo.text).toUpperCase().replace(/[^A-Z ]/g, '').trim() || DEF_CFG.logo.text,
        font: cfg.logo?.font === 'hash' ? 'hash' : 'shadow',
        colors: (Array.isArray(cfg.logo?.colors) && cfg.logo.colors.length ? cfg.logo.colors : DEF_CFG.logo.colors).map(c => String(c)),
      },
      theme: { ...DEF_CFG.theme, ...cfg.theme },
      search: { ...DEF_CFG.search, ...cfg.search },
      preset: cfg.preset === undefined ? DEF_CFG.preset : THEMES[cfg.preset] ? cfg.preset : 'custom',
      exceptions: Array.isArray(cfg.exceptions) ? cfg.exceptions.map(x => String(x).toLowerCase()) : [],
      adblock: cfg.adblock !== false,
      tui: cfg.tui !== false,
      show: { ...DEF_CFG.show, ...cfg.show },
    };
    const saveCfg = () => {
      try {
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
      } catch (e) { status = 'Cannot save homeconfig.json: ' + e.message; }
    };
    if (!fs.existsSync(CFG_FILE)) saveCfg();   // write defaults on first run so the file can be hand-edited

    const style = code => {
      const full = `\x1b[${code}m`;
      let i = chrome.styles.indexOf(full);
      if (i < 0) i = chrome.styles.push(full) - 1;
      return String.fromCodePoint(0xF0000 + i);
    };
    const NAMED = { black: '#000000', white: '#ffffff', red: '#d70000', orange: '#ff8700', yellow: '#ffd75f', gold: '#ffd75f', green: '#5fd700', lime: '#afff5f', mint: '#00ffaf', teal: '#00d7af', cyan: '#00d7ff', blue: '#0087ff', sky: '#87d7ff', navy: '#005fff', purple: '#af5fff', violet: '#875fff', magenta: '#ff00ff', pink: '#ff5fd7', rose: '#ff5f87', salmon: '#ff8787', coral: '#ff7043', crimson: '#dc143c', brown: '#af875f', beige: '#ffd7af', grey: '#8a8a8a', gray: '#8a8a8a', darkgray: '#444444', lightgray: '#c0c0c0', silver: '#c0c0c0' };
    function hex2rgb(s) {
      if (Array.isArray(s) && s.length === 3) return s.map(v => Math.max(0, Math.min(255, Number(v) || 0)));
      if (typeof s !== 'string') return null;
      s = NAMED[s.trim().toLowerCase()] || s.trim();
      const short = s.match(/^#?([0-9a-f]{3})$/i);
      const hex = short ? short[1].split('').map(c => c + c).join('') : (s.match(/^#?([0-9a-f]{6})$/i) || [])[1];
      if (!hex) return null;
      const n = parseInt(hex, 16);
      return [n >> 16 & 255, n >> 8 & 255, n & 255];
    }
    const rgb2hex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
    const fg = (c, bold) => {
      const rgb = hex2rgb(c);
      if (!rgb) return '';
      const r = Math.round(rgb[0]), g = Math.round(rgb[1]), b = Math.round(rgb[2]);
      return style(`${bold ? '1;' : ''}38;2;${r};${g};${b}`);
    };
    const dlen = s => [...String(s).replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '')].reduce((n, ch) => n + width(ch), 0);
    function grad(colors, n) {
      const stops = (colors || []).map(hex2rgb).filter(Boolean);
      if (!stops.length || n < 1) return [];
      if (stops.length === 1 || n === 1) return Array(n).fill(stops[0]);
      const out = [];
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1) * (stops.length - 1), lo = stops[Math.floor(t)], hi = stops[Math.min(stops.length - 1, Math.floor(t) + 1)];
        out.push([0, 1, 2].map(j => lo[j] + (hi[j] - lo[j]) * (t % 1)));
      }
      return out;
    }
    function logoLines(w) {
      const F = cfg.logo.font === 'hash' ? FONTH : FONT;
      const word = String(cfg.logo.text ?? 'INTAANETTO').toUpperCase().replace(/[^A-Z]/g, '') || 'INTAANETTO';
      const cols = grad(cfg.logo.colors, word.length);
      const block = (letters, off) => F.A.map((_, i) => letters.map((c, j) => fg(cols[off + j] || cols[0]) + (F[c] || F.A)[i]).join(''));
      const wof = s => s.split('').reduce((a, c) => a + ((F[c] || F.A)[0]?.length || 0), 0);
      if (w >= wof(word)) return block([...word], 0);
      const half = Math.ceil(word.length / 2);
      if (w >= Math.max(wof(word.slice(0, half)), wof(word.slice(half))))
        return [...block([...word.slice(0, half)], 0), ...block([...word.slice(half)], half)];
      return [[...word].map((c, j) => fg(cols[j]) + c).join('')];
    }
    const PALETTE = ['#ffffff', '#ff5f87', '#ff005f', '#d70000', '#ff8700', '#ffaf00', '#ffd75f', '#ffff87',
'#d7ff5f', '#afff5f', '#5fd700', '#00d700', '#00d75f', '#00ffaf', '#00d7af', '#00d7d7',
'#00d7ff', '#0087ff', '#005fff', '#5f5fff', '#875fff', '#af5fff', '#d75fff', '#ff00ff',
'#ff5fd7', '#ff87af', '#ffafaf', '#ffd7af', '#af875f', '#af5f5f', '#875f5f', '#5f5f87',
'#c0c0c0', '#a8a8a8', '#909090', '#787878', '#606060', '#484848', '#303030', '#181818',
'#ff5252', '#4e93f6', '#a0c8ff', '#c9c9c9', '#ff7043', '#ff8f1f', '#5fff87', '#ff8fd7'];
let cfgCur = 0, cfgSaved = null, cfgModel = [], cfgRows = [], palHits = [], cfgInput = null, cfgPal = null, cfgConfirm = 0;
const getPath = p => p.reduce((o, k) => (o ?? {})[k], cfg);
function setPath(p, v) { let o = cfg; for (let i = 0; i < p.length - 1; i++) o = o[p[i]] = o[p[i]] ?? {}; o[p[p.length - 1]] = v; }

function cfgText(url, avail) {
  const T = cfg.theme, A = fg(T.accent, true), TX = fg(T.text), D = fg(T.dim), R = style('0');
  const w = Math.max(10, Math.min((avail ?? (out.columns || 80)) - 4, 96));
  cfgModel = []; cfgRows = []; palHits = [];
  const L = [], model = cfgModel, rows = cfgRows;
  const add = s => L.push(s ?? '');
  const mark = i => i === cfgCur ? A + '❯ ' : '  ';
  const lbl = (i, name) => mark(i) + TX + name.padEnd(15);
  const row = (desc, mk) => { const i = model.length; model.push(desc); rows.push({ line: L.length, i }); add(mk(i)); };
  const sw = c => fg(c) + '██' + R + D;
  const val = (v, n) => D + String(v ?? '').slice(0, n);
  const cur = cfgPal ? getPath(cfgPal.target) : '';
  if (url === 'about:config') {
    add();
    add('  ' + A + 'HOME SETTINGS' + R + D + '   ·   ' + CFG_FILE);
    add();
    for (const ln of logoLines(w)) add(' '.repeat(Math.max(0, (w - dlen(ln)) >> 1)) + ln);
    add();
    add('  ' + A + 'LOGO' + R + D + '   ·   one color = solid · more = gradient');
    cfg.logo.colors.forEach((c, i) => row({ t: 'logoColor', i }, j => lbl(j, 'Logo color ' + (i + 1)) + sw(c) + '  ' + val(c, 10) + (cfg.logo.colors.length > 1 ? TX + '   x removes' : '')));
    row({ t: 'addColor' }, j => mark(j) + D + '+ add a gradient color');
    row({ t: 'text', key: 'logo.text', label: 'Logo text' }, j => lbl(j, 'Logo text') + val(cfg.logo.text, 24));
    row({ t: 'font' }, j => lbl(j, 'Logo font') + A + cfg.logo.font + R);
    add();
    add('  ' + A + 'THEME');
    row({ t: 'preset' }, j => lbl(j, 'Preset theme') + A + (cfg.preset || 'custom') + R);
    for (const [k, label] of [['accent', 'Accent color'], ['border', 'Border color'], ['text', 'Text color'], ['dim', 'Dim color']])
      row({ t: 'color', key: 'theme.' + k, label }, j => lbl(j, label) + sw(T[k]) + '  ' + val(T[k], 10));
    add();
    add('  ' + A + 'TEXT');
    for (const [k, label] of [['greeting', 'Greeting'], ['searchHint', 'Search hint']])
      row({ t: 'text', key: k, label }, j => lbl(j, label) + val(cfg[k], 40));
    add();
    add('  ' + A + 'SEARCH' + R + D + '   ·   bangs: yt gh w so mdn aw dd g b');
    row({ t: 'engine' }, j => lbl(j, 'Engine') + A + (cfg.search?.engine || 'duckduckgo') + R);
    if ((cfg.search?.engine || '') === 'custom')
      row({ t: 'text', key: 'search.custom', label: 'Custom URL' }, j => lbl(j, 'Custom URL') + val(cfg.search?.custom, 40));
    add();
    add('  ' + A + 'ADBLOCKER' + R + D + '   ·   press a anywhere to flip');
    row({ t: 'adblock' }, j => lbl(j, 'Ad blocker') + (cfg.adblock ? A + 'ON' : D + 'OFF') + R);
    add('  ' + D + 'ad + tracker hosts + tracking params · :adblock off situs.com');
    if ((cfg.exceptions || []).length) add('  ' + D + 'adblock off for: ' + cfg.exceptions.join(', '));
    add('  ' + D + `${adsBlocked + chrome.adCount()} ads blocked this session`);
    add();
    row({ t: 'tui' }, j => lbl(j, 'Web TUI theme') + (cfg.tui ? A + 'ON' : D + 'OFF') + R + D + '   boxed sections (text view) + dark mono (picture view)');
    add();
    add('  ' + A + 'SECTIONS');
    for (const [k, label] of [['keys', 'KEYS help box'], ['stats', 'Stats line']])
      row({ t: 'toggle', key: 'show.' + k, label }, j => lbl(j, label) + (cfg.show[k] ? A + 'shown' : D + 'hidden') + R);
    add();
    row({ t: 'reset' }, j => mark(j) + TX + 'Reset everything to defaults');
    add();
    add('  ' + D + 'j k move · Enter change · Esc back · saved to homeconfig.json');
  } else {
    add();
    add('  ' + A + 'PICK A COLOR' + R + D + '   ·   ' + String(cfgPal?.label || ''));
    add('  ' + D + 'current:  ' + sw(String(cur ?? '')) + ' ' + val(cur, 10));
    add();
    for (let r = 0; r < PALETTE.length; r += 8) {
      const cells = [];
      for (let k = 0; k < 8 && r + k < PALETTE.length; k++) {
        const idx = r + k, c = PALETTE[idx];
        model.push({ t: 'swatch', i: idx });
        palHits.push({ line: L.length, x0: 2 + k * 6, x1: 2 + k * 6 + 5, i: idx });
        cells.push(idx === cfgCur ? R + ' [' + fg(c) + '██' + R + '] ' : '  ' + fg(c) + '██' + '  ');
      }
      add('  ' + cells.join(''));
    }
    add();
    row({ t: 'hex' }, j => mark(j) + TX + 'type a hex code or color name');
    row({ t: 'back' }, j => mark(j) + TX + 'back');
    add();
    add('  ' + D + 'hjkl / arrows move · Enter picks · click a swatch · Esc back');
  }
  if (cfgCur >= model.length) cfgCur = Math.max(0, model.length - 1);
  return L.join('\n');
}
const cfgPage = url => ({ url, title: url === 'about:config' ? 'Home settings' : 'Color', text: cfgText(url), links: [], scroll: 0 });
function cfgScroll() {
  const p = page(), at = cfgRows.find(r => r.i === cfgCur);
  if (!at) return;
  if (at.line < p.scroll) p.scroll = at.line;
  else if (at.line >= p.scroll + viewHeight()) p.scroll = at.line - viewHeight() + 1;
  p.scroll = Math.max(0, p.scroll);
}
function cfgAsk(label, value, run) {
  cfgInput = { label: String(label), run };
  mode = 'cfginput'; secret = false;
  input = String(value ?? ''); caret = [...input].length;
  render();
}
function cfgCommit(v) { const cb = cfgInput; cfgInput = null; cb?.run(v); }
function cfgBack() {
  const t = tab();
  if (t.pos > 0) {
    t.req++; t.loading = false; t.pos--; img.data = '';
    if (cfgSaved != null) { cfgCur = cfgSaved; cfgSaved = null; }
    if (page().visual) return go(page().url, t, true);
    return render();
  }
  cfgSaved = null;
  go('about:home');
}
function openPalette(target, label) {
  cfgPal = { target, label };
  cfgSaved = cfgCur;
  const cur = String(getPath(target) ?? '');
  cfgCur = Math.max(0, PALETTE.findIndex(c => c.toLowerCase() === cur.toLowerCase()));
  go('about:palette');
}
function applyPick(hex) {
  if (!cfgPal) return render();
  setPath(cfgPal.target, hex);
  cfg.preset = 'custom';
  saveCfg();
  status = 'Saved: ' + hex;
  cfgBack();
}
function cfgEnter() {
  const m = cfgModel[cfgCur];
  if (!m) return render();
  const twoStep = () => {
    if (cfgConfirm > Date.now() - 4000) { cfgConfirm = 0; return true; }
    cfgConfirm = Date.now();
    status = 'Press Enter again to confirm';
    render();
    return false;
  };
  if (m.t === 'swatch') return applyPick(PALETTE[m.i]);
  if (m.t === 'hex') return cfgAsk('hex or name', '#', v => {
    const rgb = hex2rgb(v);
    if (!rgb) { status = 'Not a color: ' + v; return render(); }
    applyPick(rgb2hex(rgb[0], rgb[1], rgb[2]));
  });
  if (m.t === 'back') return cfgBack();
  if (m.t === 'color') return openPalette(m.key.split('.'), m.label);
  if (m.t === 'logoColor') return openPalette(['logo', 'colors', m.i], 'Logo color ' + (m.i + 1));
  if (m.t === 'text') {
    const p = m.key.split('.');
    return cfgAsk(m.label, getPath(p) ?? '', v => {
      let v2 = String(v).trim();
      if (!v2) v2 = m.key === 'greeting' ? DEF_CFG.greeting : m.key === 'logo.text' ? DEF_CFG.logo.text
        : m.key === 'search.custom' ? DEF_CFG.search.custom : DEF_CFG.searchHint;
      if (m.key === 'logo.text') v2 = v2.toUpperCase().replace(/[^A-Z ]/g, '').trim() || DEF_CFG.logo.text;
      setPath(p, v2);
      saveCfg(); status = 'Saved';
      render();
    });
  }
  if (m.t === 'toggle') { const p = m.key.split('.'); setPath(p, !getPath(p)); saveCfg(); status = 'Saved'; return render(); }
  if (m.t === 'adblock') return toggleAds();
  if (m.t === 'tui') return toggleTui();
  if (m.t === 'addColor') { cfg.logo.colors.push(cfg.logo.colors[cfg.logo.colors.length - 1] || '#ffffff'); saveCfg(); return render(); }
  if (m.t === 'preset') {
    const names = Object.keys(THEMES);
    const next = names[(names.indexOf(cfg.preset) + 1) % names.length] || names[0];
    cfg.preset = next;
    cfg.theme = { ...THEMES[next].theme };
    cfg.logo.colors = [...THEMES[next].colors];
    saveCfg(); status = 'Theme preset: ' + next;
    return render();
  }
  if (m.t === 'font') { cfg.logo.font = cfg.logo.font === 'hash' ? 'shadow' : 'hash'; saveCfg(); status = 'Logo font: ' + cfg.logo.font; return render(); }
  if (m.t === 'engine') {
    const list = [...Object.keys(ENGINES), 'custom'];
    const next = list[(list.indexOf(cfg.search?.engine || 'duckduckgo') + 1) % list.length];
    cfg.search = { ...(cfg.search || {}), engine: next };
    if (next === 'custom' && !cfg.search.custom) cfg.search.custom = 'https://search.example.com/?q=%s';
      saveCfg(); status = 'Search engine: ' + next;
    return render();
  }
  if (m.t === 'reset') {
    if (!twoStep()) return;
    cfg = JSON.parse(JSON.stringify(DEF_CFG));
    saveCfg(); status = 'Settings reset to defaults';
    return render();
  }
  render();
}
function cfgKey(str, key) {
  const k = key.name, url = page().url, m = cfgModel[cfgCur];
  const grid = url.startsWith('about:palette');
  const move = d => {
    let nd = d;
    if (grid && m?.t === 'swatch' && Math.abs(d) > 1) {
      if (d > 0) { const room = PALETTE.length - 1 - cfgCur; nd = room >= 8 ? 8 : Math.max(1, room); }
      else nd = -Math.min(8, cfgCur);
    }
    cfgCur = Math.max(0, Math.min(cfgModel.length - 1, cfgCur + nd));
    cfgScroll(); render();
  };
  if (k === 'return') { cfgEnter(); return true; }
  if (k === 'escape') { cfgBack(); return true; }
  if (/^\d$/.test(str)) return true;
  if (k === 'down' || str === 'j') { move(grid && m?.t === 'swatch' ? 8 : 1); return true; }
  if (k === 'up' || str === 'k') { move(grid && m?.t === 'swatch' ? -8 : -1); return true; }
  if (grid && (k === 'right' || str === 'l')) { move(1); return true; }
  if (grid && (k === 'left' || str === 'h')) { move(-1); return true; }
  if (str === 'x' && m?.t === 'logoColor' && cfg.logo.colors.length > 1) {
    cfg.logo.colors.splice(m.i, 1);
    saveCfg(); status = 'Logo color removed';
    render(); return true;
  }
  return false;
}

function clearImage() {
  // always send the kitty deletes, never guard on img.id: a fresh process has
  // img.id 0, so images left on screen by a previous session (crash, killed
  // terminal tab, OOM) were never deleted and floated over the text UI as
  // ghost icons leaking through the spotlight box
  out.write('\x1b_Ga=d,d=A,q=2\x1b\\\x1b_Ga=d,d=I,i=1,q=2\x1b\\\x1b_Ga=d,d=I,i=2,q=2\x1b\\');
  img = { id: 0, data: '' };
}
function putImage(b64) {
  const id = img.id === 1 ? 2 : 1;
  let s = '\x1b7\x1b[3;1H';
  for (let i = 0; i < b64.length; i += 4096) {
    const head = i ? '' : `a=T,f=100,i=${id},c=${out.columns},r=${out.rows - 3},C=1,q=2,`;
    s += `\x1b_G${head}m=${i + 4096 < b64.length ? 1 : 0};${b64.slice(i, i + 4096)}\x1b\\`;
  }
  if (img.id) s += `\x1b_Ga=d,d=I,i=${img.id},q=2\x1b\\`;
  out.write(s + '\x1b8');
  img = { id, data: b64 };
}
const size = () => ({ width: Math.round(out.columns * cell.w / zoom), height: Math.round((out.rows - 3) * cell.h / zoom) });

async function tick() {
  if (drawing || mode === 'menu' || mode === 'pick' || split || !page().visual || tab().loading) return;
  drawing = true;
  const t = tab(), p = page();
  try {
    const key = JSON.stringify([size(), mono]);
    if (t.view !== key) {
      await chrome.cdp(t, 'Emulation.setDeviceMetricsOverride', { ...size(), deviceScaleFactor: zoom, mobile: false });
      await chrome.cdp(t, 'Emulation.setEmulatedVisionDeficiency', { type: mono ? 'achromatopsia' : 'none' });
      t.view = key;
    }
    const [url, title, ready] = await chrome.js(t, '[location.href, document.title, document.readyState]');
    if (page() !== p) return;
    if (url !== p.url && ready !== 'loading' && /^https?:/.test(url)) { push(t, visualPage(url, title)); if (!t.priv) remember(url, title); render(); return; }
    if (title && title !== p.title) { p.title = title; render(); }
    await chrome.cdp(t, 'Page.bringToFront');
    const shot = await chrome.cdp(t, 'Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
    if (page() === p && mode !== 'menu' && shot.data !== img.data) putImage(shot.data);
  } catch {} finally { drawing = false; }
}

async function visit(url, t, replace) {
  const id = ++t.req;
  t.loading = true; status = 'Loading ' + url; render();
  try {
    await chrome.load(t, url);
    if (id !== t.req) return;
    const p = visualPage(url);
    if (replace) t.hist[t.pos] = p; else push(t, p);
    t.loading = false; status = ''; img.data = ''; render();
    await new Promise(r => setTimeout(r, 1200));
    const [u, title, text] = await chrome.js(t, '[location.href, document.title, document.body?.innerText || ""]');
    if (id !== t.req) return;
    p.url = u; p.title = title || u;
    if (!t.priv) remember(u, p.title);
  } catch (e) {
    if (id !== t.req) return;
    t.loading = false; status = 'Failed: ' + e.message;
  }
  render();
}

/* ----- mouse, scroll, link hints, typing ----- */
const input_ = (method, params) => chrome.cdp(tab(), method, params).catch(e => { status = e.message; render(); });
const wheel = dy => input_('Input.dispatchMouseEvent', { type: 'mouseWheel', x: size().width / 2, y: size().height / 2, deltaX: 0, deltaY: dy });
async function click(x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) await input_('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  setTimeout(async () => {
    const editable = await chrome.js(tab(), `!!document.activeElement?.matches('textarea,[contenteditable=true],input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=range])')`).catch(() => false);
    if (editable && mode === 'normal') { mode = 'insert'; status = 'TYPING  (Esc to stop)'; render(); }
  }, 250);
}
async function showHints() {
  mode = 'hint'; hint = ''; status = 'Type a number + Enter  (Esc cancels)'; render();
  await chrome.js(tab(), `{ window.__h = [...document.querySelectorAll('a[href],button,input,textarea,select,summary,video,audio,[role=button],[onclick]')].filter(e => {
    const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth && getComputedStyle(e).visibility !== 'hidden'; }).slice(0, 200);
    const box = document.createElement('div'); box.id = '__hints'; box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    __h.forEach((e, i) => { const r = e.getBoundingClientRect(), s = document.createElement('b'); s.textContent = i + 1;
      s.style.cssText = 'position:fixed;font:bold 13px monospace;line-height:15px;background:#000;color:#fff;border:1px solid #fff;padding:0 3px;left:' + Math.max(0, r.left) + 'px;top:' + Math.max(0, r.top) + 'px'; box.append(s); });
    document.documentElement.append(box); }`).catch(() => {});
}
async function hintKey(str, key) {
  if (/^\d$/.test(str)) { hint += str; status = 'Link ' + hint; return render(); }
  if (key.name === 'backspace') { hint = hint.slice(0, -1); return; }
  mode = 'normal'; status = '';
  const at = await chrome.js(tab(), `{ document.getElementById('__hints')?.remove(); const r = window.__h?.[${(Number(hint) || 0) - 1}]?.getBoundingClientRect(); r ? [r.x + r.width / 2, r.y + r.height / 2] : null }`).catch(() => null);
  if (key.name === 'return' && at) await click(...at);
  render();
}
const SPECIAL = { return: ['Enter', 13, '\r'], backspace: ['Backspace', 8], tab: ['Tab', 9], delete: ['Delete', 46],
  left: ['ArrowLeft', 37], up: ['ArrowUp', 38], right: ['ArrowRight', 39], down: ['ArrowDown', 40] };
  async function typeKey(str, key) {
    if (key.name === 'escape') { mode = 'normal'; status = ''; return render(); }
    const s = SPECIAL[key.name];
    if (!s) return str && !key.ctrl ? input_('Input.insertText', { text: str }) : null;
    const e = { key: s[0], code: s[0], windowsVirtualKeyCode: s[1] };
    await input_('Input.dispatchKeyEvent', { type: 'keyDown', text: s[2], ...e });
    await input_('Input.dispatchKeyEvent', { type: 'keyUp', ...e });
  }

  /* ----- menu ----- */
  const MENU = [['New tab', 't'], ['New private tab', 'P'], ['Reopen closed tab', 'T'], ['Split view (pick a tab)', '\\'], ['Switch pane', 'w'], ['Close tab', 'x'], ['Find in page', 'ctrl+f'], ['Spotlight search', 'ctrl+s'], ['DevTools (F12)', 'f12'], ['Back', 'b'], ['Forward', ']'], ['Reload', 'r'], ['Home', 'h'], ['Home settings', ','], ['Ad blocker on/off', 'a'], ['Web TUI theme on/off', 'o'], ['Open URL / search', 'g'],
  ['Bookmark this page', 'd'], ['Bookmarks', 'B'], ['History', 'Y'], ['Text view / Picture view', 'v'], ['Mono / Color', 'c'],
['Zoom in', '+'], ['Zoom out', '-'], ['Play / Pause sound', 'm'], ['Quit', 'q']];
function menuBox() {
  const rows = out.rows || 24, fits = Math.max(1, rows - 4), from = Math.max(0, menuAt - fits + 1);
  const list = MENU.slice(from, from + fits);
  return { from, list, left: Math.max(1, Math.floor(((out.columns || 80) - 36) / 2)), top: Math.max(1, Math.floor((rows - list.length - 2) / 2)) };
}
function drawMenu() {
  const { from, list, left, top } = menuBox();
  const rows = ['┌─ ☰ INTAANETTO ' + '─'.repeat(19) + '┐',
  ...list.map(([name, k], i) => `│${i + from === menuAt ? '\x1b[7m' : ''} ${fit(name, 29)} ${k}  \x1b[0m│`),
  '└' + '─'.repeat(34) + '┘'];
  out.write('\x1b[?25l' + rows.map((r, i) => `\x1b[${top + i};${left}H${r}`).join(''));
}
// ---- split picker (\): choose which tab goes next to this one ----
let pickAt = 0, pickList = [];
function openPick() {
  pickList = tabs.map((t, i) => ({ i, label: `${i + 1}: ${t.hist[t.pos].title}` })).filter(e => e.i !== cur);
  pickList.push({ i: -1, label: '+  open in a new tab' });
  pickAt = 0; mode = 'pick';
  clearImage(); out.write('\x1b[2J'); render();
}
function pickBox() {
  const W = out.columns || 80, Hh = out.rows || 24, bw = Math.max(24, Math.min(60, W - 4)), fits = Math.max(1, Hh - 8);
  const from = Math.max(0, pickAt - fits + 1), list = pickList.slice(from, from + fits);
  return { bw, from, list, left: Math.max(1, ((W - bw) >> 1) + 1), top: Math.max(1, (Hh - list.length - 4) >> 1) };
}
function drawPick() {
  const { bw, from, list, left, top } = pickBox();
  const title = ' Split with which tab? ';
  const rows = ['\u250C\u2500' + title + '\u2500'.repeat(Math.max(0, bw - 3 - title.length)) + '\u2510',
  ...list.map((e, k) => '\u2502' + (from + k === pickAt ? '\x1b[7m' : '') + ' ' + fit(e.label, bw - 4) + ' \x1b[0m\u2502'),
  '\u2502\x1b[2m' + fit(' \u2191\u2193 choose \u00b7 Enter split \u00b7 Esc cancel', bw - 2) + '\x1b[0m\u2502',
  '\u2514' + '\u2500'.repeat(bw - 2) + '\u2518'];
  out.write('\x1b[?25l' + rows.map((r, i) => `\x1b[${top + i};${left}H${r}`).join(''));
}
function closePick() { mode = 'normal'; out.write('\x1b[2J'); render(); }
function choosePick() {
  const e = pickList[pickAt];
  if (!e) return closePick();
  mode = 'normal';
  let idx = e.i;
  if (idx < 0) { tabs.push({ hist: [home()], pos: 0, req: 0, loading: false, priv: false }); idx = tabs.length - 1; saveSession(); }
  splitToggle('v', idx);   // the picked tab opens in the right pane, focus stays on this one
}
function pickKey(str, key) {
  const n = pickList.length, k = key.name;
  if (k === 'escape' || str === 'q' || str === '\\' || str === '|') return closePick();
  if (k === 'return') return choosePick();
  if (k === 'up' || str === 'k') pickAt = (pickAt + n - 1) % n;
  else if (k === 'down' || str === 'j' || k === 'tab') pickAt = (pickAt + 1) % n;
  else if (/^[1-9]$/.test(str)) {
    const at = pickList.findIndex(e => e.i === +str - 1);
    if (at >= 0) { pickAt = at; return choosePick(); }
  }
  out.write('\x1b[2J'); drawPick();
}
function openMenu() { mode = 'menu'; menuAt = 0; clearImage(); out.write('\x1b[2J'); render(); }
function closeMenu() { mode = 'normal'; out.write('\x1b[2J'); render(); }

/* ---------------- devtools (F12): elements · console · network · storage · info ---------------- */
let dt = null;
const DT_TABS = [['elements', 'Elements'], ['console', 'Console'], ['network', 'Network'], ['storage', 'Storage'], ['info', 'Info']];
const DEV_TREE = `(() => {
  const out = [], els = [];
  (function walk(el, d) {
    if (!el || d > 5 || out.length > 1200) return;
    for (const k of el.children) {
      let txt = '';
      for (const n of k.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) { txt = n.nodeValue.trim().replace(/\\s+/g, ' ').slice(0, 60); break; }
      out.push({ d, tag: k.tagName.toLowerCase(), id: k.id || '', cls: (typeof k.className === 'string' ? k.className : '').replace(/\\s+/g, ' ').slice(0, 48), kids: k.children.length, txt });
      els.push(k);
      walk(k, d + 1);
    }
  })(document.body || document.documentElement, 0);
  window.__dtEls = els;
  return out;
})()`;
const DEV_INSPECT = i => `(() => {
  const e = (window.__dtEls || [])[${i}];
  if (!e) return null;
  const s = getComputedStyle(e), pick = {};
  for (const p of ['display','position','color','background-color','font-size','font-family','font-weight','line-height','margin','padding','width','height','opacity','z-index','overflow']) pick[p] = s.getPropertyValue(p);
  let html = e.outerHTML || ''; if (html.length > 600) html = html.slice(0, 600) + '...';
  return { tag: e.tagName.toLowerCase(), id: e.id || '', cls: String(e.className || '').slice(0, 60), pick, html, kids: [...e.children].slice(0, 12).map(k => k.tagName.toLowerCase()) };
})()`;
const DEV_NET = `(() => {
  const r = (performance.getEntriesByType('resource') || []).slice(-200).map(e => ({ m: e.initiatorType || '', u: e.name, st: '', sz: e.transferSize || 0, ms: Math.round(e.duration) }));
  const doc = performance.getEntriesByType('navigation')[0];
  if (doc) r.unshift({ m: 'doc', u: location.href, st: '', sz: doc.transferSize || 0, ms: Math.round(doc.duration) });
  return r;
})()`;
const DEV_STO = `(() => {
  const kv = s => { const o = []; try { for (let i = 0; i < s.length && o.length < 50; i++) { const k = s.key(i); o.push([k, String(s.getItem(k)).slice(0, 140)]); } } catch (e) {} return o; };
  return { cookies: (document.cookie || '').split(/; */).filter(Boolean).slice(0, 50)
    .map(c => [c.replace(/=.*$/, ''), decodeURIComponent(c.replace(/^[^=]*=/, '')).slice(0, 120)]),
                  local: kv(localStorage), session: kv(sessionStorage) };
})()`;
const DEV_INFO = `(() => ({ url: location.href, title: document.title, ready: document.readyState,
  nodes: document.getElementsByTagName('*').length, res: (performance.getEntriesByType('resource') || []).length,
                          vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, ua: navigator.userAgent, lang: navigator.language, online: navigator.onLine }))()`;
                          function openDev() {
                            if (page().visual) { status = 'Press v for text view first'; return render(); }
                            if (!chrome.available) { status = 'DevTools need Firefox or Chromium for live pages'; return render(); }
                            mode = 'dev'; input = ''; caret = 0;
                            dt = { tab: 'elements', sel: 0, scroll: 0, det: null, tree: null, net: [], sto: null, info: null, err: '',
                              log: [], logAt: 0, hist: [], histAt: -1, input: '', caret2: 0 };
                              dtLoad();
                              out.write('\x1b[2J');
                              render();
                          }
                          function closeDev() { mode = 'normal'; dt = null; input = ''; caret = 0; out.write('\x1b[2J'); render(); }
                          function devTab(name) { if (!dt) return; dt.tab = name; dt.scroll = 0; dt.sel = 0; dt.det = null; dt.err = ''; dtLoad(); out.write('\x1b[2J'); render(); }
                          function pullLog() {
                            const ls = chrome.logs || [];
                            for (; dt.logAt < ls.length; dt.logAt++) dt.log.push({ k: ls[dt.logAt].level === 'error' ? 'err' : 'log', text: `[${ls[dt.logAt].level}] ${ls[dt.logAt].text}` });
                            if (dt.log.length > 400) dt.log.splice(0, dt.log.length - 400);
                          }
                          async function dtLoad() {
                            if (!dt) return;
                            const t = tab(), q = { elements: DEV_TREE, network: DEV_NET, storage: DEV_STO, info: DEV_INFO }[dt.tab];
                            if (!q) return render();
                            try {
                              const r = await chrome.evalJS(t, q);
                              if (!dt) return;   // devtools closed while the query was in flight
                              if (dt.tab === 'elements') dt.tree = r || [];
                              else if (dt.tab === 'network') dt.net = r || [];
                              else if (dt.tab === 'storage') dt.sto = r;
                              else if (dt.tab === 'info') dt.info = r;
                              dt.err = '';
                            } catch (e) { if (dt) dt.err = String(e.message || e); }
                            if (dt) render();
                          }
                          async function runConsole() {
                            const src = dt.input.trim();
                            dt.log.push({ k: 'in', text: '> ' + src });
                            if (src) {
                              dt.hist.push(src); dt.histAt = -1;
                              dt.input = ''; dt.caret2 = 0;
                              try { const r = await chrome.evalJS(tab(), src); if (!dt) return; dt.log.push({ k: 'out', text: typeof r === 'string' ? r : JSON.stringify(r)?.slice(0, 4000) ?? String(r) }); }
                              catch (e) { if (!dt) return; dt.log.push({ k: 'err', text: String(e.message || e) }); }
                            } else dt.input = '';
                            if (!dt) return;
                            if (dt.log.length > 400) dt.log.splice(0, dt.log.length - 400);
                            render();
                          }
                          function devFollow() {
                            const n = dt.tab === 'elements' ? (dt.tree || []).length : 500;
                            dt.sel = Math.max(0, Math.min(dt.sel, Math.max(0, n - 1)));
                            const H = (out.rows || 24) - 4;
                            if (dt.sel < dt.scroll) dt.scroll = dt.sel;
                            if (dt.sel >= dt.scroll + H) dt.scroll = dt.sel - H + 1;
                          }
                          function devKey(str, key) {
                            const k = key.name;
                            if (k === 'f12' || k === 'escape') return closeDev();
                            if (!key.ctrl && !key.meta && str >= '1' && str <= '5') return devTab(DT_TABS[+str - 1][0]);
                            if (dt.tab === 'console') {
                              const a = [...dt.input];
                              if (k === 'return') return runConsole();
                              if (k === 'up') { if (dt.hist.length) { dt.histAt = dt.histAt < 0 ? dt.hist.length - 1 : Math.max(0, dt.histAt - 1); dt.input = dt.hist[dt.histAt]; dt.caret2 = [...dt.input].length; } return render(); }
                              if (k === 'down') { if (dt.histAt >= 0) { dt.histAt++; if (dt.histAt >= dt.hist.length) { dt.histAt = -1; dt.input = ''; } else dt.input = dt.hist[dt.histAt]; dt.caret2 = [...dt.input].length; } return render(); }
                              if (key.ctrl && k === 'l') { dt.log = []; return render(); }
                              if (k === 'backspace') { if (dt.caret2) a.splice(--dt.caret2, 1); }
                              else if (k === 'delete') a.splice(dt.caret2, 1);
                              else if (k === 'left') dt.caret2 = Math.max(0, dt.caret2 - 1);
                              else if (k === 'right') dt.caret2 = Math.min(a.length, dt.caret2 + 1);
                              else if (k === 'home') dt.caret2 = 0;
                              else if (k === 'end') dt.caret2 = a.length;
                              else if (key.ctrl && k === 'u') { a.length = 0; dt.caret2 = 0; }
                              else if (str && !key.ctrl && !key.meta) { const add = [...String(str).replace(/\s/g, ' ')]; a.splice(dt.caret2, 0, ...add); dt.caret2 += add.length; }
                              dt.input = a.join('');
                              return render();
                            }
                            if (k === 'down' || str === 'j') { if (dt.tab === 'elements') { dt.sel++; devFollow(); } else dt.scroll += 3; return render(); }
                            if (k === 'up' || str === 'k') { if (dt.tab === 'elements') { dt.sel--; devFollow(); } else dt.scroll = Math.max(0, dt.scroll - 3); return render(); }
                            if (dt.tab === 'elements' && str === 'g') { dt.sel = 0; devFollow(); return render(); }
                            if (dt.tab === 'elements' && str === 'G') { dt.sel = 1e9; devFollow(); return render(); }
                            if (k === 'return' && dt.tab === 'elements') {
                              if (dt.det) { dt.det = null; return render(); }
                              chrome.evalJS(tab(), DEV_INSPECT(dt.sel)).then(r => { if (!dt) return; dt.det = r || { tag: '?', pick: {}, html: '(gone)', kids: [] }; render(); })
                              .catch(e => { if (!dt) return; dt.det = { tag: 'error', pick: {}, html: String(e.message || e), kids: [] }; render(); });
                              return;
                            }
                            if (str === 'r') return dtLoad();
                            render();
                          }
                          function drawDev() {
                            const W = out.columns || 80, R = (out.rows || 24) - 2;
                            const A = fg(cfg.theme.accent, true), D = fg(cfg.theme.dim), TX = fg(cfg.theme.text), E = '\x1b[0m';
                            const head = A + ' DEVTOOLS ' + E + DT_TABS.map(([id, name], i) =>
                            (dt.tab === id ? A + `[${i + 1}] ${name}` + E : D + ` ${i + 1} ${name} ` + E)).join(D + '|' + E);
                            const body = [];
                            const lim = R - 2;
                            if (dt.tab === 'elements') {
                              if (dt.det) {
                                body.push(' ' + A + '<' + dt.det.tag + '>' + E + (dt.det.id ? '#' + dt.det.id : '') + (dt.det.cls ? ' .' + dt.det.cls.replace(/ /g, '.') : ''));
                                body.push('');
                                for (const [k2, v] of Object.entries(dt.det.pick || {})) body.push(' ' + D + k2.padEnd(17) + E + ' ' + fit(String(v), W - 22));
                                body.push('');
                                if ((dt.det.kids || []).length) body.push(' ' + D + 'children: ' + E + dt.det.kids.join(' '));
                                body.push('');
                                for (const ln of String(dt.det.html || '').replace(/></g, '>\n<').split('\n').slice(0, lim - body.length - 1)) body.push(D + ' ' + ln.slice(0, W - 3) + E);
                              } else {
                                if (dt.err) body.push(' \x1b[31m' + dt.err.slice(0, W - 4) + E);
                                const tree = dt.tree || [];
                                if (!tree.length && !dt.err) body.push(D + ' (no elements)' + E);
                                tree.forEach((n, i) => {
                                  if (i < dt.scroll || i >= dt.scroll + lim) return;
                                  const sel = i === dt.sel;
                                  body.push((sel ? '\x1b[7m' : '') + ' ' + '  '.repeat(n.d) + TX + n.tag + E + (n.id ? A + '#' + n.id + E : '') +
                                  (n.cls ? D + '.' + n.cls.replace(/ /g, '.') + E : '') + (n.kids ? D + ` (${n.kids})` + E : '') + (n.txt ? ' ' + D + '"' + n.txt + '"' + E : '') + (sel ? '\x1b[27m' : ''));
                                });
                              }
                            } else if (dt.tab === 'console') {
                              pullLog();
                              if (dt.err) body.push(' \x1b[31m' + dt.err.slice(0, W - 4) + E);
                              const ent = dt.log.slice(-(lim - 2));
                              for (const e of ent) {
                                const pre = e.k === 'in' ? A + '>' + E + ' ' : e.k === 'err' ? '\x1b[31m!\x1b[0m ' : D + '.' + E + ' ';
                                for (const ln of wrap(e.text, W - 4).slice(0, 8)) body.push(' ' + pre + ln);
                                if (body.length >= lim - 2) break;
                              }
                              body.push('');
                              body.push(' ' + A + 'js>' + E + ' ' + dt.input + '\x1b[7m \x1b[27m');
                            } else if (dt.tab === 'network') {
                              const live = (chrome.netLog || []);
                              const rows = live.length ? live : (dt.net || []);
                              if (dt.err) body.push(' \x1b[31m' + dt.err.slice(0, W - 4) + E);
                              if (!rows.length) body.push(D + ' (no requests captured yet - open a page or press r)' + E);
                              body.push(D + ' ' + 'method'.padEnd(9) + 'stat' + '   size   time  url' + E);
                              for (const e of rows.slice(dt.scroll, dt.scroll + lim - body.length)) {
                                const sz = e.sz >= 1048576 ? (e.sz / 1048576).toFixed(1) + 'M' : e.sz >= 1024 ? Math.round(e.sz / 1024) + 'k' : e.sz ? e.sz + 'B' : '';
                                body.push(' ' + (e.method || '').padEnd(9) + String(e.status ?? '').padEnd(4) + sz.padStart(6) + String(e.ms || '').padStart(6) + '  ' + fit(String(e.url || ''), W - 30));
                              }
                            } else if (dt.tab === 'storage') {
                              if (dt.err) body.push(' \x1b[31m' + dt.err.slice(0, W - 4) + E);
                              const s = dt.sto || {};
                              body.push(' ' + A + 'cookies (document.cookie)' + E);
                              for (const [k2, v] of (s.cookies || []).slice(dt.scroll, dt.scroll + lim - 1)) body.push('   ' + k2 + D + ' = ' + E + fit(v, W - 10 - k2.length));
                              body.push(' ' + A + 'localStorage' + E);
                              for (const [k2, v] of (s.local || []).slice(0, lim - body.length - 2)) body.push('   ' + k2 + D + ' = ' + E + fit(v, W - 10 - k2.length));
                              body.push(' ' + A + 'sessionStorage' + E);
                              for (const [k2, v] of (s.session || []).slice(0, Math.max(0, lim - body.length - 1))) body.push('   ' + k2 + D + ' = ' + E + fit(v, W - 10 - k2.length));
                            } else if (dt.tab === 'info') {
                              if (dt.err) body.push(' \x1b[31m' + dt.err.slice(0, W - 4) + E);
                              const i = dt.info || {}, pairs = [
                                ['engine', (chrome.engineName || 'none') + (page().url.startsWith('about:') ? ' (about: page -> blank context)' : '')],
                                ['url', i.url || page().url], ['title', i.title], ['readyState', i.ready],
                                ['DOM nodes', i.nodes], ['resources', i.res], ['viewport', i.vw && i.vh ? `${i.vw} x ${i.vh} @ ${i.dpr}x` : ''],
                                ['language', i.lang], ['online', String(i.online)], ['user agent', i.ua],
                                ['adblock', cfg.adblock ? `ON (blocked: ${adsBlocked + chrome.adCount()})` : 'OFF'],
                                ['tab', (tab().priv ? 'private' : 'normal') + (tab().loading ? ' · loading' : '')],
                              ];
                              for (const [k2, v] of pairs) for (const [j, ln] of wrap(String(v ?? ''), W - 22).entries()) body.push(' ' + D + (j ? ''.padEnd(17) : k2.padEnd(17)) + E + ' ' + ln);
                            }
                            while (body.length < lim) body.push('');
                            const hint = { elements: 'j k move · Enter inspect · g/G ends · r refresh', console: 'Enter run · up/down history · ctrl+u clear line · ctrl+L clear',
                              network: 'j k scroll · r refresh', storage: 'r refresh', info: 'r refresh' }[dt.tab];
                              const rows = [head, D + '─'.repeat(W) + E, ...body.slice(0, lim), D + ' ' + (hint || '') + '  ·  1-5 tabs · F12/Esc close' + E];
                              // paint() converts the deferred style markers to real ANSI (same as page text)
                              out.write('\x1b[?25l\x1b[H' + rows.map(s => paint(s) + '\x1b[K').join('\r\n'));
                          }
                          function menuKey(str, key) {
                            const run = c => { closeMenu(); c.startsWith('ctrl+') ? onKey('', { name: c.slice(5), ctrl: true }) : onKey(c, { name: c }); };
                            if (key.name === 'up' || str === 'k') menuAt = (menuAt + MENU.length - 1) % MENU.length;
                            else if (key.name === 'down' || str === 'j') menuAt = (menuAt + 1) % MENU.length;
                            else if (key.name === 'return') return run(MENU[menuAt][1]);
                            else if (key.name === 'escape' || str === '?') return closeMenu();
                            else if (MENU.some(m => m[1] === str)) return run(str);
                            out.write('\x1b[2J'); drawMenu();
                          }

                          // keys added by the web view; returns true when handled
                          function extraKey(str, key) {
                            const p = page(), t = tab(), k = key.name;
                            const redraw = () => { img.data = ''; render(); };
                            if (str === '?' || k === 'escape' && !t.loading) openMenu();
                            else if (str === 'd') {
                              if (!data.marks.some(m => m.url === p.url)) data.marks.push({ url: p.url, title: p.title });
                              saveData(); status = '★ Bookmarked'; render();
                            } else if (str === 'B') go('about:bookmarks');
                            else if (str === 'Y') go('about:history');
                            else if (str === ',') go('about:config');
                            else if (str === 'T') reopenTab();
                            else if (str === 'P') { newTab(true); status = 'New private tab  (history + cookies are not saved)'; render(); }
                            else if (str === 'o') toggleTui();
                            else if (str === 'a') toggleAds();
                            else if (str === 'v') {
                              if (split) { status = 'Close the split first (press | or \\)'; render(); return true; }
                              if (!chrome.available) return false;
                              visual = !visual && GFX;
                              clearImage(); out.write('\x1b[2J');
                              if (!GFX) { status = 'Web view needs Konsole, Kitty, WezTerm or Ghostty'; render(); }
                              else applyTheme().then(() => /^https?:/.test(p.url) ? go(p.url, t, true) : render());
                            } else if (str === 'c') { mono = !mono; status = mono ? 'Monochrome' : 'Color'; redraw(); }
                            else if (str === '+' || str === '=') { zoom = Math.min(2.5, zoom + 0.1); redraw(); }
                            else if (str === '-') { zoom = Math.max(0.5, zoom - 0.1); redraw(); }
                            else if (!p.visual) return false;
                            else if (str === 'f') showHints();
                            else if (str === 'i') { mode = 'insert'; status = 'TYPING  (Esc to stop)'; render(); }
                            else if (str === 'j' || k === 'down') wheel(80);
                            else if (str === 'k' || k === 'up') wheel(-80);
                            else if (str === ' ' || k === 'pagedown') wheel(size().height * 0.8);
                            else if (k === 'pageup') wheel(-size().height * 0.8);
                            else return false;
                            return true;
                          }

                          function mouse(b, x, y) {
                            const p = page(), cols = out.columns, press = (str, name = str) => onKey(str, { name });
                            if (mode === 'dev') {
                              if (b === 64 || b === 65) { if (dt.tab === 'elements') { dt.sel += b === 64 ? -3 : 3; devFollow(); } else dt.scroll = Math.max(0, dt.scroll + (b === 64 ? -3 : 3)); render(); }
                              return;
                            }
                            if (b === 64 || b === 65) {
                              const d = b === 64 ? -1 : 1;
                              if (mode === 'menu' || mode === 'pick') return;
                              if (split && y > 3) {          // wheel scrolls the pane under the cursor
                                const q = splitHit(x, y);
                                if (q) {
                                  const t2 = paneTab(q.pane), g2 = splitGeom()[q.pane];
                                  const p2 = t2.hist[t2.pos];
                                  p2.scroll += d * 3;
                                  paneLines(t2, g2.w, g2.vh);
                                  return render();
                                }
                              }
                              if (p.visual) return wheel(d * 100);
                              p.scroll += d * 3; return render();
                            }
                            if (b === 1) {                                                  // middle click: open link in a new tab
                              if (split && y > 3) {
                                const q = splitHit(x, y);
                                if (!q) return;
                                if ((q.pane === 0) !== (split.side === 0)) swapPane();
                                const g = splitGeom()[split.side], L = paneLines(tab(), g.w, g.vh);
                                const n = linkAt(L, page(), q.row, q.col);
                                const url = n && /^https?:/.test(page().links[n - 1] || '') ? page().links[n - 1] : null;
                                if (url) { newTab(); go(url); } else render();
                                return;
                              }
                              return middleClick(p, x, y, cols);
                            }
                            if (b === 2) {                                            // right click: close tab / menu
                              if (mode === 'menu') return closeMenu();
                              if (mode === 'pick') return closePick();
                              if (mode === 'dev') return;
                              if (mode !== 'normal') { mode = 'normal'; status = ''; }
                              if (y === 1) {
                                const each = Math.max(6, Math.min(22, Math.floor(cols / tabs.length)));
                                const i = Math.max(0, cur - Math.floor(cols / each) + 1) + Math.floor((x - 1) / each);
                                if (i < tabs.length) {
                                  const t = tabs[i];
                                  t.req++; chrome.close(t);
                                  closed.push(tabs.splice(i, 1)[0]);
                                  if (closed.length > 24) closed.shift();
                                  if (!tabs.length) return quit();
                                  cur = Math.min(cur, tabs.length - 1);
                                  retab(i);
                                  saveSession();
                                }
                                return render();
                              }
                              return openMenu();
                            }
                            if (b !== 0) return;
                            if (mode === 'pick') {
                              const m = pickBox(), i = y - m.top - 1;
                              if (i >= 0 && i < m.list.length && x >= m.left && x < m.left + m.bw) { pickAt = m.from + i; return choosePick(); }
                              return closePick();
                            }
                            if (mode === 'menu') {
                              const m = menuBox(), i = y - m.top - 1;
                              if (i >= 0 && i < m.list.length && x >= m.left && x < m.left + 36) { menuAt = i + m.from; return press('\r', 'return'); }
                              return closeMenu();
                            }
                            if (mode === 'dev') return;
                            if (mode !== 'normal') { mode = 'normal'; status = ''; }
                            if (y === 1) {
                              const each = Math.max(6, Math.min(22, Math.floor(cols / tabs.length)));
                              const i = Math.max(0, cur - Math.floor(cols / each) + 1) + Math.floor((x - 1) / each);
                              if (i < tabs.length) {
                                if (split && i === split.cur2) return swapPane();   // the other pane's tab: focus that pane
                                cur = i; img.data = ''; wake(tabs[i]);
                              } else newTab();
                              return render();
                            }
                            if (y === 2) {
                              if (x > cols - 3) return openMenu();
                              return press(x <= 3 ? 'b' : x <= 6 ? ']' : x <= 9 ? 'r' : x <= 12 ? 'h' : 'g');
                            }
                            if (y >= (out.rows || 24)) return;
                            if (split) return splitClick(x, y);
                            if (p.visual) return click((x - 0.5) * cell.w / zoom, (y - 2.5) * cell.h / zoom);
                            if (CFG_URL.test(p.url)) {
                              const li = p.scroll + y - 4, cx = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
                              const sw = palHits.find(h => h.line === li && cx >= h.x0 && cx <= h.x1);
                              if (sw) { cfgCur = sw.i; return applyPick(PALETTE[sw.i]); }
                              const hit = cfgRows.find(r => r.line === li);
                              if (hit) { cfgCur = hit.i; cfgScroll(); cfgEnter(); }
                              return render();
                            }
                            // reader view: follow the [n] nearest to the click
                            const line = (lines()[p.scroll + y - 4] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
                            const col = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
                            const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
                            if (hit) { num = hit[1]; press('\r', 'return'); }
                          }

                          // middle click: open the link under the cursor in a new tab
                          function middleClick(p, x, y, cols) {
                            if (mode === 'menu' || mode === 'view' || mode === 'dev') return;
                            const t = tab();
                            if (p.visual) {
                              const px = (x - 0.5) * cell.w / zoom, py = (y - 2.5) * cell.h / zoom;
                              return chrome.js(t, `(document.elementFromPoint(${px},${py})?.closest('a[href]')||{}).href||''`)
                              .then(u => { if (/^https?:/.test(u || '')) { newTab(); go(u); } }).catch(() => {});
                            }
                            if (y < 3 || y >= (out.rows || 24)) return;
                            const line = (lines()[p.scroll + y - 4] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
                            const col = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
                            const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
                            const url = hit && /^https?:/.test(p.links[hit[1] - 1] || '') ? p.links[hit[1] - 1] : null;
                            if (url) { newTab(); go(url); }
                          }

                          /* ---------------- input ---------------- */
                          function quit(err) {
                            try { saveSession(); } catch {}
                            chrome.kill();
                            if (process.stdin.isTTY) process.stdin.setRawMode(false);
                            clearImage();
                            out.write('\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l');
                            if (err) console.error(err);
                            process.exit(err ? 1 : 0);
                          }

                          function editKey(str, key) {
                            const a = [...input];
                            if (key.name === 'return') {
                              const was = mode;
                              mode = 'normal';
                              return was === 'field' ? act(field, input) : was === 'cfginput' ? cfgCommit(input) : submit(input);
                            }
                            if (key.name === 'escape') { if (mode === 'cfginput') cfgInput = null; mode = 'normal'; }
                            else if (key.name === 'backspace') { if (caret) a.splice(--caret, 1); }
                            else if (key.name === 'delete') a.splice(caret, 1);
                            else if (key.name === 'left') caret = Math.max(0, caret - 1);
                            else if (key.name === 'right') caret = Math.min(a.length, caret + 1);
                            else if (key.name === 'home') caret = 0;
                            else if (key.name === 'end') caret = a.length;
                            else if (key.ctrl && key.name === 'u') { a.length = 0; caret = 0; }
                            else if (str && !key.ctrl && !key.meta) {
                              const add = [...clean(str).replace(/\s/g, ' ')];
                              a.splice(caret, 0, ...add); caret += add.length;
                            }
                            input = a.join('');
                            if (mode === 'find') {
                              const p = page();
                              p.find = findHits(p);
                              status = p.find.hits.length ? `Hit ${Math.min(p.find.idx + 1, p.find.hits.length)}/${p.find.hits.length}  Enter=next · Esc=close`
                              : p.find.q ? 'No matches' : '';
                            }
                            render();
                          }

                          function onKey(str, key = {}) {
                            const k = key.name, p = page(), t = tab();
                            if (key.ctrl && k === 'c') return quit();
                            if (mode === 'view') return viewKey(str, key);
                            if (mode === 'menu') return menuKey(str, key);
                            if (mode === 'pick') return pickKey(str, key);
                            if (mode === 'insert') return typeKey(str, key);
                            if (mode === 'hint') return hintKey(str, key);
                            if (mode === 'dev') return devKey(str, key);
                            if (mode === 'find') return findKey(str, key);
                            if (mode !== 'normal') return editKey(str, key);
                            status = '';
                            if (CFG_URL.test(p.url) && cfgKey(str, key)) return;
                            if (extraKey(str, key)) return;
                            if (str === '|' || str === '\\') return split ? splitToggle(split.dir) : openPick();   // \ closes the split, or asks which tab to split with
                            if (str === 'w' && split) return swapPane();
                            if (/^\d$/.test(str)) { num += str; return render(); }
                            if (str === 'n') { newTabLink = true; return render(); }
                            if (k === 'return' && num && p.web) {
                              const i = num - 1, item = p.items[i], inNew = newTabLink;
                              num = ''; newTabLink = false;
                              if (!item) status = 'No such item';
                              else if (inNew && item.url) { newTab(); return go(item.url); }
                              else if (item.kind === 'media') return view(i);
                              else if (item.kind === 'audio') return sound(i);
                              else if (item.kind === 'input') { mode = 'field'; field = i; secret = item.secret; input = ''; caret = 0; }
                              else return act(i);
                              return render();
                            }
                            if (k === 'return' && num) {
                              const url = p.links[num - 1], inNew = newTabLink;
                              num = ''; newTabLink = false;
                              if (!url) { status = 'No such link'; return render(); }
                              if (inNew) newTab();
                              return go(url);
                            }
                            num = ''; newTabLink = false;

                            if (p.url === 'about:home' && (str === 's' || str === '/' || k === 'return')) {
                              mode = 'search'; secret = false; input = ''; caret = 0; p.scroll = 0;
                              return render();
                            }
                            if (str === 'm' && (p.web || p.visual)) return sound();
                            if (key.ctrl && k === 's') {
                              if (p.visual) { status = 'Press v for text view first'; return render(); }
                              mode = 'spotlight'; secret = false; input = ''; caret = 0;
                              clearImage(); out.write('\x1b[2J');   // spotlight opens over a fully wiped screen, like the menu
                              return render();
                            }
                            if (key.ctrl && k === 'f') {
                              if (p.visual) { status = 'Press v for text view first'; return render(); }
                              mode = 'find'; secret = false; input = ''; caret = 0; p.find = null;
                              clearImage(); out.write('\x1b[2J');   // find opens over a fully wiped screen too
                              return render();
                            }
                            if (k === 'f12') return openDev();
                            if (str === 'g' || str === '/' || (key.ctrl && k === 'l')) {
                              mode = 'url'; secret = false;
                              input = str === '/' || p.url === 'about:home' ? '' : p.url;
                              caret = [...input].length;
                            } else if (str === 't' || (key.ctrl && k === 't')) newTab();
                            else if (str === 'x' || (key.ctrl && k === 'w')) {
                              const gone = cur;
                              t.req++;
                              chrome.close(t);
                              closed.push(tabs.splice(cur, 1)[0]);
                              if (closed.length > 24) closed.shift();
                              if (!tabs.length) return quit();
                              cur = Math.min(cur, tabs.length - 1);
                              retab(gone);
                              saveSession();
                            } else if (k === 'tab') {
                              if (split && tabs.length === 2) return swapPane();   // two panes: Tab moves between them
                              do { cur = (cur + (key.shift ? tabs.length - 1 : 1)) % tabs.length; } while (split && cur === split.cur2);
                              wake(tab());
                            }
                            else if (str === 'b' && t.pos > 0 || str === ']' && t.pos < t.hist.length - 1) {
                              t.req++; t.loading = false; t.pos += str === 'b' ? -1 : 1; img.data = '';
                              if (page().visual) return go(page().url, t, true);
                            }
                            else if (str === 'r') return go(p.url, t, true);
                            else if (str === 'u') return reread();
                            else if (str === 'h') return go('about:home');
                            else if (str === 'q') return quit();
                            else if (str === 'j' || k === 'down') p.scroll++;
                            else if (str === 'k' || k === 'up') p.scroll--;
                            else if (str === ' ' || k === 'pagedown') p.scroll += viewHeight() - 1;
                            else if (k === 'pageup') p.scroll -= viewHeight() - 1;
                            else if (k === 'escape') t.req++, t.loading = false;
                            render();
                          }

                          /* ---------------- start ---------------- */
                          const VERSION = '1.3.0';
                          const argv = process.argv.slice(2);
                          const FLAG_RE = /^(--help|-h|--version|-v|--private|-p)$/;
                          const flags = argv.filter(a => FLAG_RE.test(a));
                          const args = argv.filter(a => !FLAG_RE.test(a));
                          if (flags.includes('--help') || flags.includes('-h')) {
                            console.log(`Intaanetto ${VERSION} - a terminal web browser (Node 18+, built-in modules only)

                            Usage: intaanetto [url | search terms | :command] [options]

                            Options:
                            -h, --help      show this help and exit
                            -v, --version   show the version and exit
                            -p, --private   start in a private tab (own cookies, nothing saved)

                            Engine: Firefox (WebDriver BiDi). If Firefox is missing, any Chromium
                            build is used as a fallback. Set FIREFOX=/path/to/firefox to override.

                            Keys:  g url · t tab · x close · ctrl+f find · ctrl+s spotlight · f12 devtools
                            | \\ split view · w switch pane · P private tab · T reopen closed tab · a adblock · ? menu · q quit

                            Commands:  :config  :adblock [on|off [host]]  :clear history|bookmarks|cookies|all`);
                            process.exit(0);
                          }
                          if (flags.includes('--version') || flags.includes('-v')) { console.log('Intaanetto ' + VERSION); process.exit(0); }
                          const privArg = flags.includes('--private') || flags.includes('-p');
                          if (!process.stdin.isTTY || !out.isTTY) { console.error('Run Intaanetto in an interactive terminal.'); process.exit(1); }
                          if (typeof fetch !== 'function') { console.error('Node.js 18 or newer is required.'); process.exit(1); }
                          process.on('uncaughtException', quit);
                          process.on('unhandledRejection', quit);
                          const keys = new (require('stream').PassThrough)();
                          readline.emitKeypressEvents(keys);
                          keys.on('keypress', onKey);
                          process.stdin.setRawMode(true);
                          // bracketed paste: ESC[200~ ... ESC[201~ — strip the markers and the newlines,
                          // so pasting a URL never also sends Enter
                          let pasteOn = false, pasteAcc = '';
                          function deliverPaste(text) {
                            text = String(text).replace(/\r\n?|\n/g, ' ').replace(/ {2,}/g, ' ').trim();
                            if (!text) return;
                            if (TYPE_MODES.has(mode)) {
                              const a = [...input], add = [...text];
                              a.splice(caret, 0, ...add); caret += add.length; input = a.join('');
                              if (mode === 'find') { const p = page(); p.find = findHits(p); status = p.find.hits.length ? `Hit 1/${p.find.hits.length}` : 'No matches'; }
                              render();
                            } else if (mode === 'dev' && dt && dt.tab === 'console') {
                              const a = [...dt.input], add = [...text];
                              a.splice(dt.caret2, 0, ...add); dt.caret2 += add.length; dt.input = a.join('');
                              render();
                            } else if (mode === 'normal') submit(text);
                          }
                          function feed(s) {
                            for (;;) {
                              if (pasteOn) {
                                const e = s.indexOf('\x1b[201~');
                                if (e < 0) { pasteAcc = (pasteAcc + s).slice(-65536); return; }
                                pasteAcc += s.slice(0, e); s = s.slice(e + 6);
                                pasteOn = false; deliverPaste(pasteAcc); pasteAcc = '';
                                continue;
                              }
                              const b = s.indexOf('\x1b[200~');
                              if (b < 0) break;
                              if (b) keys.write(s.slice(0, b));
                              s = s.slice(b + 6);
                              pasteOn = true;
                            }
                            if (s) keys.write(s);
                          }
                          process.stdin.on('data', chunk => {
                            const s = chunk.toString()
                            .replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, k) => { if (k === 'M') mouse(+b, +x, +y); return ''; })
                            .replace(/\x1b\[([46]);(\d+);(\d+)t/g, (_, type, h, w) => {
                              if (+h && +w) cell = type === '6' ? { w: +w, h: +h } : { w: Math.floor(w / out.columns), h: Math.floor(h / out.rows) };
                              return '';
                            });
                            feed(s);
                          });
                          out.on('resize', () => { clearImage(); out.write('\x1b[2J\x1b[14t\x1b[16t'); render();
                            clearTimeout(resizing); resizing = setTimeout(() => { if (page().web) reread(); }, 500); });
                          let resizing;
                          setInterval(tick, 130);
                          setInterval(() => {   // marquee: scroll tab titles that are too long
                            marq++;
                            if (!barLong || !tabs.length || ['menu', 'dev', 'view', 'pick'].includes(mode)) return;
                            out.write('\x1b7\x1b[1;1H' + tabBar(out.columns || 80) + '\x1b[K\x1b8');
                          }, 300);
                          // wipe images a previous session may have left on screen, enter the alt screen
                          // and wipe again (some terminals keep kitty image placements across the switch)
                          out.write('\x1b_Ga=d,d=A,q=2\x1b\\\x1b[?1049h\x1b_Ga=d,d=A,q=2\x1b\\\x1b[2J\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[14t\x1b[16t');
                          process.on('exit', chrome.kill);
                          // download progress from Chromium
                          let dlName = '', dlLast = 0;
                          chrome.downloadHook((st, name, got, total) => {
                            if (st === 'begin') dlName = name || 'download';
                            const kb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
                            status = st === 'completed' ? `Saved ${dlName} to ~/Downloads`
                            : st === 'canceled' ? 'Download canceled'
                            : st === 'begin' ? `Downloading ${dlName}...`
                            : `Downloading ${dlName}  ${kb(got)}${total ? ' / ' + kb(total) : ''}`;
                            if (Date.now() - dlLast > 250) { dlLast = Date.now(); render(); }
                          });
                          const restored = restoreSession();
                          if (privArg || !restored) newTab(privArg);
                          render();
                          wake(tab());
                          if (args.length) submit(args.join(' '));
