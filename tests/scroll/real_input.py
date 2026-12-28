#!/usr/bin/env python3
"""Posts real macOS scroll-wheel events to the window under the cursor.

Unlike Playwright's mouse.wheel (a bare wheel event with no gesture phases),
these go through the OS input pipeline exactly like a physical mouse or
trackpad, so browsers treat them as the real thing.

    real_input.py move <x> <y>                    warp the cursor (screen points)
    real_input.py notch <lines> <count> <gap_ms>  physical mouse wheel notches
    real_input.py trackpad <profile> <dir>        finger phase + momentum
                                                   profiles: gentle|normal|strong|mac|lateLift|drag
    real_input.py sequence <p,p,...> <d,d,...> <start_ms>
                                                   flicks in a row, each started start_ms
                                                   after the previous one; the next finger
                                                   lands inside the previous momentum

Needs the Accessibility permission for the process that runs it
(System Settings -> Privacy & Security -> Accessibility).
"""
import ctypes
import math
import sys
import time

CoreGraphics = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
CoreFoundation = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')


class CGPoint(ctypes.Structure):
    _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]


CoreGraphics.CGEventSourceCreate.restype = ctypes.c_void_p
CoreGraphics.CGEventSourceCreate.argtypes = [ctypes.c_int32]
CoreGraphics.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p
CoreGraphics.CGEventCreateScrollWheelEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32,
                                                       ctypes.c_int32, ctypes.c_int32, ctypes.c_int32]
CoreGraphics.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
CoreGraphics.CGEventSetLocation.argtypes = [ctypes.c_void_p, CGPoint]
CoreGraphics.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
CoreGraphics.CGWarpMouseCursorPosition.argtypes = [CGPoint]
CoreFoundation.CFRelease.argtypes = [ctypes.c_void_p]

K_CG_HID_EVENT_TAP = 0
K_CG_SCROLL_EVENT_UNIT_PIXEL = 0
K_CG_SCROLL_EVENT_UNIT_LINE = 1
K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE = 1

# CGEventField values for scroll wheel events (CGEventTypes.h)
K_CG_SCROLL_WHEEL_DELTA_AXIS1 = 11           # vertical, in lines
K_CG_SCROLL_WHEEL_IS_CONTINUOUS = 88         # trackpad-style, not notches
K_CG_SCROLL_WHEEL_POINT_DELTA_AXIS1 = 96     # vertical, in points
K_CG_SCROLL_WHEEL_SCROLL_PHASE = 99
K_CG_SCROLL_WHEEL_MOMENTUM_PHASE = 123

# kCGScrollPhase / kCGMomentumScrollPhase
BEGAN, CHANGED, ENDED = 1, 2, 4

# Same shape as trackpadGesture() in lib.mjs: finger deltas, then momentum
# with velocity v0 * exp(-t / tau) sampled every 16ms.
FRAME_MS = 16          # one event per display frame, like a real trackpad
FRAME = FRAME_MS / 1000

PROFILES = {
    'gentle': {'finger': [2, 3, 5, 6, 7, 6, 5], 'v0': 6, 'tau': 180},
    'normal': {'finger': [8, 16, 30, 50, 65, 70, 60], 'v0': 60, 'tau': 300},
    'strong': {'finger': [12, 30, 60, 100, 140, 150, 140], 'v0': 140, 'tau': 400},
    # a MacBook's own momentum: slow decay, a tail that runs for 2.5 seconds.
    # CGEvent deltas are whole pixels, so the real half-pixel tail (see the
    # `mac` profile in lib.mjs) becomes a tail of ones.
    'mac': {'finger': [1, 2, 6, 14, 24, 36, 44, 50, 52, 50, 44], 'v0': 48, 'tau': 600},
    # the finger slows down before lifting, and the inertia still starts
    # much faster than its last events
    'lateLift': {'finger': [8, 16, 30, 50, 65, 70, 60, 48, 38, 28, 20, 14, 10], 'v0': 32, 'tau': 300},
    # a slow deliberate drag: no inertia, speed wobbling
    'drag': {'finger': [4, 6, 5, 7, 6, 8, 6, 7, 5, 6, 4, 6, 5, 3], 'v0': 0, 'tau': 1},
}

_source = CoreGraphics.CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE)


def post(event):
    CoreGraphics.CGEventPost(K_CG_HID_EVENT_TAP, event)
    CoreFoundation.CFRelease(event)


def move(x, y):
    CoreGraphics.CGWarpMouseCursorPosition(CGPoint(float(x), float(y)))
    time.sleep(0.2)


def notch(lines, count, gap_ms):
    for i in range(count):
        if i:
            time.sleep(gap_ms / 1000)
        # positive = wheel rolled up/away -> scrolls the page towards the top
        event = CoreGraphics.CGEventCreateScrollWheelEvent(
            _source, K_CG_SCROLL_EVENT_UNIT_LINE, 1, -int(lines), 0, 0)
        post(event)


def _trackpad_event(dy, phase, momentum_phase):
    event = CoreGraphics.CGEventCreateScrollWheelEvent(_source, K_CG_SCROLL_EVENT_UNIT_PIXEL, 1, 0, 0, 0)
    CoreGraphics.CGEventSetIntegerValueField(event, K_CG_SCROLL_WHEEL_IS_CONTINUOUS, 1)
    CoreGraphics.CGEventSetIntegerValueField(event, K_CG_SCROLL_WHEEL_POINT_DELTA_AXIS1, int(round(dy)))
    # The line-delta field (11) is left alone on purpose: as soon as it carries
    # anything but the delta the API put there, Firefox and WebKit switch to
    # lines and report the delta eight times over (5 points came out as 40).
    CoreGraphics.CGEventSetIntegerValueField(event, K_CG_SCROLL_WHEEL_SCROLL_PHASE, phase)
    CoreGraphics.CGEventSetIntegerValueField(event, K_CG_SCROLL_WHEEL_MOMENTUM_PHASE, momentum_phase)
    post(event)


def trackpad_events(profile_name, direction):
    """Yields (dy, phase, momentum_phase) for one swipe, one item per frame.
    direction 1 = swipe up (fingers move up) -> next scene."""
    profile = PROFILES[profile_name]
    sign = -1 if direction > 0 else 1
    # finger on the trackpad: Began, Changed..., Ended
    for i, dy in enumerate(profile['finger']):
        yield (sign * dy, BEGAN if i == 0 else (ENDED if i == len(profile['finger']) - 1 else CHANGED), 0)
    if not profile['v0']:
        return
    # momentum: decaying deltas tagged with momentum phases (t in ms, like tau)
    t = FRAME_MS
    first = True
    while True:
        v = profile['v0'] * math.exp(-t / profile['tau'])
        if v < 1:
            break
        yield (sign * v, 0, BEGAN if first else CHANGED)
        first = False
        t += FRAME_MS
    yield (0, 0, ENDED)


def post_trackpad(events):
    for dy, phase, momentum_phase in events:
        _trackpad_event(dy, phase, momentum_phase)
        time.sleep(FRAME)


def trackpad(profile_name, direction):
    post_trackpad(trackpad_events(profile_name, direction))


def sequence(profile_names, directions, start_ms):
    """Flicks in a row: flick n starts n * start_ms after the first one. Like
    on a real trackpad the next finger lands while the previous momentum is
    still running, which cuts that momentum off (a momentum-phase Ended)."""
    events = []
    for n, (profile_name, direction) in enumerate(zip(profile_names, directions)):
        last = n == len(profile_names) - 1
        for k, event in enumerate(trackpad_events(profile_name, direction)):
            if not last and (k + 1) * FRAME_MS > start_ms:
                events.append((k * FRAME_MS, (0, 0, ENDED)))
                break
            events.append((n * start_ms + k * FRAME_MS, event))
    t0 = time.perf_counter()
    last = t0
    for at, event in events:
        # never catch up in a burst: a real trackpad keeps its cadence even
        # when the posting above ran late, and a burst of events a millisecond
        # apart reads as a jump in speed to the page
        wait = max(t0 + at / 1000, last + FRAME) - time.perf_counter()
        if wait > 0:
            time.sleep(wait)
        last = time.perf_counter()
        _trackpad_event(*event)
    time.sleep(FRAME)


if __name__ == '__main__':
    cmd, *argv = sys.argv[1:]
    if cmd == 'move':
        move(float(argv[0]), float(argv[1]))
    elif cmd == 'notch':
        notch(int(argv[0]), int(argv[1]), int(argv[2]))
    elif cmd == 'trackpad':
        trackpad(argv[0], int(argv[1]))
    elif cmd == 'sequence':
        sequence(argv[0].split(','), [int(d) for d in argv[1].split(',')], int(argv[2]))
    else:
        sys.exit(__doc__)
