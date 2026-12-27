// Keep the bridge outside the shell's session so it can reap the session leader on EOF.
// Isolated Python (-I) prevents project-local modules from shadowing the standard library.
export const bridge = String.raw`
import errno, fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

master, slave = pty.openpty()

def resize(rows, cols):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def controlling_terminal():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

def pump():
    control = 3
    for fd in (master, 0, 1, control):
        os.set_blocking(fd, False)
    sizes, pending, output = bytearray(), bytearray(), bytearray()
    while True:
        reads = [control]
        if not pending:
            reads.append(0)
        if not output:
            reads.append(master)
        writes = ([master] if pending else []) + ([1] if output else [])
        readable, writable, _ = select.select(reads, writes, [])
        if control in readable:
            data = os.read(control, 4096)
            if not data:
                return
            sizes.extend(data)
            end = len(sizes) // 4 * 4
            if end:
                resize(*struct.unpack_from("!HH", sizes, end - 4))
                del sizes[:end]
        if master in readable:
            data = os.read(master, 32768)
            if not data:
                return
            output.extend(data)
        if 1 in writable:
            del output[:os.write(1, output)]
        if 0 in readable:
            data = os.read(0, 32768)
            if not data:
                return
            pending.extend(data)
        if master in writable:
            del pending[:os.write(master, pending)]

def stop(*_):
    raise SystemExit

def process_ids():
    # Darwin ps lacks Linux's SID selector. A usable listing must include us.
    me = os.getpid()
    try:
        data = subprocess.check_output(["ps", "-A", "-o", "pid="],
                                       env={"PATH": os.defpath}, stderr=subprocess.DEVNULL, timeout=0.5)
        pids = {int(token) for token in data.split() if token.isdigit()}
        if me not in pids:
            raise OSError("Incomplete ps listing")
        return pids
    except (OSError, subprocess.SubprocessError):
        if sys.platform != "linux":
            raise
    # Minimal Linux installations can lack ps entirely.
    deadline = time.monotonic() + 0.2
    pids = set()
    with os.scandir("/proc") as entries:
        for entry in entries:
            if time.monotonic() > deadline:
                raise TimeoutError("Process enumeration timed out")
            if entry.name.isdigit():
                pids.add(int(entry.name))
    if me not in pids:
        raise OSError("Incomplete procfs listing")
    return pids

def discover(groups, leader):
    # Keep known groups for best-effort signalling even if a later scan fails.
    try:
        pids = process_ids()
    except (OSError, subprocess.SubprocessError) as error:
        print(error, file=sys.stderr)
        return False
    for pid in pids:
        try:
            if os.getsid(pid) == leader:
                groups.add(os.getpgid(pid))
        except (ProcessLookupError, PermissionError):
            continue
    return True

try:
    process_ids()  # Refuse to start a session we cannot enumerate at teardown.
except (OSError, subprocess.SubprocessError) as error:
    os.write(2, b"\x02" + f"cannot list running processes ({error})".encode()[:300])
    sys.exit(1)
resize(int(sys.argv[1]), int(sys.argv[2]))
shell = subprocess.Popen([sys.argv[3], "-i"], stdin=slave, stdout=slave,
                         stderr=slave, preexec_fn=controlling_terminal)
os.close(slave)
try:
    signal.signal(signal.SIGTERM, stop)
    os.write(2, bytes([1]))
    pump()
except OSError as error:
    if error.errno not in (errno.EIO, errno.EPIPE, errno.ECONNRESET):
        raise
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    try:
        foreground = os.tcgetpgrp(master)
    except OSError:
        foreground = 0
    groups = {shell.pid, foreground}
    groups.difference_update({0, -1})
    discover(groups, shell.pid)
    # Hang up first so an interactive shell can notify its jobs and save history.
    os.close(master)
    def notify(sig):
        for group in groups.copy():
            try:
                os.killpg(group, sig)
            except ProcessLookupError:
                groups.discard(group)
            except PermissionError:
                pass  # Darwin's answer for a group of zombies: keep it until it is gone or the deadline fails.
    notify(signal.SIGHUP)
    try:
        shell.wait(timeout=0.2)
    except subprocess.TimeoutExpired:
        pass
    # Catch groups created during the shell's hangup handlers.
    complete = discover(groups, shell.pid)
    notify(signal.SIGKILL)
    shell.wait(timeout=0.2)
    # A job may have been reparented. Give init a bounded interval to reap it.
    deadline = time.monotonic() + 0.2
    while groups and time.monotonic() < deadline:
        notify(0)
        if groups:
            time.sleep(0.005)
    if not complete or groups:
        raise RuntimeError("Could not confirm terminal session cleanup")
`;
