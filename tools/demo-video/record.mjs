// m4ker 시연 영상 녹화
// 실제 화면(m4ker_input.html)을 헤드리스 Chrome으로 조작하면서 화면을 녹화해 mp4로 만든다.
// 가짜인 것: 커서 화살표, 파일 카드 애니메이션, 타이핑 속도, 단계 자막.
// 진짜인 것: 파일 드롭·클릭·입력 이벤트, 서버 검색/생성 결과.
//
// 사용: node tools/demo-video/record.mjs <설정.json> [설정2.json ...]
// 설정 형식과 전체 절차: tools/demo-video/README.md
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.CDP_PORT || 9334);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const files = process.argv.slice(2);
if (!files.length) {
  console.error('사용: node tools/demo-video/record.mjs <설정.json> [설정2.json ...]');
  process.exit(2);
}
for (const file of files) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const here = dirname(resolve(file));
  // image/out은 설정 파일 기준 상대 경로도 허용
  const cfg = { ...raw, image: resolve(here, raw.image), out: resolve(here, raw.out) };
  try {
    console.log(JSON.stringify(await record(cfg)));
  } catch (err) {
    console.error(`[실패] ${file}: ${err.message}`);
    process.exitCode = 1;
  }
}

async function record(cfg) {
  const W = cfg.width || 1440, H = cfg.height || 900;
  // 앱 서버가 꺼져 있으면 Chrome을 띄우기 전에 바로 알려 줌
  try { await fetch(new URL('/api/health', cfg.url), { signal: AbortSignal.timeout(5000) }); }
  catch { throw new Error(`앱 서버(${new URL(cfg.url).origin})에 연결되지 않음. front_start.sh로 서버와 터널을 먼저 켜 주세요`); }
  mkdirSync(dirname(cfg.out), { recursive: true });
  const work = mkdtempSync(join(dirname(cfg.out), '.rec-'));
  const framesDir = join(work, 'frames'); mkdirSync(framesDir);

  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'profile')}`,
    `--window-size=${W},${H}`, '--no-first-run', '--hide-scrollbars', 'about:blank',
  ], { stdio: 'ignore' });
  // 어떤 경우에도 Chrome과 임시 폴더를 정리
  // Chrome이 완전히 꺼진 뒤 지우고, 정리 실패가 진짜 오류 메시지를 가리지 않게 함
  const cleanup = async () => {
    try { chrome.kill(); } catch {}
    await new Promise((r) => { if (chrome.exitCode !== null || chrome.signalCode) return r(); chrome.once('exit', r); setTimeout(r, 3000); });
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
    catch { console.error(`(임시 폴더 정리 실패, 지워도 됨: ${work})`); }
  };

  try {
    let wsUrl;
    for (let i = 0; i < 50 && !wsUrl; i++) {
      await sleep(200);
      try { wsUrl = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl; } catch {}
    }
    if (!wsUrl) throw new Error(`Chrome 디버깅 포트(${PORT})에 연결 못 함. CHROME_PATH/CDP_PORT 확인`);
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 0; const pending = new Map(); const frames = []; const errors = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === 'Page.screencastFrame') {
        const f = join(framesDir, `f${String(frames.length).padStart(6, '0')}.jpg`);
        writeFileSync(f, Buffer.from(m.params.data, 'base64'));
        frames.push({ file: f, t: m.params.metadata.timestamp });
        ws.send(JSON.stringify({ id: ++id, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId } }));
      }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description);
    });
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const js = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
    // 실패하면 화면 상태를 같이 출력 (어디서 막혔는지 바로 보이게)
    const waitFor = async (expr, ms = 120000) => {
      const t = Date.now();
      while (Date.now() - t < ms) { if (await js(expr)) return true; await sleep(200); }
      const st = await js(`JSON.stringify({ status: document.getElementById('makeStatus').textContent, preview: !!document.getElementById('preview').getAttribute('src'), prompt: document.getElementById('prompt').value, disabled: document.getElementById('generateBtn').disabled, msg: document.getElementById('resultMsg').textContent, refs: document.querySelectorAll('.ref-card').length })`);
      throw new Error('timeout: ' + expr + '\nstate: ' + st);
    };

    // ---------- 가짜 커서 · 파일 카드 · 자막 (실제 클릭은 CDP 마우스 이벤트로) ----------
    const OVERLAY = `
(() => {
  if (window.__demo) return;
  const style = document.createElement('style');
  style.textContent = \`
    #demo-cursor { position: fixed; left: 0; top: 0; width: 26px; height: 26px; z-index: 2147483647; pointer-events: none;
      transform: translate(-3px, -2px); filter: drop-shadow(0 2px 3px rgba(0,0,0,.35)); }
    .demo-ripple { position: fixed; z-index: 2147483646; pointer-events: none; width: 16px; height: 16px; margin: -8px 0 0 -8px;
      border-radius: 50%; background: rgba(90,63,216,.35); animation: demoRipple .55s ease-out forwards; }
    @keyframes demoRipple { to { transform: scale(4); opacity: 0; } }
    #demo-file { position: fixed; z-index: 2147483645; pointer-events: none; width: 150px; padding: 8px; border-radius: 12px;
      background: #fff; box-shadow: 0 18px 40px -12px rgba(36,18,95,.45); font: 600 12px Pretendard, sans-serif; color: #24125f;
      transition: opacity .3s; }
    #demo-file img { display: block; width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 8px; margin-bottom: 6px; }
    #demo-caption { position: fixed; left: 50%; top: 22px; transform: translateX(-50%); z-index: 2147483644; pointer-events: none;
      padding: 10px 18px; border-radius: 999px; background: rgba(36,18,95,.88); color: #fff; font: 600 15px Pretendard, sans-serif;
      opacity: 0; transition: opacity .35s; white-space: nowrap; }
    #demo-note { position: fixed; z-index: 2147483644; pointer-events: none; white-space: nowrap; padding: 10px 14px; border-radius: 12px;
      background: rgba(36,18,95,.92); color: #fff; font: 600 14px/1.45 Pretendard, sans-serif; box-shadow: 0 12px 30px -10px rgba(36,18,95,.5);
      opacity: 0; transition: opacity .3s; }
    /* 스포트라이트: 지금 다루는 부분만 밝게, 나머지는 어둡게 + 큰 설명 글씨 */
    #demo-spot { position: fixed; z-index: 2147483643; pointer-events: none; border-radius: 18px; left: 50%; top: 50%; width: 0; height: 0;
      box-shadow: 0 0 0 200vmax rgba(18,10,40,0); outline: 3px solid rgba(255,255,255,0); outline-offset: 0;
      transition: left .7s ease-in-out, top .7s ease-in-out, width .7s ease-in-out, height .7s ease-in-out, box-shadow .5s ease, outline-color .5s ease; }
    #demo-spot.on { box-shadow: 0 0 0 200vmax rgba(18,10,40,.55); outline-color: #fff; }
    #demo-spottext { position: fixed; z-index: 2147483644; pointer-events: none; color: #fff; max-width: 1200px; opacity: 0;
      font-family: Pretendard, 'Apple SD Gothic Neo', 'Noto Sans CJK KR', sans-serif; text-shadow: 0 2px 14px rgba(10,5,30,.55);
      transition: opacity .5s ease, left .7s ease-in-out, top .7s ease-in-out; }
    #demo-spottext .k { font-size: 16px; font-weight: 800; letter-spacing: 3px; opacity: .8; margin-bottom: 8px; }
    #demo-spottext .t { font-size: 38px; font-weight: 800; letter-spacing: -.5px; line-height: 1.25; }
    #demo-spottext .s { font-size: 24px; font-weight: 600; line-height: 1.45; margin-top: 10px; opacity: .95; }\`;
  document.head.appendChild(style);
  const c = document.createElement('div');
  c.id = 'demo-cursor';
  c.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 11.5-6.6.9 3.9 7.6-2.8 1.4-3.9-7.7L4 20z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  document.body.appendChild(c);
  const cap = document.createElement('div'); cap.id = 'demo-caption'; document.body.appendChild(cap);
  if (window.__demoDimOn && location.pathname.endsWith(window.__demoDimOn)) {
    const s0 = document.createElement('div'); s0.id = 'demo-spot'; s0.className = 'on'; s0.style.transition = 'none'; document.body.appendChild(s0);
  }
  window.__demo = {
    move(x, y) { c.style.left = x + 'px'; c.style.top = y + 'px'; },
    ripple(x, y) { const r = document.createElement('div'); r.className = 'demo-ripple'; r.style.left = x + 'px'; r.style.top = y + 'px'; document.body.appendChild(r); setTimeout(() => r.remove(), 700); },
    file(src, name, x, y) { let f = document.getElementById('demo-file'); if (!f) { f = document.createElement('div'); f.id = 'demo-file'; f.innerHTML = '<img><span></span>'; document.body.appendChild(f); }
      f.querySelector('img').src = src; f.querySelector('span').textContent = name; f.style.left = (x - 20) + 'px'; f.style.top = (y - 20) + 'px'; f.style.opacity = 1; },
    dropFile() { const f = document.getElementById('demo-file'); if (f) { f.style.opacity = 0; setTimeout(() => f.remove(), 350); } },
    caption(t) { cap.textContent = t; cap.style.opacity = t ? 1 : 0; },
    // 커서 옆 설명 말풍선 (오른쪽에 자리가 없으면 왼쪽에)
    note(t, x, y) { let n = document.getElementById('demo-note'); if (!n) { n = document.createElement('div'); n.id = 'demo-note'; document.body.appendChild(n); }
      if (!t) { n.style.opacity = 0; return; }
      n.textContent = t; const w = n.offsetWidth; const left = x + 28 + w > innerWidth - 16 ? x - 28 - w : x + 28; n.style.left = left + 'px'; n.style.top = (y - 66) + 'px'; n.style.opacity = 1; },
    // 스포트라이트: sel 요소만 밝게 비추고 위나 아래에 큰 설명. 'field:#id'는 그 입력의 칸 전체(라벨·설명 포함)
    // 가까운 곳으로는 밝은 영역이 미끄러지듯 이동, 먼 곳(또는 처음)으로는 바로 옮김. 글씨는 사라졌다가 자리를 잡은 뒤 나타남
    spot(sel, title, sub, kicker) {
      let s = document.getElementById('demo-spot'), tx = document.getElementById('demo-spottext');
      if (!s) { s = document.createElement('div'); s.id = 'demo-spot'; document.body.appendChild(s); }
      if (!tx) { tx = document.createElement('div'); tx.id = 'demo-spottext'; tx.innerHTML = '<div class="k"></div><div class="t"></div><div class="s"></div>'; document.body.appendChild(tx); }
      cancelAnimationFrame(window.__spotRaf || 0);
      for (const k of ['__spotT', '__spotT2', '__spotT3']) clearTimeout(window[k] || 0);
      const FADE = 'box-shadow .4s ease, outline-color .4s ease';
      const GEO = 'left .6s ease-in-out, top .6s ease-in-out, width .6s ease-in-out, height .6s ease-in-out, ';
      tx.style.transition = 'opacity .25s ease'; tx.style.opacity = 0;
      if (!sel) { s.style.transition = FADE; s.classList.remove('on'); tx.dataset.shown = ''; return; }
      const find = () => {
        if (sel.indexOf('field:') === 0) {
          const e = document.querySelector(sel.slice(6)); if (!e) return null;
          const opt = e.closest('label, .opt'); if (opt) return opt;
          let f = e; while (f && f.getBoundingClientRect().width < 250) f = f.parentElement; return f;
        }
        return document.querySelector(sel);
      };
      const pad = 14, gap = 26;
      const el0 = find(); const r0 = el0 && el0.getBoundingClientRect();
      const wasOn = s.classList.contains('on');
      const ow = parseFloat(s.style.width) || 0, oh = parseFloat(s.style.height) || 0;
      const ox = (parseFloat(s.style.left) || 0) + ow / 2, oy = (parseFloat(s.style.top) || 0) + oh / 2;
      const far = !wasOn || !r0 || ow < 2 || Math.hypot(r0.left + r0.width / 2 - ox, r0.top + r0.height / 2 - oy) > 450;
      s.style.transition = far ? FADE : GEO + FADE;
      const hadText = tx.dataset.shown === '1';
      let textReady = false;
      const swap = () => {
        tx.querySelector('.k').textContent = kicker || ''; tx.querySelector('.k').style.display = kicker ? '' : 'none';
        tx.querySelector('.t').textContent = title || '';
        tx.querySelector('.s').textContent = sub || ''; tx.querySelector('.s').style.display = sub ? '' : 'none';
        textReady = true;
      };
      if (hadText) window.__spotT2 = setTimeout(swap, 250); else swap();
      const tick = () => {
        const el = find();
        if (el) {
          const r = el.getBoundingClientRect();
          s.style.left = (r.left - pad) + 'px'; s.style.top = (r.top - pad) + 'px';
          s.style.width = (r.width + pad * 2) + 'px'; s.style.height = (r.height + pad * 2) + 'px';
          if (textReady) {
            const th = tx.offsetHeight, tw = tx.offsetWidth;
            let top;
            if (r.top - pad - gap - th >= 20) top = r.top - pad - gap - th;
            else if (r.bottom + pad + gap + th <= innerHeight - 20) top = r.bottom + pad + gap;
            else top = 24;
            tx.style.top = top + 'px';
            tx.style.left = Math.max(32, Math.min(r.left - pad, innerWidth - tw - 32)) + 'px';
          }
        }
        window.__spotRaf = requestAnimationFrame(tick);
      };
      tick();
      s.classList.add('on');
      // 이동이 끝난 뒤에는 위치 전환을 꺼서 스크롤을 지연 없이 따라가게
      window.__spotT = setTimeout(() => { s.style.transition = FADE; }, far ? 30 : 650);
      window.__spotT3 = setTimeout(() => { tx.style.transition = 'opacity .35s ease'; tx.style.opacity = 1; tx.dataset.shown = '1'; }, far ? (hadText ? 320 : 120) : 650);
    },
  };
})();`;

    let cur = { x: W * 0.62, y: H * 0.55 };
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    async function moveTo(x, y, ms = 700, extra = null) {
      const from = { ...cur }; const steps = Math.max(8, Math.round(ms / 16));
      for (let i = 1; i <= steps; i++) {
        const k = ease(i / steps);
        const px = from.x + (x - from.x) * k, py = from.y + (y - from.y) * k;
        await js(`__demo.move(${px},${py})${extra ? ';' + extra(px, py) : ''}`);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
        await sleep(ms / steps);
      }
      cur = { x, y };
    }
    const center = (selector, dy = 0) => js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 + ${dy} }; })()`);
    async function scrollIntoView(selector, block = 'center') {
      const need = await js(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return r.top < 70 || r.bottom > innerHeight - 70; })()`);
      if (!need) return;
      await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ behavior: 'smooth', block: '${block}' })`);
      await sleep(900);
    }
    async function click(selector, { dy = 0, pause = 250 } = {}) {
      await scrollIntoView(selector);
      const p = await center(selector, dy);
      await moveTo(p.x, p.y);
      await sleep(pause);
      await js(`__demo.ripple(${p.x},${p.y})`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(70);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(300);
    }
    // 한 글자씩, 사람처럼 약간 불규칙하게. 쉼표·마침표 뒤에는 잠깐 멈춤
    async function type(text, cps = 16) {
      for (const ch of text) {
        await send('Input.insertText', { text: ch });
        await sleep(1000 / cps * (ch === ' ' ? 0.6 : 0.8 + Math.random() * 0.5) + (/[,.]/.test(ch) ? 160 : 0));
      }
    }
    const caption = (t) => js(`__demo.caption(${JSON.stringify(t)})`);
    let stepNo = 0;
    const step = (t) => caption(`${++stepNo}. ${t}`);
    // spotlight: true면 자막 알약 대신 스포트라이트(대상만 밝게 + 큰 글씨)로 설명
    const SPOT = !!cfg.spotlight;
    const spot = (sel, title = '', sub = '', kicker = '') => js(`__demo.spot(${JSON.stringify(sel)}, ${JSON.stringify(title)}, ${JSON.stringify(sub)}, ${JSON.stringify(kicker)})`);
    // 단계 설명: 스포트라이트 모드면 sel을 비추고 STEP 번호를 위에 작게, 아니면 기존 자막
    // 'A: B' 형식이면 A는 큰 제목, B는 아래 설명. 바뀐 뒤 readMs 동안 읽을 시간을 줌
    const spotSay = async (sel, t, sub, kicker) => {
      if (!sub && t.includes(': ')) { const [a, ...b] = t.split(': '); t = a; sub = b.join(': '); }
      await spot(sel, t, sub, kicker); await sleep(cfg.readMs ?? 900);
    };
    const say = (sel, t, sub = '') => (SPOT ? spotSay(sel, t, sub, `STEP ${++stepNo}`) : step(t));
    // 단계 번호 없이 설명만 바꿀 때
    const tell = (sel, t, sub = '') => (SPOT ? spotSay(sel, t, sub, stepNo ? `STEP ${stepNo}` : '') : caption(t));
    // 기다리는 시간(서버 연결·검색·생성)은 영상에서 keepMs만 남기고 잘라 냄. trimWaits: false면 그대로 녹화
    const cuts = [];
    const squeeze = async (keepMs, fn) => {
      const t0 = Date.now() / 1000; const r = await fn(); const t1 = Date.now() / 1000;
      if (cfg.trimWaits !== false && t1 - t0 > keepMs / 1000) cuts.push([t0 + keepMs / 1000, t1]);
      return r;
    };
    const resultReady = `(() => { const i = document.querySelector('#resultFrame img'); return i && i.complete && i.naturalWidth > 0; })()`;

    // ---------- 시나리오 ----------
    await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    const dimOn = cfg.spotlight ? new URL(cfg.url).pathname.split('/').pop() : '';
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__demoDimOn = ${JSON.stringify(dimOn)}; document.addEventListener('DOMContentLoaded', () => { ${OVERLAY} })` });
    const inputReady = `window.__demo && !!document.getElementById('serverPill') && document.getElementById('serverPill').dataset.state !== 'checking'`;
    const screencast = () => send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    if (cfg.startUrl) {
      // 0) 시작 화면에서 시작하기를 눌러 입력 화면으로 이동 (선택, startUrl이 있을 때만)
      await send('Page.navigate', { url: cfg.startUrl });
      await waitFor(`window.__demo && document.readyState === 'complete'`, 30000);
      await js(`document.fonts.ready.then(() => true)`);
      await sleep(400);
      await screencast();
      await js(`__demo.move(${cur.x},${cur.y})`);
      await sleep(cfg.startHoldMs ?? 3500);   // 첫 화면 등장 애니메이션
      await tell('.hero-actions .btn-primary', '시작하기를 눌러 광고 만들기 시작');
      await sleep(900);
      await click('.hero-actions .btn-primary', { pause: 400 });
      await squeeze(SPOT ? 0 : 300, () => waitFor(`location.href.includes(${JSON.stringify(new URL(cfg.url).pathname.split('/').pop())}) && ${inputReady}`, 30000));
      await caption('');
      await screencast();   // 새 페이지에서도 녹화가 이어지도록 한 번 더 요청 (이미 켜져 있으면 그대로)
      await js(`__demo.move(${cur.x},${cur.y})`);
    } else {
      await send('Page.navigate', { url: cfg.url });
      await waitFor(inputReady, 30000);
    }
    if (!(await js(`document.getElementById('serverPill').dataset.state !== 'off'`))) throw new Error('화면이 서버에 연결되지 않음 (server.py가 켜져 있는지 확인)');
    await js(`document.fonts.ready.then(() => true)`);
    await sleep(SPOT ? 200 : 600);
    if (!cfg.startUrl) { await screencast(); await js(`__demo.move(${cur.x},${cur.y})`); }
    await sleep(cfg.startUrl ? (SPOT ? 300 : 700) : 1600);

    // 1) 이미지 끌어다 놓기 (실제 드롭 이벤트에 파일을 실어 보냄)
    await say('#drop', '제품 사진 추가');
    const imgData = 'data:image/png;base64,' + readFileSync(cfg.image).toString('base64');
    const name = basename(cfg.image);
    const start = { x: W - 120, y: H - 150 };
    await moveTo(start.x, start.y, 800);
    await js(`__demo.file(${JSON.stringify(imgData)}, ${JSON.stringify(name)}, ${start.x}, ${start.y})`);
    await sleep(350);
    const drop = await center('#drop');
    const dragData = { items: [], files: [cfg.image], dragOperationsMask: 1 };
    await moveTo(drop.x, drop.y, 1300, (x, y) => `__demo.file(document.querySelector('#demo-file img').src, ${JSON.stringify(name)}, ${x}, ${y})`);
    await send('Input.dispatchDragEvent', { type: 'dragEnter', x: drop.x, y: drop.y, data: dragData });
    await send('Input.dispatchDragEvent', { type: 'dragOver', x: drop.x, y: drop.y, data: dragData });
    await sleep(450);
    await send('Input.dispatchDragEvent', { type: 'drop', x: drop.x, y: drop.y, data: dragData });
    await js(`__demo.dropFile()`);
    if (!(await js(`!!document.getElementById('preview').getAttribute('src')`))) {
      // 드래그 이벤트가 안 먹는 환경이면 같은 파일을 input에 직접 넣음
      const doc = await send('DOM.getDocument');
      const node = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#imageInput' });
      await send('DOM.setFileInputFiles', { nodeId: node.result.nodeId, files: [cfg.image] });
      await js(`document.getElementById('imageInput').dispatchEvent(new Event('change', { bubbles: true }))`);
    }
    await sleep(1200);

    // 2) 프롬프트 타이핑
    await say('.prompt-box', '원하는 분위기 입력');
    await click('#prompt', { dy: -30 });
    await type(cfg.typed, cfg.cps ?? 16);
    await sleep(600);

    // 3) 예시 스타일 카드 (선택)
    if (cfg.styleCard != null) {
      await say('.styles', '예시 스타일 선택');
      await click(`.style-card:nth-child(${cfg.styleCard + 1})`);
      await sleep(1100);
    }

    // 세부 설정: 참고 강도. showSettings면 화면에서 슬라이더를 끌어내리는 장면까지 녹화
    if (cfg.adapterScale != null && cfg.showSettings) {
      const cur0 = await js(`+document.getElementById('adapterScale').value`);
      const same = Math.abs(cur0 - cfg.adapterScale) < 1e-6;
      // 값이 이미 같으면 끌지 않고 세부 설정 창만 보여 준다
      const setTitle = same ? '세부 설정에서 참고 강도 등 조절' : `세부 설정에서 참고 강도를 ${cfg.adapterScale}로 조절`;
      await say('#advanced', setTitle);
      await click('#advanced summary');
      await sleep(500);
      // 세부 설정 상자 전체가 화면에 들어오도록 스크롤
      await js(`document.getElementById('advanced').scrollIntoView({ behavior: 'smooth', block: 'center' })`);
      await sleep(1000);
      await scrollIntoView('#adapterScale');
      const r = await js(`(() => { const e = document.getElementById('adapterScale'); const b = e.getBoundingClientRect(); return { l: b.left + 8, w: b.width - 16, y: b.top + b.height / 2, v: +e.value }; })()`);
      const sx = r.l + r.w * r.v, tx = r.l + r.w * cfg.adapterScale;
      if (same) {
        await moveTo(sx, r.y, 700);
        if (SPOT) {
          // 'A: B' 형식이면 A를 큰 제목, B를 설명으로
          const [nt, ...rest] = (cfg.settingsNote || setTitle).split(': ');
          await tell('field:#adapterScale', nt, rest.join(': '));
        } else if (cfg.settingsNote) await js(`__demo.note(${JSON.stringify(cfg.settingsNote)}, ${sx}, ${r.y})`);
        await sleep(cfg.settingsHoldMs ?? 2500);
        if (!SPOT && cfg.settingsNote) { await js(`__demo.note('', 0, 0)`); await sleep(300); }
      } else {
      await moveTo(sx, r.y, 600);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: r.y, button: 'left', clickCount: 1 });
      for (let i = 1; i <= 20; i++) {
        const x = sx + (tx - sx) * i / 20;
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: r.y, button: 'left', buttons: 1 });
        await js(`__demo.move(${x},${r.y})`);
        await sleep(35);
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: r.y, button: 'left', clickCount: 1 });
      // 끌기 오차와 상관없이 정확한 값으로 맞춤
      await js(`(() => { const s = document.getElementById('adapterScale'); s.value = ${cfg.adapterScale}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      cur = { x: tx, y: r.y };
      await sleep(900);
      }
      // 스포트라이트에서는 세부 설정을 닫는 장면 없이 바로 다음 단계로
      if (!SPOT) { await click('#advanced summary'); await sleep(400); }
    } else if (cfg.adapterScale != null) {
      await js(`(() => { const s = document.getElementById('adapterScale'); s.value = ${cfg.adapterScale}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    }

    // 4) 생성하기 → 검색 Top-5 → 생성 결과
    if (SPOT) await scrollIntoView('#generateBtn');
    await say('#generateBtn', '생성하기를 누르면 비슷한 광고 스타일부터 검색');
    await click('#generateBtn');
    // 검색하는 동안 화면이 결과 영역으로 내려가므로 비추는 곳도 같이 옮김
    // 결과 영역이 화면에 들어와 있을 때만 비추는 곳을 옮김 (화면 밖이면 버튼에 그대로)
    if (SPOT) { await sleep(400); if (await js(`document.getElementById('results').getBoundingClientRect().top < innerHeight - 250`)) await tell('#results', '생성하기를 누르면 비슷한 광고 스타일부터 검색'); }
    await squeeze(cfg.searchKeepMs ?? 1500, () => waitFor(`document.querySelectorAll('.ref-card img').length === 5 && [...document.querySelectorAll('.ref-card img')].every(i => i.complete && i.naturalWidth)`));
    await js(`document.getElementById('results').scrollIntoView({ behavior: 'smooth', block: 'start' })`);
    await sleep(900);
    await tell('section[aria-labelledby="step4"]', '찾은 스타일을 참고해 광고 이미지 생성 중');
    await squeeze(cfg.genKeepMs ?? 2500, async () => { await waitFor(`!document.getElementById('generateBtn').disabled`, 300000); await waitFor(resultReady, 120000); });
    await tell('section[aria-labelledby="step5"]', '생성 완료: 제품은 그대로, 배경만 새로 생성');
    let rf = await center('#resultFrame');
    await moveTo(rf.x + 120, rf.y + 140, 900);
    await sleep(2600);

    // 5) 다른 참조를 골라 다시 생성 (선택, pick = 0부터 센 순위)
    if (cfg.pick != null && cfg.pick !== 0) {
      const pickTitle = `다른 스타일(${cfg.pick + 1}위)을 골라 다시 생성`;
      await say(`.ref-card:nth-child(${cfg.pick + 1})`, pickTitle);
      await click(`.ref-card:nth-child(${cfg.pick + 1})`);
      await sleep(700);
      // 생성하기 버튼까지 먼저 스크롤한 뒤 그 버튼을 비춤 (밝은 영역이 화면을 떠다니지 않게)
      if (SPOT) { await scrollIntoView('#generateBtn'); await tell('#generateBtn', pickTitle); }
      await click('#generateBtn');
      await js(`document.getElementById('results').scrollIntoView({ behavior: 'smooth', block: 'start' })`);
      await sleep(500);
      if (SPOT) await tell('#results', `${cfg.pick + 1}위 스타일을 참고해 다시 생성 중`);
      await squeeze(cfg.genKeepMs ?? 2500, async () => { await waitFor(`!document.getElementById('generateBtn').disabled`, 300000); await waitFor(resultReady, 120000); });
      // 고른 참고 사진과 결과가 같이 보이도록 결과 영역 전체를 비춤
      await tell('#results', cfg.pickCaption || '새 스타일로 생성 완료');
      rf = await center('#resultFrame');
      await moveTo(rf.x + 120, rf.y + 140, 900);
      await sleep(cfg.pickHoldMs ?? 2800);
    }
    if (SPOT) await spot(null); else await caption('');
    await sleep(1200);
    await send('Page.stopScreencast');
    await sleep(300);
    const resultMsg = await js(`document.getElementById('resultMsg').textContent`);
    ws.close();
    if (!frames.length) throw new Error('녹화된 프레임이 없음');

    // ---------- 프레임 → mp4 (프레임 시각 그대로 이어 붙여 실제 속도 유지) ----------
    // 잘라 낸 구간만큼 뒤 프레임의 시각을 당김 (구간 안 프레임은 길이가 거의 0이 되어 사라짐)
    const shift = (t) => cuts.reduce((acc, [a, b]) => acc + Math.max(0, Math.min(t, b) - a), 0);
    for (const f of frames) f.t2 = f.t - shift(f.t);
    const list = frames.map((f, i) => {
      const d = (i < frames.length - 1 ? Math.max(0.001, frames[i + 1].t2 - f.t2) : 1.5) / (cfg.speed || 1);
      return `file '${f.file}'\nduration ${d.toFixed(4)}`;
    }).join('\n') + `\nfile '${frames.at(-1).file}'\n`;
    writeFileSync(join(work, 'list.txt'), list);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(work, 'list.txt'),
      '-vf', 'fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-movflags', '+faststart', cfg.out]);
    return { out: cfg.out, frames: frames.length, seconds: +((frames.at(-1).t2 - frames[0].t2) / (cfg.speed || 1)).toFixed(1), cutSeconds: +cuts.reduce((a, [x, y]) => a + y - x, 0).toFixed(1), resultMsg, errors };
  } finally {
    await cleanup();
  }
}
