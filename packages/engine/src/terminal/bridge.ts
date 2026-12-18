// Keep the bridge outside the shell's session so it can reap the session leader on EOF.
// Isolated Python (-I) prevents project-local modules from shadowing the standard library.
export const bridge = String.raw`
import errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios

master, slave = pty.openpty()

def resize(rows, cols):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def controlling_terminal():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

def pump():
    for fd in (master, 0, 1):
        os.set_blocking(fd, False)
    commands, pending, output = bytearray(), bytearray(), bytearray()
    while True:
        reads = [] if pending else [0]
        if not output:
            reads.append(master)
        writes = ([master] if pending else []) + ([1] if output else [])
        readable, writable, _ = select.select(reads, writes, [])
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
            commands.extend(data)
            while b"\n" in commands:
                line, _, commands = commands.partition(b"\n")
                msg = json.loads(line)
                if "data" in msg:
                    pending.extend(msg["data"].encode("utf-8", "replace"))
                else:
                    resize(msg["rows"], msg["cols"])
        if master in writable:
            del pending[:os.write(master, pending)]

def stop(*_):
    raise SystemExit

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
    # Hang up first so an interactive shell can notify its jobs and save history.
    os.close(master)
    groups = {shell.pid, foreground} - {0, -1}
    def notify(sig):
        for group in groups:
            try:
                os.killpg(group, sig)
            except ProcessLookupError:
                pass
    notify(signal.SIGHUP)
    try:
        shell.wait(timeout=0.2)
        groups.discard(shell.pid)
    except subprocess.TimeoutExpired:
        pass
    notify(signal.SIGKILL)
    shell.wait()
`;
