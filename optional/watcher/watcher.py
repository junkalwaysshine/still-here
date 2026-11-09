#!/usr/bin/env python3
"""still-here watcher — optional; macOS and the Claude desktop app.

Watches the desktop app's own log. When a turn fails (an API error, a safeguard, no network, a usage limit),
when the sign-in has grown too old, or when the app tears a session down, it takes two screenshots (now and
20 seconds later), saves the last lines of the log next to them, and shows a notification. Screenshots and log
lines stay on this computer.

Why outside the app: when a turn fails, the app stops the session together with the agent's background tasks.
A watcher the agent started itself would die exactly when it is needed, so run this one as a launchd agent
(see still-here.watcher.plist).

Configuration (environment variables, all optional):
  STILL_HERE_WATCH_DIR  where snapshots and the watcher's own log go   (default: ~/still-here-watcher)
  STILL_HERE_APP_LOG    the app log to watch                           (default: ~/Library/Logs/Claude/main.log)
  STILL_HERE_NOTIFY     a shell command to run on a failure; the reason is passed as $1
                        (default: a macOS notification)

Test without a failure: touch "$STILL_HERE_WATCH_DIR/test" — one test snapshot, no notification.
The app's log has no official format; if a release changes it, update SIGNS below.
"""
import os
import re
import subprocess
import time
from datetime import datetime

HOME = os.path.expanduser('~')
DIR = os.path.expanduser(os.environ.get('STILL_HERE_WATCH_DIR', '~/still-here-watcher'))
LOG = os.path.expanduser(os.environ.get('STILL_HERE_APP_LOG', '~/Library/Logs/Claude/main.log'))
NOTIFY = os.environ.get('STILL_HERE_NOTIFY', '')
SNAPS = os.path.join(DIR, 'snapshots')
TEST = os.path.join(DIR, 'test')
OWN = os.path.join(DIR, 'watcher.log')

SIGNS = re.compile(r'CycleHealth\].*(api_error|unhealthy cycle)|session_stale_relogin|torn down with|'
                   r'auth error in result message|OAuthError', re.I)
SNAP_QUIET, NOTIFY_QUIET = 300, 1800   # seconds between snapshots / between notifications


def note(text):
    os.makedirs(DIR, exist_ok=True)
    with open(OWN, 'a', encoding='utf-8') as f:
        f.write(datetime.now().strftime('%Y-%m-%d %H:%M:%S ') + text + '\n')


def reason(line):
    low = line.lower()
    if 'safeguards' in low:
        return 'a safeguard stopped the turn'
    if 'enotfound' in low or "can't reach" in low:
        return 'no connection to the server'
    if 'session limit' in low or 'usage limit' in low:
        return 'a usage limit was reached'
    if 'stale_relogin' in low or 'oauth' in low or 'authenticate' in low or ' 401' in low:
        return 'the sign-in is too old: sign in again'
    if 'torn down' in low:
        return 'the app stopped the session'
    return 'a turn failed'


def tail(path, n):
    try:
        with open(path, 'rb') as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 200_000))
            return f.read().decode('utf-8', 'replace').splitlines()[-n:]
    except OSError:
        return []


def notify(why):
    if NOTIFY:
        subprocess.run(['/bin/sh', '-c', NOTIFY, 'notify', why], capture_output=True, timeout=60)
    else:
        script = 'display notification "%s" with title "still-here watcher"' % why.replace('"', "'")
        subprocess.run(['/usr/bin/osascript', '-e', script], capture_output=True, timeout=60)


def capture(why, line, tell):
    stamp = datetime.now().strftime('%Y-%m-%d_%H%M%S')
    os.makedirs(SNAPS, exist_ok=True)
    sizes = []
    for i, delay in enumerate((0, 20), 1):
        time.sleep(delay)
        path = os.path.join(SNAPS, f'{stamp}_{i}.png')
        r = subprocess.run(['/usr/sbin/screencapture', '-x', '-t', 'png', path], capture_output=True, text=True, timeout=60)
        sizes.append(os.path.getsize(path) if os.path.exists(path) else 0)
        if not sizes[-1]:
            note(f'screenshot {i} failed: code {r.returncode}, {(r.stderr or r.stdout).strip()[:200]} '
                 '(grant Screen Recording to the Python binary this service runs, not to /usr/bin/python3)')
    with open(os.path.join(SNAPS, f'{stamp}.txt'), 'w', encoding='utf-8') as f:
        f.write(f'Reason: {why}\nLine: {line}\n\n=== app log, last 80 lines ===\n' + '\n'.join(tail(LOG, 80)) + '\n')
    note(f'{why}: {stamp}_1/2.png ({sizes[0] // 1024} and {sizes[1] // 1024} KB)')
    if tell:
        notify(why)


def main():
    note('watcher started')
    f, inode, buf, started = None, None, b'', False
    last_snap = last_notify = 0.0
    while True:
        try:
            st = os.stat(LOG)
            if f is None or st.st_ino != inode or st.st_size < f.tell():
                if f:
                    f.close()
                f, inode, buf = open(LOG, 'rb'), st.st_ino, b''
                if not started:
                    f.seek(0, 2)        # on start: only what comes next; after the log rotates: from its start
                    started = True
            buf += f.read()
            *whole, buf = buf.split(b'\n')   # an unfinished line waits for the next read
            for raw in whole:
                line = raw.decode('utf-8', 'replace').strip()
                if SIGNS.search(line) and time.time() - last_snap > SNAP_QUIET:
                    last_snap = time.time()
                    tell = time.time() - last_notify > NOTIFY_QUIET
                    if tell:
                        last_notify = time.time()
                    capture(reason(line), line[:300], tell)
        except OSError:
            f = None
        if os.path.exists(TEST):
            try:
                os.remove(TEST)
            except OSError:
                pass
            capture('test', '', False)
        time.sleep(1)


if __name__ == '__main__':
    main()
