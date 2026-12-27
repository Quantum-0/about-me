// Browser mechanics probes: run on a minimal snap page (fixtures/probe.html)
// that has the site's CSS scroll setup and none of its JS. They answer the
// "why" behind what run.mjs observes on the real page.
//
//   node probes.mjs                 # chromium, firefox, webkit
//   node probes.mjs firefox
import { chromium, firefox, webkit } from 'playwright';
import { RECORDER, analyzeTrajectory, playWheel, sleep, startRecording, startServer, stopRecording, trackpadGesture } from './lib.mjs';

const wanted = process.argv.slice(2);
const browsers = { chromium, firefox, webkit };
const results = {};
const VH = 900;

async function openProbe(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: VH } });
  await context.addInitScript(RECORDER);
  const page = await context.newPage();
  return { context, page };
}

// Loads the fixture and puts it on a scene (1-based) with snap untouched.
async function goTo(page, url, scene) {
  await page.goto(url + 'tests/scroll/fixtures/probe.html');
  await page.waitForTimeout(300);
  if (scene > 1) {
    await page.evaluate(s => window.scrollTo({ top: (s - 1) * window.innerHeight, behavior: 'instant' }), scene);
    await page.waitForTimeout(400);
  }
}

const yOf = page => page.evaluate(() => Math.round(window.scrollY));

const describe = (from, r) => `scene ${from}->${r.endScene + 1} (${r.offset ? `offset ${r.offset}px` : 'aligned'}), ${r.trajectory.moves} move(s), reversals ${r.trajectory.reversals}, overshoot ${r.trajectory.overshootScenes}, settle ${r.trajectory.settleMs}ms`;

// Plays a wheel gesture and reports where the page ends up.
async function runGesture(page, steps) {
  await startRecording(page);
  await playWheel(page, steps);
  const inputEnd = await page.evaluate(() => performance.now());
  await page.waitForTimeout(2500);
  const rec = await stopRecording(page);
  const end = rec.frames.at(-1).y;
  const endScene = Math.round(end / VH);
  return {
    startY: Math.round(rec.frames[0].y),
    endY: Math.round(end),
    endScene,
    offset: Math.round(end - endScene * VH),
    trajectory: analyzeTrajectory(rec.frames, inputEnd, VH)
  };
}

async function measureSmooth(page, target) {
  return page.evaluate(async target => {
    const t0 = performance.now();
    let last = window.scrollY;
    let lastMove = t0;
    let start = null;
    window.scrollTo({ top: target, behavior: 'smooth' });
    await new Promise(resolve => {
      const loop = () => {
        const now = performance.now();
        if (Math.abs(window.scrollY - last) > 0.5) {
          if (start === null) start = now;
          lastMove = now;
          last = window.scrollY;
        }
        if ((now - lastMove > 300 && now - t0 > 100) || now - t0 > 6000) return resolve();
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    return { duration: Math.round(lastMove - (start ?? t0)), final: Math.round(window.scrollY) };
  }, target);
}

async function probe(name, browserName, fn) {
  results[browserName] ??= {};
  try {
    results[browserName][name] = await fn();
  } catch (error) {
    results[browserName][name] = { error: String(error.message || error).split('\n')[0] };
  }
}

for (const [browserName, type] of Object.entries(browsers)) {
  if (wanted.length && !wanted.includes(browserName)) continue;
  let browser;
  try {
    browser = await type.launch();
  } catch (error) {
    console.log(`[${browserName}] launch failed: ${String(error.message).split('\n')[0]}`);
    continue;
  }
  const { server, url } = await startServer();
  console.log(`\n=== ${browserName} ${browser.version()} ===`);

  await probe('wheel.deltaMode', browserName, async () => {
    const { context, page } = await openProbe(browser);
    await goTo(page, url, 1);
    await startRecording(page);
    await page.mouse.wheel(0, 100);
    await sleep(300);
    const rec = await stopRecording(page);
    await context.close();
    return rec.wheel.map(w => ({ dy: w.dy, mode: w.mode }));
  });

  // P1: unprevented wheel events arriving during a programmatic smooth scroll.
  await probe('P1 wheel during programmatic smooth scroll (snap off)', browserName, async () => {
    const out = {};
    for (const [label, delay, dy] of [['control, no wheel', null, 0], ['+20px at 60ms', 60, 20], ['+500px at 60ms', 60, 500], ['+500px at 250ms', 250, 500]]) {
      const { context, page } = await openProbe(browser);
      await goTo(page, url, 1);
      await startRecording(page);
      await page.evaluate(() => {
        document.documentElement.style.scrollSnapType = 'none';
        window.scrollTo({ top: window.innerHeight, behavior: 'smooth' });
      });
      if (delay !== null) {
        await sleep(delay);
        await page.mouse.wheel(0, dy);
      }
      await sleep(1800);
      const rec = await stopRecording(page);
      const ys = rec.frames.map(f => Math.round(f.y));
      out[label] = `end ${ys.at(-1)}px (min ${Math.min(...ys)}, max ${Math.max(...ys)}), moves ${analyzeTrajectory(rec.frames, 0, VH).moves}`;
      await context.close();
    }
    out.reading = 'control end 900 and the +20px case also ~900 => wheel input is absorbed by the running animation; a smaller end or 2 moves => wheel cancels/replaces it';
    return out;
  });

  // P2: restoring `scroll-snap-type: y mandatory` while resting between scenes.
  await probe('P2 re-snap when snap-type is re-enabled at rest', browserName, async () => {
    const { context, page } = await openProbe(browser);
    await goTo(page, url, 1);
    await page.evaluate(() => {
      document.documentElement.style.scrollSnapType = 'none';
      window.scrollTo({ top: window.innerHeight * 1.37, behavior: 'instant' });
    });
    await sleep(300);
    const before = await yOf(page);
    await page.evaluate(() => { document.documentElement.style.scrollSnapType = ''; });
    await sleep(1800);
    const after = await yOf(page);
    await context.close();
    return { before: `${before}px`, after: `${after}px`, verdict: after === VH ? 're-snapped to scene 2' : after === 2 * VH ? 'snapped to scene 3' : 'NO re-snap: stays between scenes' };
  });

  // P3: snap-type re-enabled while a scroll is still in motion.
  await probe('P3 re-snap when snap-type is re-enabled mid-motion', browserName, async () => {
    const out = {};
    for (const [label, start, restoreAt] of [['programmatic smooth scroll, restored at 100ms', 'programmatic', 100], ['strong trackpad gesture, restored at 300ms', 'gesture', 300], ['strong trackpad gesture, restored at 900ms (site timing)', 'gesture', 900]]) {
      const { context, page } = await openProbe(browser);
      await goTo(page, url, 1);
      await page.evaluate(() => { document.documentElement.style.scrollSnapType = 'none'; });
      await startRecording(page);
      let inputEnd;
      if (start === 'programmatic') {
        await page.evaluate(() => window.scrollTo({ top: window.innerHeight * 2.37, behavior: 'smooth' }));
        await sleep(restoreAt);
        inputEnd = await page.evaluate(() => performance.now());
      } else {
        const steps = trackpadGesture('strong');
        const played = playWheel(page, steps);
        await sleep(restoreAt);
        inputEnd = await page.evaluate(() => performance.now());
        await played;
      }
      await page.evaluate(() => { document.documentElement.style.scrollSnapType = ''; });
      await page.waitForTimeout(2500);
      const rec = await stopRecording(page);
      const r = runGestureReport(rec, inputEnd);
      out[label] = `${describe(1, r)}; snap was off for ${rec.frames.filter(f => f.snapOff).length} frames`;
      await context.close();
    }
    return out;
  });

  function runGestureReport(rec, inputEnd) {
    const end = rec.frames.at(-1).y;
    const endScene = Math.round(end / VH);
    return { endScene, offset: Math.round(end - endScene * VH), trajectory: analyzeTrajectory(rec.frames, inputEnd, VH) };
  }

  // P4: how long `behavior: 'smooth'` takes (the site re-enables snap after a fixed 900ms).
  await probe('P4 programmatic smooth scroll duration', browserName, async () => {
    const { context, page } = await openProbe(browser);
    await goTo(page, url, 1);
    await page.evaluate(() => { document.documentElement.style.scrollSnapType = 'none'; });
    const one = await measureSmooth(page, VH);
    const three = await measureSmooth(page, 3 * VH);
    const six = await measureSmooth(page, 6 * VH);
    await context.close();
    return { '1 viewport': `${one.duration}ms`, '3 viewports': `${three.duration}ms`, '5 viewports (max here)': `${six.duration}ms`, 'final': `${six.final}px` };
  });

  // P5: is preventDefault() on a non-passive wheel listener honoured?
  await probe('P5 preventDefault on wheel honoured', browserName, async () => {
    const { context, page } = await openProbe(browser);
    await goTo(page, url, 1);
    await page.evaluate(() => {
      window.addEventListener('wheel', e => e.preventDefault(), { passive: false });
    });
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 100);
      await sleep(80);
    }
    await sleep(800);
    const y = await yOf(page);
    await context.close();
    return { scrollYAfter5Notches: `${y}px`, verdict: y === 0 ? 'honoured' : 'IGNORED' };
  });

  // P6: pure native CSS scroll-snap, no JS at all — the baseline the site's
  // JS is trying to improve on.
  await probe('P6 native snap only (no JS)', browserName, async () => {
    const notches = (n, gap) => Array.from({ length: n }, (_, k) => ({ dy: 100, delayMs: k === 0 ? 0 : gap }));
    const cases = [
      ['a) 1 notch', 1, notches(1, 0)],
      ['b) 3 notches @250ms', 1, notches(3, 250)],
      ['c) 6 notches @150ms', 1, notches(6, 150)],
      ['d) trackpad gentle', 1, trackpadGesture('gentle')],
      ['e) trackpad normal', 1, trackpadGesture('normal')],
      ['f) trackpad strong', 1, trackpadGesture('strong')],
      ['g) trackpad normal, up from scene 4', 4, trackpadGesture('normal', -1)],
      ['h) 1 notch, up from scene 4', 4, notches(1, 0)]
    ];
    const out = {};
    for (const [label, from, steps] of cases) {
      const { context, page } = await openProbe(browser);
      await goTo(page, url, from);
      const r = await runGesture(page, steps);
      out[label] = describe(from, r);
      await context.close();
    }
    return out;
  });

  // P7: programmatic smooth scroll with snap LEFT enabled — the site disables
  // it because of a "visible jerk"; does that jerk exist?
  await probe('P7 scrollTo(smooth) with snap enabled', browserName, async () => {
    const out = {};
    for (const withSnapDisable of [false, true]) {
      const { context, page } = await openProbe(browser);
      await goTo(page, url, 1);
      await startRecording(page);
      await page.evaluate(disable => {
        if (disable) document.documentElement.style.scrollSnapType = 'none';
        window.scrollTo({ top: window.innerHeight, behavior: 'smooth' });
      }, withSnapDisable);
      const inputEnd = await page.evaluate(() => performance.now());
      await sleep(2000);
      const rec = await stopRecording(page);
      out[withSnapDisable ? 'snap disabled (current site)' : 'snap enabled'] = describe(1, runGestureReport(rec, inputEnd));
      await context.close();
    }
    return out;
  });

  await server.close();
  await browser.close();
}

// Site handler decisions on synthetic events (no real scrolling happens):
// which wheel events does index.html's listener swallow? Each case starts
// from scene 2 with the handler's 750ms lock expired.
for (const [browserName, type] of Object.entries(browsers)) {
  if (wanted.length && !wanted.includes(browserName)) continue;
  let browser;
  try {
    browser = await type.launch();
  } catch {
    continue;
  }
  const { server, url } = await startServer();
  await probe('P8 index.html wheel handler decisions (synthetic events)', browserName, async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: VH } });
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForTimeout(300);
    await page.evaluate(() => window.scrollTo({ top: window.innerHeight, behavior: 'instant' }));
    await page.waitForTimeout(900);
    const out = await page.evaluate(async () => {
      const cases = {
        'deltaY=100, pixels (mouse notch)': { deltaY: 100, deltaMode: 0 },
        'deltaY=3, lines (Firefox Windows/Linux mouse)': { deltaY: 3, deltaMode: 1 },
        'deltaY=5 (slow trackpad tick)': { deltaY: 5, deltaMode: 0 },
        'deltaY=7.9 (slow trackpad tick)': { deltaY: 7.9, deltaMode: 0 },
        'deltaY=8 (slow trackpad tick)': { deltaY: 8, deltaMode: 0 },
        'deltaY=12, ctrlKey (pinch zoom)': { deltaY: 12, ctrlKey: true, deltaMode: 0 },
        'deltaY=-100, pixels (notch up)': { deltaY: -100, deltaMode: 0 },
        'deltaY=100, deltaX=40 (diagonal trackpad)': { deltaY: 100, deltaX: 40, deltaMode: 0 }
      };
      const res = {};
      for (const [label, init] of Object.entries(cases)) {
        const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
        window.dispatchEvent(e);
        res[label] = e.defaultPrevented ? 'PREVENTED (site takes over)' : 'ignored (native scroll)';
        // let the handler's 750ms lock expire and go back to scene 2
        await new Promise(r => setTimeout(r, 800));
        window.scrollTo({ top: window.innerHeight, behavior: 'instant' });
        await new Promise(r => setTimeout(r, 50));
      }
      return res;
    });
    await context.close();
    return out;
  });
  await server.close();
  await browser.close();
}

for (const [browserName, probes] of Object.entries(results)) {
  console.log(`\n================ ${browserName} ================`);
  for (const [name, res] of Object.entries(probes)) {
    console.log(`\n${name}`);
    if (res && res.error) {
      console.log(`  ERROR: ${res.error}`);
      continue;
    }
    for (const [k, v] of Object.entries(res)) {
      if (v && typeof v === 'object') console.log(`  ${k}: ${JSON.stringify(v)}`);
      else console.log(`  ${k}: ${v}`);
    }
  }
}
