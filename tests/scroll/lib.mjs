// Shared helpers for the scroll harness: static server, in-page recorder,
// input gesture generators and trajectory analysis.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// Repo root (index.html lives there).
export const ROOT = path.resolve(import.meta.dirname, '../..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

// Serves the repo root on an ephemeral port so no external server is needed.
export async function startServer() {
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      return res.end('bad request');
    }
    const file = path.join(ROOT, pathname === '/' ? 'index.html' : pathname);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('not found');
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Installed with addInitScript. Samples scrollY every animation frame while
// `__rec.on` is true. The wheel/keydown loggers are registered on
// DOMContentLoaded so they run AFTER the page's own window listeners and
// `defaultPrevented` reflects the page handler's decision.
export const RECORDER = () => {
  const rec = (window.__rec = { on: false, frames: [], wheel: [], key: [], longTasks: [] });
  // main-thread stalls while recording: a stalled main thread delays wheel
  // events and stretches a gesture far beyond its real duration
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (rec.on) rec.longTasks.push(Math.round(entry.duration));
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  const sample = () => {
    if (rec.on) {
      rec.frames.push({
        t: performance.now(),
        y: window.scrollY,
        snapOff: document.documentElement.style.scrollSnapType === 'none'
      });
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  const addEventLoggers = () => {
    // State of the site's wheel handler after it saw the event — bindings of
    // the page script's global lexical scope, absent on the fixture page:
    // lock/swipe direction (0 = none), speed-ups among the last four events,
    // stream speed, and the inner scroller that made the handler stand back.
    const handlerState = e => {
      try {
        let inner = '-';
        if (innerCanScroll(e.target, e.deltaY > 0 ? 1 : -1)) {
          for (let el = e.target; el && el !== document.body; el = el.parentElement) {
            const cs = getComputedStyle(el);
            if (/auto|scroll/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) {
              inner = `${el.className || el.tagName}:${Math.round(el.scrollTop)}/${el.scrollHeight - el.clientHeight}`;
              break;
            }
          }
        }
        return {
          lock: wheelGesture ? wheelGesture.dir : 0,
          swipe: streamGesture ?? 0,
          rises: [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4][riseMask],
          speed: +streamSpeed.toFixed(3),
          inner
        };
      } catch { return null; }
    };
    window.addEventListener('wheel', e => {
      if (rec.on) rec.wheel.push({ t: performance.now(), created: e.timeStamp, dy: e.deltaY, dx: e.deltaX, mode: e.deltaMode, ctrl: e.ctrlKey, prevented: e.defaultPrevented, st: handlerState(e) });
    }, { passive: true });
    window.addEventListener('keydown', e => {
      if (rec.on) rec.key.push({ t: performance.now(), key: e.key, shift: e.shiftKey, repeat: e.repeat, prevented: e.defaultPrevented });
    }, { passive: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', addEventLoggers);
  } else {
    addEventLoggers();
  }
};

// Page state helpers.
export const pageState = page => page.evaluate(() => {
  const root = document.documentElement;
  const vh = window.innerHeight;
  const y = window.scrollY;
  const scene = document.querySelector('.scene');
  const sceneH = scene ? scene.getBoundingClientRect().height : vh;
  return {
    y,
    vh,
    sceneH,
    sceneIndex: Math.round(y / sceneH),
    offset: y - Math.round(y / sceneH) * sceneH,
    snapStyle: root.style.scrollSnapType,
    snapOff: root.style.scrollSnapType === 'none',
    sceneCount: document.querySelectorAll('.scene').length
  };
});

export async function startRecording(page) {
  await page.evaluate(() => {
    const r = window.__rec;
    r.frames.length = 0;
    r.wheel.length = 0;
    r.key.length = 0;
    r.longTasks.length = 0;
    r.on = true;
  });
}

export async function stopRecording(page) {
  return page.evaluate(() => {
    const r = window.__rec;
    r.on = false;
    return { frames: r.frames, wheel: r.wheel, key: r.key, longTasks: r.longTasks };
  });
}

// ---- Input gestures

// A physical mouse wheel: one notch per event, 100px (Chrome/Firefox pixel mode).
export function notchGestures(count, gapMs) {
  return Array.from({ length: count }, (_, i) => ({ dy: 100, delayMs: i === 0 ? 0 : gapMs }));
}

// A laptop trackpad swipe, sampled every 16ms like the browser sees it:
// a short finger phase, then exponentially decaying momentum (macOS style).
// The totals say how far the page would move with no snapping/JS at all.
export function trackpadGesture(kind = 'normal', dir = 1) {
  const profiles = {
    // barely moving fingers: every delta stays below the site's 8px threshold
    gentle: { finger: [2, 3, 5, 6, 7, 6, 5], v0: 6, tau: 180 },
    // careful swipe that starts below the threshold and then accelerates
    slowStart: { finger: [3, 6, 7, 20, 45, 60, 55], v0: 50, tau: 300 },
    // typical flick: momentum keeps sending >=8px deltas for ~0.6s
    normal: { finger: [8, 16, 30, 50, 65, 70, 60], v0: 60, tau: 300 },
    // hard flick: momentum lasts ~2s and still sends >8px after the 750ms lock
    strong: { finger: [12, 30, 60, 100, 140, 150, 140], v0: 140, tau: 400 },
    // what a MacBook really sends: fractional finger deltas, then a long tail
    // of half-pixel deltas that keeps coming for almost three seconds
    mac: { finger: [0.5, 2, 6, 14, 24, 36, 44, 50, 52, 50, 44], v0: 48, tau: 600, quant: 0.5, floor: 0.5 },
    // the finger slows down before lifting, and the inertia still starts
    // much faster than its last events
    lateLift: { finger: [8, 16, 30, 50, 65, 70, 60, 48, 38, 28, 20, 14, 10], v0: 32, tau: 300 },
    // a slow deliberate drag: no inertia, speed wobbling
    drag: { finger: [4, 6, 5, 7, 6, 8, 6, 7, 5, 6, 4, 6, 5, 3], v0: 0, tau: 1 }
  };
  const p = profiles[kind];
  const steps = p.finger.map(dy => ({ dy: dy * dir, delayMs: 16 }));
  let sum = p.finger.reduce((a, b) => a + b, 0);
  let t = 16;
  for (;; t += 16) {
    const v = p.v0 * Math.exp(-t / p.tau);
    if (v < (p.floor ?? 1)) break;
    const q = p.quant ?? 0.1;
    steps.push({ dy: Math.round(v / q) * q * dir, delayMs: 16 });
    sum += v;
  }
  steps.total = Math.round(sum);
  steps.duration = t;
  return steps;
}

// Several flicks in a row, each started startMs after the previous one — the
// way a person leafs through a page. Like on a real trackpad, the next finger
// lands while the previous momentum is still running: that momentum is cut
// off at the moment the next flick starts. `dir` is one direction for all or
// one per flick.
export function trackpadSequence(kinds, startMs, dir = 1) {
  const events = [];
  kinds.forEach((kind, i) => {
    const flick = trackpadGesture(kind, Array.isArray(dir) ? dir[i] : dir);
    let at = 0;
    for (const step of flick) {
      at += step.delayMs;
      if (i < kinds.length - 1 && at > startMs) break;
      events.push({ t: i * startMs + at, dy: step.dy });
    }
  });
  const steps = [];
  let prev = 0;
  for (const e of events.sort((a, b) => a.t - b.t)) {
    steps.push({ dy: e.dy, delayMs: e.t - prev });
    prev = e.t;
  }
  steps.total = events.reduce((a, e) => a + Math.abs(e.dy), 0);
  steps.duration = prev;
  return steps;
}

// Firefox/WebKit path (Chromium uses raw CDP in run.mjs). Events are not
// awaited individually: the protocol round trip stretches a gesture to
// 25-33ms per event, which changes how the site's timers see it.
export async function playWheel(page, steps, position) {
  if (position) await page.mouse.move(position.x, position.y);
  for (const step of steps) {
    if (step.delayMs) await sleep(step.delayMs);
    page.mouse.wheel(step.dx || 0, step.dy).catch(() => {});
  }
  await sleep(50);
}

// ---- Trajectory analysis

// Splits the sampled scrollY into motion segments (>=150ms of stillness
// separates segments) and derives what the user would have perceived.
export function analyzeTrajectory(frames, inputEndT, vh) {
  if (!frames.length) {
    return { moves: 0, reversals: 0, overshoot: 0, overshootScenes: 0, excursion: 0, excursionScenes: 0, settleMs: 0, snapOffFrames: 0, segments: [] };
  }
  const segs = [];
  let cur = null;
  let last = frames[0];
  for (const f of frames.slice(1)) {
    if (Math.abs(f.y - last.y) > 0.5) {
      if (!cur || f.t - cur.endT > 150) {
        cur = { startT: last.t, y0: last.y, endT: f.t, y1: f.y, min: Math.min(last.y, f.y), max: Math.max(last.y, f.y) };
        segs.push(cur);
      } else {
        cur.endT = f.t;
        cur.y1 = f.y;
        cur.min = Math.min(cur.min, f.y);
        cur.max = Math.max(cur.max, f.y);
      }
    }
    last = f;
  }
  const moves = segs.filter(s => Math.abs(s.y1 - s.y0) > 1);
  let reversals = 0;
  for (let i = 1; i < moves.length; i++) {
    if (Math.sign(moves[i].y1 - moves[i].y0) !== Math.sign(moves[i - 1].y1 - moves[i - 1].y0)) reversals++;
  }
  const start = frames[0].y;
  const end = frames.at(-1).y;
  // how far the page travelled from its start before settling (a nudge that
  // springs back is still something the user sees)
  const excursion = Math.max(...frames.map(f => Math.abs(f.y - start)));
  const dir = end - start !== 0 ? Math.sign(end - start) : (moves.length ? Math.sign(moves[0].y1 - moves[0].y0) : 1);
  let extreme = end;
  for (const m of moves) extreme = dir > 0 ? Math.max(extreme, m.max) : Math.min(extreme, m.min);
  const overshoot = dir > 0 ? extreme - end : end - extreme;
  const settleMs = moves.length ? Math.round(moves.at(-1).endT - inputEndT) : 0;
  return {
    moves: moves.length,
    reversals,
    overshoot: Math.round(overshoot),
    overshootScenes: +(overshoot / vh).toFixed(2),
    excursion: Math.round(excursion),
    excursionScenes: +(excursion / vh).toFixed(2),
    settleMs,
    snapOffFrames: frames.filter(f => f.snapOff).length,
    segments: moves.map(s => ({
      dur: Math.round(s.endT - s.startT),
      from: Math.round(s.y0),
      to: Math.round(s.y1)
    }))
  };
}

export function summarizeWheelLog(wheel) {
  const prevented = wheel.filter(w => w.prevented);
  const passed = wheel.filter(w => !w.prevented);
  // how long the browser had to wait for the main thread before dispatching
  const delays = wheel.map(w => w.t - w.created).sort((a, b) => a - b);
  return {
    inputDelayMedian: delays.length ? Math.round(delays[Math.floor(delays.length / 2)]) : 0,
    inputDelayMax: delays.length ? Math.round(delays.at(-1)) : 0,
    total: wheel.length,
    prevented: prevented.length,
    passed: passed.length,
    passedDy: Math.round(passed.reduce((a, w) => a + w.dy, 0)),
    passedDx: Math.round(passed.reduce((a, w) => a + w.dx, 0)),
    lineMode: wheel.some(w => w.mode === 1)
  };
}

// Verdict in the users' own words. expectedDelta = number of scenes the input
// should advance (+/-), or null when only the landing quality matters.
export function verdict({ delta, offset, trajectory, snapOffAtEnd, expectedDelta }) {
  const notes = [];
  if (expectedDelta !== null && delta !== expectedDelta) {
    if (delta === 0) notes.push('НЕ ДВИГАЕТСЯ');
    else if (Math.abs(delta) > Math.abs(expectedDelta)) notes.push(`ПРОЛЕТАЕТ (${delta > 0 ? '+' : ''}${delta} вместо ${expectedDelta})`);
    else notes.push(`НЕДОКРУЧИВАЕТСЯ (${delta > 0 ? '+' : ''}${delta} вместо ${expectedDelta})`);
  }
  if (Math.abs(offset) > 1) notes.push(`МЕЖДУ СЦЕНАМИ (${Math.round(offset)}px)`);
  if (trajectory.reversals) notes.push(`РИВОК НАЗАД x${trajectory.reversals}`);
  if (trajectory.overshootScenes >= 0.25) notes.push(`ПРОЛЁТ С ВОЗВРАТОМ (${trajectory.overshootScenes} сцены)`);
  if (trajectory.moves > 1) notes.push(`ДВИЖЕНИЕ В ${trajectory.moves} ПРИЁМА`);
  if (trajectory.settleMs > 1500) notes.push(`ДОЛГО (${trajectory.settleMs} мс)`);
  if (snapOffAtEnd) notes.push('СНАП ОСТАЛСЯ ОТКЛЮЧЕН');
  return notes;
}

export const pad = (s, n) => String(s).padEnd(n);
export const padl = (s, n) => String(s).padStart(n);

// Prints one row of a results table.
export function printRow(cols) {
  console.log(cols.map(c => String(c)).join(' | '));
}

export function printTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i]).length)));
  const line = cells => cells.map((c, i) => pad(c, widths[i])).join(' | ');
  console.log(line(headers));
  console.log(widths.map(w => '-'.repeat(w)).join('-+-'));
  rows.forEach(r => console.log(line(r)));
}
