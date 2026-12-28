// Scroll behaviour under REAL OS input (macOS only): a headed browser window
// receives genuine scroll-wheel / trackpad events posted by real_input.py
// (gesture phases and momentum included, flicks in a row included), while the
// page is observed through Playwright. Use it to confirm what run.mjs
// (synthetic wheel events without phases) reports, and to see how each engine
// snaps natively.
//
//   node real-input.mjs chromium firefox webkit
//
// Needs the Accessibility permission for the terminal/IDE process, and a free
// screen: the window is brought to the front and the cursor is moved.
import { chromium, firefox, webkit } from 'playwright';
import { execFileSync } from 'node:child_process';
import { RECORDER, analyzeTrajectory, pageState, sleep, startRecording, startServer, stopRecording, summarizeWheelLog } from './lib.mjs';

const wanted = process.argv.slice(2);
const BROWSERS = { chromium, firefox, webkit };
const helper = args => execFileSync('python3', [new URL('./real_input.py', import.meta.url).pathname, ...args.map(String)], { stdio: ['ignore', 'inherit', 'inherit'] });
// Brings the Playwright browser window to the front (found by its bundle path).
function activate(browserExe) {
  const pid = execFileSync('pgrep', ['-f', `ms-playwright/${browserExe}`], { encoding: 'utf8' }).split('\n').map(Number).filter(Boolean).sort()[0];
  execFileSync('osascript', ['-e', `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`]);
}

const { server, url } = await startServer();

async function observe(page, input) {
  await startRecording(page);
  input();
  const inputEnd = await page.evaluate(() => performance.now());
  await page.waitForTimeout(3000);
  const rec = await stopRecording(page);
  const state = await pageState(page);
  const wheel = summarizeWheelLog(rec.wheel);
  const firstWheelT = rec.wheel[0]?.t;
  const preventedAt = rec.wheel.filter(w => w.prevented).map(w => `${Math.round(w.t - firstWheelT)}ms`);
  const gestureMs = rec.wheel.length > 1 ? Math.round(rec.wheel.at(-1).t - firstWheelT) : 0;
  return {
    end: Math.round(state.y / state.sceneH) + 1,
    offset: Math.round(state.offset),
    trajectory: analyzeTrajectory(rec.frames, inputEnd, state.sceneH),
    wheel,
    preventedAt,
    gestureMs,
    longTasks: rec.longTasks,
    frames: rec.frames
  };
}

function rec_frameGaps(frames) {
  const gaps = frames.slice(1).map((f, i) => f.t - frames[i].t).sort((a, b) => a - b);
  const q = p => gaps.length ? Math.round(gaps[Math.floor(gaps.length * p)]) : 0;
  return { med: q(0.5), p90: q(0.9), max: Math.round(gaps.at(-1) || 0) };
}

const describe = (from, r) => `scene ${from}->${r.end} (offset ${r.offset}px); wheel ${r.wheel.prevented}/${r.wheel.total} prevented${r.preventedAt.length > 1 ? ' @' + r.preventedAt.join(',') : ''}${r.gestureMs ? ` in ${r.gestureMs}ms` : ''}; moves ${r.trajectory.moves}, reversals ${r.trajectory.reversals}, overshoot ${r.trajectory.overshootScenes}, excursion ${r.trajectory.excursionScenes}, settle ${r.trajectory.settleMs}ms`;

for (const [name, type] of Object.entries(BROWSERS)) {
  if (wanted.length && !wanted.includes(name)) continue;
  // Chromium picked here falls back to SwiftShader (software GL) unless told
  // otherwise; frame timings from software rendering are meaningless.
  const browser = await type.launch({
    headless: false,
    args: name === 'chromium'
      ? ['--window-size=1500,1050', '--window-position=20,40', '--use-angle=metal', '--ignore-gpu-blocklist']
      : []
  });
  console.log(`\n##### ${name} ${browser.version()} (headed, real OS input)`);
  try {
    activate({ chromium: 'chromium-1208', firefox: 'firefox-1509', webkit: 'webkit-2248/Playwright.app/Contents/MacOS/Playwright' }[name]);
  } catch (error) {
    console.log(`(could not activate the window: ${String(error.message).split('\n')[0]})`);
  }
  // viewport: null -> the page fills the real window, so screen coordinates
  // computed from JS match where the OS delivers the events. Playwright's
  // WebKit opens a tiny window, so it gets an explicit size.
  const context = await browser.newContext({ viewport: name === 'webkit' ? { width: 1400, height: 800 } : null });
  await context.addInitScript(RECORDER);
  const page = await context.newPage();
  const gl = await page.evaluate(() => {
    try {
      const context = document.createElement('canvas').getContext('webgl');
      const info = context.getExtension('WEBGL_debug_renderer_info');
      return context.getParameter(info.UNMASKED_RENDERER_WEBGL);
    } catch { return 'n/a'; }
  });
  console.log(`GPU: ${gl}`);

  for (const [label, path] of [['fixture (CSS snap only, no JS)', 'tests/scroll/fixtures/probe.html'], ['index.html', '']]) {
    console.log(`\n-- ${label} --`);
    await page.goto(url + path);
    await page.waitForTimeout(800);
    const center = await page.evaluate(() => ({
      x: Math.round(window.screenX + window.innerWidth / 2),
      y: Math.round(window.screenY + (window.outerHeight - window.innerHeight) + window.innerHeight / 2)
    }));
    helper(['move', center.x, center.y]);
    const vp = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    console.log(`viewport ${vp.width}x${vp.height}, cursor at ${center.x},${center.y}`);

    const cases = [
      ['mouse: 1 notch down', 1, ['notch', 1, 1, 0]],
      ['mouse: 1 notch up', 4, ['notch', -1, 1, 0]],
      ['mouse: 3 notches @250ms', 1, ['notch', 1, 3, 250]],
      ['mouse: 6 notches @150ms', 1, ['notch', 1, 6, 150]],
      ['trackpad: gentle', 1, ['trackpad', 'gentle', 1]],
      ['trackpad: normal flick', 1, ['trackpad', 'normal', 1]],
      ['trackpad: strong flick', 1, ['trackpad', 'strong', 1]],
      ['trackpad: normal flick up', 4, ['trackpad', 'normal', -1]],
      ['trackpad: macBook flick (2.5s tail)', 1, ['trackpad', 'mac', 1]],
      ['trackpad: slow lift-off', 1, ['trackpad', 'lateLift', 1]],
      ['trackpad: slow drag, no inertia', 1, ['trackpad', 'drag', 1]],
      // one scene per flick, though the next one starts inside the previous momentum
      ['trackpad: 3 flicks @600ms', 1, ['sequence', 'normal,normal,normal', '1,1,1', 600]],
      ['trackpad: 3 macBook flicks @700ms', 1, ['sequence', 'mac,mac,mac', '1,1,1', 700]],
      ['trackpad: flick, flick up @800ms', 3, ['sequence', 'normal,normal', '1,-1', 800]]
    ];
    for (const [caseName, from, args] of cases) {
      await page.evaluate(s => window.scrollTo({ top: (s - 1) * window.innerHeight, behavior: 'instant' }), from);
      await page.waitForTimeout(1500);
      const r = await observe(page, () => helper(args));
      const frameGaps = rec_frameGaps(r.frames);
      console.log(`  ${caseName.padEnd(28)} ${describe(from, r)}${r.longTasks.length ? `; long tasks: ${r.longTasks.length} x up to ${Math.max(...r.longTasks)}ms` : ''}; frames ${r.frames.length} (gap median ${frameGaps.med}ms, p90 ${frameGaps.p90}ms, max ${frameGaps.max}ms); input delay median ${r.wheel.inputDelayMedian}ms, max ${r.wheel.inputDelayMax}ms`);
      await sleep(300);
    }
  }
  await context.close();
  await browser.close();
}

await server.close();
