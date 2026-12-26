"""Model-free interactive smoke test. Requires a POSIX PTY and Pi on PATH."""
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import shutil
import struct
import subprocess
import tempfile
import termios
import time

package = pathlib.Path(__file__).resolve().parents[1]
root = pathlib.Path(tempfile.mkdtemp(prefix="pi-memory-tui-"))
agent = root / "agent"
work = root / "work"
agent.mkdir()
work.mkdir()
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 140, 0, 0))
env = {**os.environ, "TERM": "xterm-256color", "PI_CODING_AGENT_DIR": str(agent), "PI_OFFLINE": "1"}
command = ["pi", "-ne", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "-e", str(package), "-e", str(package / "verification" / "ui-provider.ts"), "--provider", "memory-ui-fixture", "--model", "local"]
process = subprocess.Popen(command, cwd=work, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
output = b""

def read_until(*needles, seconds=15):
    """Waits until every needle has appeared in output that arrives after the call."""
    global output
    deadline = time.monotonic() + seconds
    marker = len(output)
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.2)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            output += chunk
            # Answer terminal capability queries locally; never send a conversation prompt.
            if b"\x1b[6n" in chunk:
                os.write(master, b"\x1b[1;1R")
            text = output[marker:].decode("utf-8", "replace")
            if all(needle in text for needle in needles):
                return
        if process.poll() is not None:
            break
    cleaned = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", output.decode("utf-8", "replace"))
    raise RuntimeError(f"Expected {needles!r}; terminal tail: {cleaned[-3000:]}")

def settle_input():
    # Wait for terminal output to quiesce before sending the next key sequence.
    # A border can be from the previous diff render, not proof that its Promise settled.
    global output
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.2)[0]:
            return
        output += os.read(master, 65536)

try:
    # Startup currently prints the version/banner; screen rendering then accepts commands.
    read_until("ctrl+c/ctrl+d")
    os.write(master, b"/codex-memory\r")
    # Pi's settings layout: rows with values, the highlighted row explained, Pi's key hint.
    read_until(
        "Enabled",
        "off",
        "Saved memories",
        "Turns closed conversations into memories",
        "enter/space to change · escape/ctrl+c to cancel",
    )
    settle_input()
    # The memory model row opens Pi's searchable option list in place, led by the current Pi model.
    os.write(master, b"\x1b[B\r")
    read_until("Use current Pi model", "Type to filter · Enter to select · Esc to go back")
    settle_input()
    os.write(master, b"\x1b")
    read_until("The model that reads closed conversations")
    settle_input()
    os.write(master, b"\x1b")
    settle_input()
    # The second page must open after closing the first.
    os.write(master, b"/codex-memory-settings\r")
    read_until(
        "Create memories after",
        "Stop a model call after",
        "Other repositories",
        "Type to search · enter/space to change · escape/ctrl+c to cancel",
    )
    settle_input()
    os.write(master, b"\x1b")
    settle_input()
    # Enable only the isolated fixture scope. Empty conversations need no model calls.
    subprocess.run(
        ["node", "--input-type=module", "-e", """
import { join } from 'node:path';
import { ACTIVITY_TTL_MS } from './dist/store/activity.js';
import { MemoryStore } from './dist/store/memory-store.js';
const [agent, work] = process.argv.slice(1);
const store = new MemoryStore(join(agent, 'pi-codex-memory'));
const scope = store.scopes.scopeFor(work);
store.scopes.saveSettings(scope, { ...store.scopes.getSettings(scope), useMemories: true, generateMemories: true }, Date.now() - ACTIVITY_TTL_MS);
store.close();
""", str(agent), str(work)],
        cwd=package, env=env, check=True, capture_output=True,
    )
    os.write(master, b"/reload\r")
    read_until("Reloaded")
    settle_input()
    os.write(master, b"/codex-memory\r")
    read_until("Memory scope", "Create memories now")
    settle_input()
    os.write(master, b"\x1b[B" * 5 + b"\r")
    read_until("All closed conversations", "Last 7 days")
    settle_input()
    os.write(master, b"\x1b")
    read_until("Memory scope")
    settle_input()
    # Reopen the range selector, choose all instead of the preselected recent period.
    os.write(master, b"\r")
    read_until("All closed conversations", "Last 7 days")
    settle_input()
    os.write(master, b"\x1b[B\r")
    read_until("No new memories were created.")
    assert b"MODEL_REQUEST_FORBIDDEN_IN_UI_CHECK" not in output
    print(json.dumps({"status": "pass", "checks": ["memory page", "model list", "settings page", "reload", "page after reload", "creation range selector", "cancel range selection", "create from all closed conversations"], "modelCalls": 0}))
finally:
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    os.close(master)
    shutil.rmtree(root)
