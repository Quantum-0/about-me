// Scroll behaviour of the real page (index.html) under headless
// Chromium / Firefox / WebKit.
//
//   node run.mjs                       # all browsers, all scenario groups
//   node run.mjs chromium firefox      # subset of browsers
//   node run.mjs --only=wheel,key      # scenario groups: wheel, trackpad, sequence, key, nav, touch, layout, compact
//   node run.mjs --headed              # real windows instead of headless
//   node run.mjs --json=report/run.json
//
// Every scenario starts from a known scene, replays one user input and then
// watches scrollY for 3s. The verdict is in the words the users used:
// НЕ ДВИГАЕТСЯ / НЕДОКРУЧИВАЕТСЯ / ПРОЛЕТАЕТ / МЕЖДУ СЦЕНАМИ / РИВОК НАЗАД ...
import { chromium, firefox, webkit } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { RECORDER, analyzeTrajectory, notchGestures, pageState, playWheel, printTable, sleep, startRecording, startServer, stopRecording, summarizeWheelLog, trackpadGesture, trackpadSequence, verdict } from './lib.mjs';

const args = process.argv.slice(2);
const BROWSERS = { chromium, firefox, webkit };
const wanted = args.filter(a => a in BROWSERS);
const only = args.find(a => a.startsWith('--only='))?.slice(7).split(',');
const headed = args.includes('--headed');
const jsonOut = args.find(a => a.startsWith('--json='))?.slice(7);
const SETTLE_MS = 3000;
// stand-in for scenarios that legitimately move in several hops (dots, resize)
const MOTIONLESS = { moves: 0, reversals: 0, overshootScenes: 0, excursionScenes: 0, settleMs: 0 };

const { server, url } = await startServer();
const report = {};

// ---- input helpers

// Chromium: raw CDP dispatch without awaiting each round trip, so a gesture
// keeps its 16ms cadence (page.mouse.wheel stretches it to ~25ms/event).
let lastSendMs = 0;
async function playWheelFast(page, cdp, steps, position) {
  const viewport = page.viewportSize();
  const x = position?.x ?? Math.round(viewport.width / 2);
  const y = position?.y ?? Math.round(viewport.height / 2);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const t0 = Date.now();
  for (const step of steps) {
    if (step.delayMs) await sleep(step.delayMs);
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: step.dx || 0, deltaY: step.dy, modifiers: step.modifiers || 0 });
  }
  lastSendMs = Date.now() - t0;
  await sleep(100);
}

const wheel = (steps, position) => async ({ page, cdp, browserName }) => {
  if (browserName === 'chromium') await playWheelFast(page, cdp, steps, position);
  else await playWheel(page, steps, position);
};

const key = (keyOrPress) => async ({ page }) => {
  if (Array.isArray(keyOrPress)) {
    // [key, count, gapMs]: emulates holding a key with OS auto-repeat
    const [k, count, gap] = keyOrPress;
    for (let i = 0; i < count; i++) {
      await page.keyboard.down(k);
      await sleep(gap);
    }
    await page.keyboard.up(k);
  } else {
    await page.keyboard.press(keyOrPress);
  }
};

const holdKeyWhileWheel = (modifier, steps) => async ({ page, cdp, browserName }) => {
  await page.keyboard.down(modifier);
  await wheel(steps)({ page, cdp, browserName });
  await page.keyboard.up(modifier);
};

const carouselCenter = page => page.evaluate(() => {
  const r = document.querySelector('#scene-4 .carousel-track').getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
});

const carouselScrollLeft = page => page.evaluate(() => Math.round(document.querySelector('#scene-4 .carousel-track').scrollLeft));

// Chromium only: a finger tap through the compositor, at the centre of the
// first element matching `selector`. Not locator.tap(): its scroll-into-view
// can displace the page while the scene's entrance animation is still running,
// and the page's settle check then reads that as a swipe and changes scene.
async function touchTap(page, selector, index = 0) {
  const box = await page.locator(selector).nth(index).boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

// Chromium only: a real finger through the compositor — touch down, move
// `distance` px over `moveMs` (dragging slowly gives no fling, a quick
// flick does), lift. yDistance > 0 drags the content down (previous scene).
async function touchSwipe(page, cdp, { distance = -300, moveMs = 120 } = {}) {
  // the finger starts in the lower half of the screen, whatever its height
  const { width, height } = page.viewportSize();
  const x = Math.round(width / 2);
  const y = Math.round(height * 0.7);
  const steps = Math.max(2, Math.round(moveMs / 16));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + distance * i / steps }] });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(50);
}

// ---- scenario runner

async function withPage(browser, browserName, viewport, opts, fn) {
  const context = await browser.newContext({
    viewport,
    hasTouch: opts?.hasTouch,
    isMobile: browserName === 'chromium' ? opts?.isMobile : undefined,
    deviceScaleFactor: opts?.dsf
  });
  await context.addInitScript(RECORDER);
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(400);
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null;
  try {
    return await fn({ context, page, cdp, browserName });
  } finally {
    await context.close();
  }
}

// Puts the page on a scene (1-based) through the site's own navigation
// (side dots on desktop, instant scroll on mobile) and checks it is aligned.
async function goToScene(page, scene, mobile) {
  if (scene > 1) {
    if (mobile) {
      await page.evaluate(s => window.scrollTo({ top: (s - 1) * window.innerHeight, behavior: 'instant' }), scene);
      await page.waitForTimeout(500);
    } else {
      await page.click(`.side-dot[data-target="scene-${scene}"]`);
      await page.waitForTimeout(1600);
      // leave no focused button behind: Space on a focused control must
      // activate it, not scroll the page
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
    }
  }
  const state = await pageState(page);
  return { ...state, sceneIndex: Math.round(state.y / state.sceneH), startOffset: state.offset };
}

async function runScenario(browser, browserName, viewport, sc, opts = {}) {
  const result = { name: sc.name, group: sc.group };
  try {
    await withPage(browser, browserName, viewport, opts, async ctx => {
      const { page } = ctx;
      const start = await goToScene(page, sc.from ?? 1, opts.mobile);
      await startRecording(page);
      const extra = (await sc.act(ctx)) ?? {};
      const inputEnd = await page.evaluate(() => performance.now());
      await page.waitForTimeout(sc.settleMs ?? SETTLE_MS);
      const rec = await stopRecording(page);
      const end = await pageState(page);
      const delta = Math.round(end.y / end.sceneH) - Math.round(start.y / start.sceneH);
      const trajectory = analyzeTrajectory(rec.frames, inputEnd, end.sceneH);
      const wheelLog = summarizeWheelLog(rec.wheel);
      // when the site's handler fired, relative to the first wheel event
      const firstWheelT = rec.wheel[0]?.t;
      const preventedAt = rec.wheel.filter(w => w.prevented).map(w => `${Math.round(w.t - firstWheelT)}ms`);
      const gestureMs = rec.wheel.length > 1 ? Math.round(rec.wheel.at(-1).t - firstWheelT) : 0;
      const dts = rec.frames.slice(1).map((f, i) => f.t - rec.frames[i].t).sort((a, b) => a - b);
      const frameDt = dts[Math.floor(dts.length / 2)]?.toFixed(1);
      const keys = rec.key.map(k => k.key + (k.repeat ? '(r)' : ''));
      Object.assign(result, {
        from: Math.round(start.y / start.sceneH) + 1,
        to: Math.round(end.y / end.sceneH) + 1,
        delta,
        startOffset: Math.round(start.startOffset),
        offset: Math.round(end.offset),
        trajectory,
        wheel: wheelLog,
        preventedAt,
        gestureMs,
        sentMs: browserName === 'chromium' ? lastSendMs : null,
        frameDt,
        keys: [...new Set(keys)].join(','),
        snapOffAtEnd: end.snapOff,
        extra
      });
      const [min, max] = sc.expect ?? [delta, delta];
      result.expect = sc.expect;
      // distance expectations, in the users' words; |delta| decides the verb
      const shown = value => `${value > 0 ? '+' : ''}${value}`;
      const off = expected => delta === 0 ? 'НЕ ДВИГАЕТСЯ'
        : Math.sign(delta) !== Math.sign(expected) ? `НЕ ТУДА (${shown(delta)} вместо ${shown(expected)})`
        : Math.abs(delta) > Math.abs(expected) ? `ПРОЛЕТАЕТ (${shown(delta)} вместо ${shown(expected)})`
        : `НЕДОКРУЧИВАЕТСЯ (${shown(delta)} вместо ${shown(expected)})`;
      let distanceNote = null;
      if (min === max ? delta !== min : delta > max || delta < min) distanceNote = off(min === max ? min : delta > max ? max : min);
      result.notes = verdict({ delta, offset: end.offset, trajectory: sc.multi ? MOTIONLESS : trajectory, snapOffAtEnd: end.snapOff, expectedDelta: null });
      if (distanceNote) result.notes.push(distanceNote);
      if (Math.abs(start.startOffset) > 1) result.notes.unshift(`СТАРТ НЕ ВЫРОВНЕН (${Math.round(start.startOffset)}px)`);
    });
  } catch (error) {
    result.notes = ['ERROR: ' + String(error.message || error).split('\n')[0]];
  }
  return result;
}

// ---- scenario groups

const notches = (n, gap) => notchGestures(n, gap);

const desktopScenarios = (browserName) => {
  const wheelAt = (position) => async ctx => {
    const center = await carouselCenter(ctx.page);
    await wheel(notches(1, 0), center)(ctx);
  };
  return [
    { group: 'wheel', name: '1 notch, from scene 1', from: 1, expect: [1, 1], act: wheel(notches(1, 0)) },
    { group: 'wheel', name: '1 notch up, from scene 4', from: 4, expect: [-1, -1], act: wheel(notches(1, 0).map(s => ({ ...s, dy: -s.dy }))) },
    { group: 'wheel', name: '1 notch down at the last scene', from: 7, expect: [0, 0], act: wheel(notches(1, 0)) },
    { group: 'wheel', name: '1 notch up at the first scene', from: 1, expect: [0, 0], act: wheel(notches(1, 0).map(s => ({ ...s, dy: -s.dy }))) },
    { group: 'wheel', name: '3 notches @250ms', from: 1, expect: [1, 3], act: wheel(notches(3, 250)) },
    { group: 'wheel', name: '6 notches @150ms (fast spin)', from: 1, expect: [1, 6], act: wheel(notches(6, 150)) },
    { group: 'wheel', name: '1 notch over the scene-4 carousel', from: 4, expect: [1, 1], act: wheelAt() },
    { group: 'wheel', name: 'horizontal swipe over the carousel', from: 4, expect: [0, 0], act: async ctx => { await wheel(Array.from({ length: 25 }, (_, i) => ({ dx: 30, dy: 0, delayMs: i ? 16 : 0 })), await carouselCenter(ctx.page))(ctx); return { carouselScrollLeft: await carouselScrollLeft(ctx.page) }; } },
    { group: 'wheel', name: 'ctrl+wheel (pinch zoom gesture)', from: 3, expect: [0, 0], act: holdKeyWhileWheel('Control', notches(5, 60).map(s => ({ ...s, dy: 12, modifiers: 2 }))) },
    { group: 'trackpad', name: 'gentle swipe (all deltas < 8px)', from: 1, expect: [1, 1], act: wheel(trackpadGesture('gentle')) },
    { group: 'trackpad', name: 'slow start, then accelerates', from: 1, expect: [1, 1], act: wheel(trackpadGesture('slowStart')) },
    { group: 'trackpad', name: 'normal flick (~1.4 viewport of delta)', from: 1, expect: [1, 1], act: wheel(trackpadGesture('normal')) },
    { group: 'trackpad', name: 'strong flick (~4 viewports of delta)', from: 1, expect: [1, 1], act: wheel(trackpadGesture('strong')) },
    { group: 'trackpad', name: 'normal flick up, from scene 5', from: 5, expect: [-1, -1], act: wheel(trackpadGesture('normal', -1)) },
    { group: 'trackpad', name: 'strong flick up, from scene 5', from: 5, expect: [-1, -1], act: wheel(trackpadGesture('strong', -1)) },
    { group: 'trackpad', name: 'macBook flick (3s tail of half-pixels)', from: 1, expect: [1, 1], act: wheel(trackpadGesture('mac')) },
    { group: 'trackpad', name: 'slow lift-off, inertia faster than the finger', from: 1, expect: [1, 1], act: wheel(trackpadGesture('lateLift')) },
    { group: 'trackpad', name: 'slow deliberate drag (no inertia)', from: 1, expect: [1, 1], act: wheel(trackpadGesture('drag')) },
    // flicks in a row, the next one starting inside the previous momentum:
    // one scene per flick, whatever the pace
    { group: 'sequence', name: '3 normal flicks @600ms', from: 1, expect: [3, 3], multi: true, act: wheel(trackpadSequence(['normal', 'normal', 'normal'], 600)) },
    { group: 'sequence', name: '3 normal flicks @1000ms', from: 1, expect: [3, 3], multi: true, act: wheel(trackpadSequence(['normal', 'normal', 'normal'], 1000)) },
    { group: 'sequence', name: '4 macBook flicks @700ms', from: 1, expect: [4, 4], multi: true, act: wheel(trackpadSequence(['mac', 'mac', 'mac', 'mac'], 700)) },
    { group: 'sequence', name: 'strong then gentle @500ms', from: 1, expect: [2, 2], multi: true, act: wheel(trackpadSequence(['strong', 'gentle'], 500)) },
    { group: 'sequence', name: 'gentle then normal @400ms', from: 1, expect: [2, 2], multi: true, act: wheel(trackpadSequence(['gentle', 'normal'], 400)) },
    { group: 'sequence', name: 'down, down, up @800ms (reversal inside momentum)', from: 3, expect: [1, 1], multi: true, act: wheel(trackpadSequence(['normal', 'normal', 'normal'], 800, [1, 1, -1])) },
    { group: 'sequence', name: '5 notches @600ms (a pause between each)', from: 1, expect: [5, 5], multi: true, act: wheel(notches(5, 600)) },
    // a short window (laptop screen minus the browser chrome and the dock):
    // compact layout, scenes are `overflow-y: auto` even where nothing overflows
    { group: 'compact', name: '1 notch, 1440x700', viewport: { width: 1440, height: 700 }, from: 1, expect: [1, 1], act: wheel(notches(1, 0)) },
    { group: 'compact', name: 'macBook flick, 1440x700', viewport: { width: 1440, height: 700 }, from: 1, expect: [1, 1], act: wheel(trackpadGesture('mac')) },
    { group: 'compact', name: '3 normal flicks @600ms, 1440x700', viewport: { width: 1440, height: 700 }, from: 1, expect: [3, 3], multi: true, act: wheel(trackpadSequence(['normal', 'normal', 'normal'], 600)) },
    { group: 'compact', name: 'ArrowDown, 1440x700', viewport: { width: 1440, height: 700 }, from: 1, expect: [1, 1], act: key('ArrowDown') },
    // 1366x657: scenes 4-6 overflow and scroll inside first. Chromium latches the
    // notch to the scene and drops what does not fit (1 notch = inner scroll
    // only); Firefox and WebKit hand the rest of the notch to the page, and
    // the settle takes it on to the next scene — either is fine, nothing in between.
    { group: 'compact', name: '1 notch at scene 4, 1366x657 (inner scroll first)', viewport: { width: 1366, height: 657 }, from: 4, expect: [0, 1], multi: true, act: wheel(notches(1, 0)) },
    { group: 'compact', name: 'normal flick at scene 4, 1366x657', viewport: { width: 1366, height: 657 }, from: 4, expect: [0, 1], multi: true, act: wheel(trackpadGesture('normal')) },
    { group: 'compact', name: '3 notches @600ms at scene 4, 1366x657', viewport: { width: 1366, height: 657 }, from: 4, expect: [1, 3], multi: true, act: wheel(notches(3, 600)) },
    { group: 'key', name: 'ArrowDown', from: 2, expect: [1, 1], act: key('ArrowDown') },
    { group: 'key', name: 'ArrowUp', from: 4, expect: [-1, -1], act: key('ArrowUp') },
    { group: 'key', name: 'PageDown', from: 2, expect: [1, 1], act: key('PageDown') },
    { group: 'key', name: 'PageUp', from: 4, expect: [-1, -1], act: key('PageUp') },
    { group: 'key', name: 'Space', from: 2, expect: [1, 1], act: key('Space') },
    { group: 'key', name: 'Shift+Space (browser convention: up)', from: 4, expect: [-1, -1], act: key('Shift+Space') },
    { group: 'key', name: 'End', from: 1, expect: [6, 6], act: key('End') },
    { group: 'key', name: 'Home', from: 5, expect: [-4, -4], act: key('Home') },
    { group: 'key', name: 'hold ArrowDown 1s (auto-repeat)', from: 1, expect: [1, 6], act: key(['ArrowDown', 30, 33]) },
    { group: 'nav', name: 'side dots 3 → 6 → 2 → 7 → 1', from: 1, expect: null, multi: true, settleMs: 1500, act: async ({ page }) => { const hops = []; for (const s of [3, 6, 2, 7, 1]) { await page.click(`.side-dot[data-target="scene-${s}"]`); await page.waitForTimeout(1700); const st = await pageState(page); hops.push(`${s}:${Math.round(st.y / st.sceneH) + 1}${Math.abs(st.offset) > 1 ? `(off ${Math.round(st.offset)}px)` : ''}`); } return { hops: hops.join(' ') }; } },
    { group: 'nav', name: 'window resize 900 → 700 → 900 at scene 4', from: 4, expect: [0, 0], multi: true, settleMs: 1200, act: async ({ page }) => { const out = []; await page.setViewportSize({ width: 1440, height: 700 }); await page.waitForTimeout(800); let st = await pageState(page); out.push(`after shrink: scene ${Math.round(st.y / st.sceneH) + 1}, offset ${Math.round(st.offset)}px`); await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(800); st = await pageState(page); out.push(`after grow: scene ${Math.round(st.y / st.sceneH) + 1}, offset ${Math.round(st.offset)}px`); return { resize: out.join('; ') }; } },
    { group: 'nav', name: 'Tab through 12 focusable elements', from: 1, expect: null, act: async ({ page }) => { for (let i = 0; i < 12; i++) await page.keyboard.press('Tab'); const inner = await page.evaluate(() => [...document.querySelectorAll('.scene')].map((s, i) => s.scrollTop > 0 ? `scene ${i + 1}: scrollTop ${s.scrollTop}` : null).filter(Boolean)); return { sceneInnerScroll: inner.join(', ') || 'none' }; } },
    { group: 'nav', name: 'instant jump to 45% into scene 2 (deep link / find in page)', from: 1, expect: null, act: async ({ page }) => { await page.evaluate(() => window.scrollTo({ top: window.innerHeight * 1.45, behavior: 'instant' })); } },
    // the phone layout is switched on and off by the width: the hobby list
    // becomes a tap-to-unfold accordion and back, leaving nothing behind
    { group: 'nav', name: 'window resize 1440x900 → 390x664 → 1440x900 at scene 6 (hobby list ↔ accordion)', from: 6, expect: [0, 0], multi: true, settleMs: 1200, act: async ({ page }) => { const list = () => page.evaluate(() => { const cards = [...document.querySelectorAll('#scene-6 .cards .card')]; return `accordion ${document.querySelector('#scene-6 .cards').classList.contains('is-accordion')}, buttons ${cards.filter(c => c.getAttribute('role') === 'button').length}, open ${cards.filter(c => c.classList.contains('is-open')).length}, tight ${document.querySelectorAll('.scene.is-tight').length}`; }); const out = [`desktop: ${await list()}`]; await page.setViewportSize({ width: 390, height: 664 }); await page.waitForTimeout(800); out.push(`phone: ${await list()}`); await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(800); out.push(`desktop again: ${await list()}`); return { layout: out.join('; ') }; } },
  ].filter(sc => !only || only.includes(sc.group));
};

// `opts.mobile` marks a device on the phone layout (≤800px wide).
const touchScenarios = (viewport, opts) => [
  { group: 'touch', name: `slow drag up, no fling (${opts.label})`, from: 1, expect: [1, 1], act: async ({ page, cdp }) => touchSwipe(page, cdp, { distance: -300, moveMs: 1200 }) },
  { group: 'touch', name: `normal swipe up (${opts.label})`, from: 1, expect: [1, 1], act: async ({ page, cdp }) => touchSwipe(page, cdp, { distance: -300, moveMs: 120 }) },
  { group: 'touch', name: `fast fling up (${opts.label})`, from: 1, expect: [1, 1], act: async ({ page, cdp }) => touchSwipe(page, cdp, { distance: -200, moveMs: 60 }) },
  { group: 'touch', name: `swipe down, from scene 4 (${opts.label})`, from: 4, expect: [-1, -1], act: async ({ page, cdp }) => touchSwipe(page, cdp, { distance: 300, moveMs: 120 }) },
  // every scene fits its screen on a phone: nothing scrolls inside, the page moves on
  { group: 'touch', name: `swipe up from scene 6 (nothing scrolls inside, ${opts.label})`, from: 6, expect: [1, 1], act: async ({ page, cdp }) => { await touchSwipe(page, cdp, { distance: -300, moveMs: 120 }); const inner = await page.evaluate(() => document.querySelector('#scene-6').scrollTop); return { scene6InnerScrollTop: Math.round(inner) }; } },
  // the hobby list: a tap unfolds a card under its title, a second tap folds it,
  // another card folds the first — and the page stays put through all of it
  ...(opts.mobile ? [{ group: 'touch', name: `tap a hobby card: it unfolds, the page stays (${opts.label})`, from: 6, expect: [0, 0],
    act: async ({ page }) => {
      // let the entrance animation finish, so the cards are where a finger finds them
      await page.waitForTimeout(1500);
      const card = '#scene-6 .cards .card';
      const state = () => page.evaluate(() => {
        const scene = document.querySelector('#scene-6');
        const open = scene.querySelectorAll('.card.is-open');
        return { open: open.length, aria: open[0]?.getAttribute('aria-expanded') ?? '-', desc: open[0] ? getComputedStyle(open[0].querySelector('p')).display : '-', over: Math.max(0, scene.scrollHeight - scene.clientHeight), scrollTop: Math.round(scene.scrollTop) };
      });
      const out = [];
      await touchTap(page, card, 4); await page.waitForTimeout(300);
      let s = await state(); out.push(`tap: open ${s.open}, aria ${s.aria}, desc ${s.desc}, inner scroll ${s.over}px`);
      await touchTap(page, card, 4); await page.waitForTimeout(300);
      s = await state(); out.push(`again: open ${s.open}`);
      await touchTap(page, card, 2); await page.waitForTimeout(200);
      await touchTap(page, card, 3); await page.waitForTimeout(300);
      s = await state(); out.push(`other card: open ${s.open}, scrollTop ${s.scrollTop}`);
      return { accordion: out.join('; ') };
    } }] : []),
  // a 320px-wide phone: scenes 2-6 do not fit even in the tight rhythm and fall
  // back to scrolling inside — a swipe reads what overflows (19px in scene 2)
  // and the rest of it moves the page on; staying is fine too
  ...(opts.small ? [{ group: 'touch', name: `swipe up inside scene 2 (a scene that does not fit, ${opts.label})`, from: 2, expect: [0, 1], multi: true, act: async ({ page, cdp }) => { await touchSwipe(page, cdp, { distance: -300, moveMs: 1200 }); const inner = await page.evaluate(() => document.querySelector('#scene-2').scrollTop); return { scene2InnerScrollTop: Math.round(inner) }; } }] : []),
  // a plain (non-touch) context: the touch-emulated one swallows mouse wheel input
  { group: 'touch', name: `mouse wheel on the touch layout (${opts.label})`, from: 1, expect: [1, 1], plain: true, act: wheel(notches(1, 0)) }
].filter(sc => !only || only.includes(sc.group));

// ---- layout scan: does every scene fit?
//
// Between the fixed header and the scroll hint (desktop, where the content is
// centred and clipped), inside the screen sideways, and — as a fact to know,
// not a fault — which scenes scroll their own content (phones, short windows).
// Measured in both languages: the English copy is not the same length.

// 1512x756 is a 14" MacBook under the browser chrome; 701 is the first height
// above the short-window rules; 800/801 and 640/657 straddle two more.
// Phones: 432x582 is a 6" Android under Chrome's bars (the screen the phone
// layout was redone for), 375x553 an iPhone SE-class window, 540 the smallest
// height at which every scene is laid out to fit in one piece; below 360 wide
// or 540 tall a scene may scroll inside (320x568 is in the touch group).
// less than this between the content and the fixed header or the scroll hint
// already reads as "stuck together" (the 06 / 07 under the QUANTUM0 brand)
const LAYOUT_CLEARANCE = 12;
const gap = (scene, what, px) => `scene ${scene}: ${what} ${px < 0 ? `${-px}px under` : `${px}px`}`;

const LAYOUT_VIEWPORTS = [];
for (const width of [1920, 1512, 1440, 1366, 1280, 1024, 801, 800]) {
  for (const height of [1080, 900, 800, 756, 720, 701, 657, 600]) LAYOUT_VIEWPORTS.push({ width, height });
}
for (const width of [768, 432, 390, 375, 360]) {
  for (const height of [1024, 844, 745, 664, 600, 582, 553, 540]) LAYOUT_VIEWPORTS.push({ width, height });
}

const measureLayout = page => page.evaluate(() => {
  const vh = window.innerHeight;
  const scenes = [...document.querySelectorAll('.scene')];
  // computed value "y" is `y proximity` (initial strictness is not serialised)
  const desktop = /mandatory/.test(getComputedStyle(document.documentElement).scrollSnapType);
  // what is seen of the fixed UI (the nav's padding is not part of it)
  const fixed = [...document.querySelectorAll('.site-nav .brand, .site-nav .lang-switcher, .scroll-hint')]
    .map(el => el.getBoundingClientRect())
    .filter(r => r.width > 0 && r.height > 0);
  const crosses = (a, b) => a.left < b.right - 1 && a.right > b.left + 1;
  // a text block's box is as wide as the scene; what the eye meets is its text
  const textRect = el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect();
  };
  const perScene = scenes.map((s, i) => {
    const box = s.getBoundingClientRect();
    const content = s.querySelector('.scene-content');
    const cr = content.getBoundingClientRect();
    const inner = getComputedStyle(s).overflowY;
    // the closest the content comes to the fixed header / to the scroll hint,
    // in px (negative: it reaches under them); null when it never crosses them
    let gapHeader = null, gapHint = null;
    if (desktop) {
      const blocks = [
        ...[...content.querySelectorAll('.scene-number, .eyebrow, h1, h2, .lead, .small-copy')].map(textRect),
        ...[...content.querySelectorAll('.cards:not(.carousel-track) > *, .carousel-track, .timeline-item, .contacts > *, .cta-row > *, .tags > *')].map(el => el.getBoundingClientRect())
      ];
      for (const b of blocks) {
        if (b.height === 0 || b.right <= box.left || b.left >= box.right) continue;
        const top = b.top - box.top, bottom = b.bottom - box.top;
        for (const f of fixed) {
          if (!crosses(b, f)) continue;
          if (f.top < vh / 2) gapHeader = Math.min(gapHeader ?? Infinity, Math.round(top - f.bottom));
          else gapHint = Math.min(gapHint ?? Infinity, Math.round(f.top - bottom));
        }
      }
    }
    return {
      scene: i + 1,
      tight: s.classList.contains('is-tight'),
      // content sticking out above/below the scene box (invisible on desktop)
      clipTop: Math.max(0, Math.round(box.top - cr.top)),
      clipBottom: Math.max(0, Math.round(cr.bottom - box.bottom)),
      innerScrollable: inner === 'auto' && s.scrollHeight > s.clientHeight + 1,
      gapHeader,
      gapHint,
      // how far anything reaches beyond the scene's edges, from the layout
      // boxes (scrollWidth is not recomputed after a transform is taken off,
      // and the carousel's cards are clipped by the track, not the scene)
      sideways: Math.max(0, Math.round(Math.max(...[...content.querySelectorAll('*')].map(el => {
        const b = el.getBoundingClientRect();
        if (!b.width) return 0;
        for (let a = el.parentElement; a && a !== s; a = a.parentElement) {
          const o = getComputedStyle(a).overflowX;
          if (o === 'auto' || o === 'scroll' || o === 'hidden') {
            const r = a.getBoundingClientRect();
            if (b.right > r.right + 1 || b.left < r.left - 1) return 0;
          }
        }
        return Math.max(b.right - box.right, box.left - b.left);
      }))))
    };
  });
  return {
    mode: desktop ? 'desktop (mandatory)' : 'phone (proximity)',
    docFits: document.documentElement.scrollHeight === vh * scenes.length,
    perScene
  };
});

// Phones: the hobby list as a visitor works it. The card with the longest
// description is unfolded by a real click on the page, and the scene is
// measured while it is open — then folded again.
const measureUnfolded = page => page.evaluate(() => {
  const list = document.querySelector('#scene-6 .cards');
  if (!list.classList.contains('is-accordion')) return null;
  const card = [...list.querySelectorAll('.card')].sort((a, b) => b.querySelector('p').textContent.length - a.querySelector('p').textContent.length)[0];
  card.click();
  const scene = document.querySelector('#scene-6');
  const open = {
    over: Math.max(0, scene.scrollHeight - scene.clientHeight),
    cards: list.querySelectorAll('.card.is-open').length,
    aria: card.getAttribute('aria-expanded'),
    desc: getComputedStyle(card.querySelector('p')).display
  };
  card.click();
  return { ...open, folded: !list.querySelector('.card.is-open') && card.getAttribute('aria-expanded') === 'false' };
});

async function layoutScan(browser, browserName) {
  const rows = [];
  for (const viewport of LAYOUT_VIEWPORTS) {
    const r = await withPage(browser, browserName, viewport, viewport.width <= 800 ? { hasTouch: true } : {}, async ({ page }) => {
      // the entrance animation starts 90px to the side of the final place, and
      // taking only the transform off leaves a one-second transition running
      await page.addStyleTag({ content: '.reveal { transform: none !important; transition: none !important }' });
      const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await settled();
      const ru = await measureLayout(page);
      const ruUnfolded = await measureUnfolded(page);
      await page.click('[data-lang="en"]');
      await settled();
      const en = await measureLayout(page);
      const enUnfolded = await measureUnfolded(page);
      return { ru, en, ruUnfolded, enUnfolded };
    });
    const both = [r.ru, r.en];
    // the Russian findings, then what only the English copy adds, marked "(en)"
    const list = pick => {
      const ru = pick(r.ru);
      return [...ru, ...pick(r.en).filter(item => !ru.includes(item)).map(item => `${item} (en)`)].join(', ') || '-';
    };
    // what the unfolded card adds: a scene that starts scrolling inside, or a
    // list that did not unfold or fold back (Russian, then English marked "(en)")
    const unfoldNote = [r.ruUnfolded, r.enUnfolded].map((u, i) => {
      if (!u) return '';
      const notes = [
        ...(u.over ? [`${u.over}px under`] : []),
        ...(u.cards !== 1 || u.aria !== 'true' || u.desc === 'none' ? ['did not unfold'] : []),
        ...(!u.folded ? ['did not fold'] : [])
      ];
      return notes.length ? notes.join(' ') + (i ? ' (en)' : '') : '';
    }).filter(Boolean).join(', ');
    rows.push([
      `${viewport.width}x${viewport.height}`,
      r.ru.mode,
      both.every(m => m.docFits) ? 'yes' : 'NO',
      list(m => m.perScene.flatMap(s => [
        ...(s.gapHeader !== null && s.gapHeader < LAYOUT_CLEARANCE ? [gap(s.scene, 'header', s.gapHeader)] : []),
        ...(s.gapHint !== null && s.gapHint < LAYOUT_CLEARANCE ? [gap(s.scene, 'hint', s.gapHint)] : [])
      ])),
      list(m => m.perScene.filter(s => s.clipTop || s.clipBottom).map(s => `scene ${s.scene}: -${s.clipTop}/+${s.clipBottom}px`)),
      list(m => m.perScene.filter(s => s.innerScrollable).map(s => `scene ${s.scene}`)),
      unfoldNote ? `scene 6, card unfolded: ${unfoldNote}` : '-',
      // the compact rhythm the script picked for scenes that did not fit: a fact
      list(m => m.perScene.filter(s => s.tight).map(s => String(s.scene))),
      list(m => m.perScene.filter(s => s.sideways > 0).map(s => `scene ${s.scene}: ${s.sideways}px`))
    ]);
  }
  return rows;
}

// ---- main

for (const [browserName, type] of Object.entries(BROWSERS)) {
  if (wanted.length && !wanted.includes(browserName)) continue;
  let browser;
  try {
    browser = await type.launch({ headless: !headed });
  } catch (error) {
    console.log(`\n##### ${browserName}: launch failed: ${String(error.message).split('\n')[0]}`);
    continue;
  }
  console.log(`\n##### ${browserName} ${browser.version()} (${headed ? 'headed' : 'headless'})`);
  const browserReport = { version: browser.version(), desktop: [], touch: [], layout: [] };

  const viewport = { width: 1440, height: 900 };
  const scenarios = desktopScenarios(browserName);
  for (const sc of scenarios) {
    const r = await runScenario(browser, browserName, sc.viewport ?? viewport, sc);
    browserReport.desktop.push(r);
  }
  libPrint(browserReport.desktop);

  if (!only || only.includes('touch')) {
    const devices = browserName === 'chromium'
      ? [['phone 390x844', { width: 390, height: 844 }, { hasTouch: true, isMobile: true, dsf: 3, mobile: true, label: 'phone 390x844' }], ['phone 320x568', { width: 320, height: 568 }, { hasTouch: true, isMobile: true, dsf: 2, mobile: true, small: true, label: 'phone 320x568' }], ['tablet 1024x768', { width: 1024, height: 768 }, { hasTouch: true, mobile: false, label: 'tablet 1024x768' }]]
      // Firefox/WebKit have no touch gesture API in Playwright: only the wheel
      : [['phone 390x844', { width: 390, height: 844 }, { hasTouch: false, dsf: 3, mobile: true, label: 'phone 390x844' }]];
    for (const [label, vp, opts] of devices) {
      for (const sc of touchScenarios(vp, opts)) {
        if (browserName !== 'chromium' && !sc.plain) continue;
        const o = sc.plain ? { ...opts, hasTouch: false, isMobile: false } : opts;
        browserReport.touch.push(await runScenario(browser, browserName, vp, sc, o));
      }
    }
    libPrint(browserReport.touch);
  }

  if (!only || only.includes('layout')) {
    browserReport.layout = await layoutScan(browser, browserName);
    // every column but "tight rhythm" (a fact, not a fault)
    const found = browserReport.layout.filter(r => r[2] !== 'yes' || r.slice(3, 7).some(c => c !== '-') || r[8] !== '-');
    console.log('\n-- layout scan: does every scene fit? --');
    printTable(['viewport', 'layout mode', 'doc = 7 viewports', `gap to header / hint (desktop, under ${LAYOUT_CLEARANCE}px)`, 'content clipped (desktop)', 'scene scrolls inside (phone: must be none; short desktop windows: compact mode)', 'hobby card unfolded (phone)', 'tight rhythm (phone)', 'off-screen sideways'], found);
    console.log(`(${browserReport.layout.length} viewports x 2 languages checked, ${found.length} viewports with findings listed above)`);
  }

  report[browserName] = browserReport;
  await browser.close();
}

function libPrint(rows) {
  const data = rows.map(r => [
    r.name,
    r.error ? '-' : `${r.from}→${r.to} (${r.delta > 0 ? '+' : ''}${r.delta ?? '?'})`,
    r.error ? '-' : `${r.offset}px`,
    r.error ? '-' : `${r.trajectory.moves}/${r.trajectory.reversals}/${r.trajectory.overshootScenes}/${r.trajectory.excursionScenes}`,
    r.error ? '-' : `${r.trajectory.settleMs}ms`,
    r.wheel?.total ? `${r.wheel.prevented}/${r.wheel.total}${r.preventedAt.length > 1 && r.wheel.total <= 10 ? ' @' + r.preventedAt.join(',') : ''}${r.gestureMs ? ` in ${r.gestureMs}ms (sent ${r.sentMs}) dt ${r.frameDt}` : ''}` : r.keys || '-',
    r.extra && Object.keys(r.extra).length ? Object.entries(r.extra).map(([k, v]) => `${k}=${v}`).join(' ') : '',
    r.notes.length ? r.notes.join(', ') : 'ok'
  ]);
  printTable(['scenario', 'scenes', 'off', 'moves/rev/over/exc', 'settle', 'prevented/wheel', 'extra', 'verdict'], data);
}

await server.close();
if (jsonOut) {
  const out = path.resolve(jsonOut);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\nJSON report: ${out}`);
}
