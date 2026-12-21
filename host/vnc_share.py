"""Make TightVNC send only the monitor the iPad shows.

TightVNC normally sends the whole desktop: with several 4K monitors that is a
picture over 11,000 pixels wide, which is slow to send and too big for Safari
to show sharply. Its control interface can share just one part instead:

    tvnserver.exe -controlservice -sharerect WIDTHxHEIGHT+LEFT+TOP
    tvnserver.exe -controlservice -shareprimary
    tvnserver.exe -controlservice -sharefull
"""

from __future__ import annotations

import logging
import os
import re
import subprocess
import sys

log = logging.getLogger("cadpad")

SERVICE = "tvnserver"


def find_tvnserver() -> str | None:
    """Path of tvnserver.exe, from its Windows service or the usual places."""
    if sys.platform != "win32":
        return None
    try:
        out = subprocess.run(["sc", "qc", SERVICE], capture_output=True, text=True, timeout=10,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        m = re.search(r'BINARY_PATH_NAME\s*:\s*"?([^"\r\n]+?\.exe)', out, re.IGNORECASE)
        if m and os.path.exists(m.group(1)):
            return m.group(1)
    except (OSError, subprocess.SubprocessError):
        pass
    for base in (os.environ.get("ProgramFiles", r"C:\Program Files"),
                 os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")):
        path = os.path.join(base, "TightVNC", "tvnserver.exe")
        if os.path.exists(path):
            return path
    return None


def share_args(target: dict | None) -> list[str]:
    """None = whole desktop; {"primary": True}; or a monitor {ax, ay, w, h}
    in Windows screen coordinates (left of the main monitor is negative)."""
    if target is None:
        return ["-sharefull"]
    if target.get("primary"):
        return ["-shareprimary"]
    return ["-sharerect", f"{int(target['w'])}x{int(target['h'])}+{int(target['ax'])}+{int(target['ay'])}"]


class VncShare:
    def __init__(self, enabled: bool = True, runner=None, finder=find_tvnserver):
        self.enabled = enabled
        self.runner = runner or self._run
        self.finder = finder
        self.exe: str | None = None
        self._found: bool | None = None
        self.current: list[str] | None = None   # last command that worked
        self.device: str | None = None          # monitor being sent, "all", or None
        self.sessions = 0
        self.failures = 0

    def available(self) -> bool:
        if not self.enabled or self.failures >= 3:
            return False
        if self._found is None:
            self.exe = self.finder()
            self._found = bool(self.exe)
            if self._found:
                log.info("TightVNC found: the iPad gets only the monitor it shows")
            else:
                log.info("TightVNC's tvnserver.exe not found; the iPad gets the whole desktop")
        return self._found

    def _run(self, args: list[str]) -> tuple[bool, str]:
        try:
            r = subprocess.run([self.exe, "-controlservice", *args], capture_output=True, text=True,
                               timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            return r.returncode == 0, (r.stdout + r.stderr).strip()
        except (OSError, subprocess.SubprocessError) as e:
            return False, str(e)

    def apply(self, target: dict | None, device: str | None) -> bool:
        """Blocking: run in a thread. Returns True if TightVNC now sends `target`."""
        if not self.available():
            return False
        args = share_args(target)
        if args == self.current:
            return True
        ok, out = self.runner(args)
        if ok:
            self.current = args
            self.device = device
            self.failures = 0
            log.info("TightVNC now sends %s (%s)", "the whole desktop" if target is None else device,
                     " ".join(args))
        else:
            self.failures += 1
            log.warning("could not tell TightVNC what to send (%s): %s", " ".join(args), out or "no answer")
            if self.failures >= 3:
                log.warning("giving up on sharing one monitor; the iPad gets the whole desktop")
        return ok

    def reset(self):
        """Back to the whole desktop (when the last iPad leaves, and at exit)."""
        if self.current is not None and self.current != ["-sharefull"]:
            self.apply(None, "all")
        self.current = None
        self.device = None
