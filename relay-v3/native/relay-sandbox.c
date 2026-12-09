/*
 * relay-sandbox: Relay v3's native Linux Landlock helper (M42/01).
 *
 *   relay-sandbox probe
 *       Runs the whole landlock_create_ruleset -> landlock_add_rule -> landlock_restrict_self chain in a forked
 *       child, checks a write is then refused, and prints one line:
 *       "abi=<n> dumpable=<0|1> no_new_privs=<0|1> enforced=<0|1>". Exit 0 only when Landlock is enforced.
 *
 *   relay-sandbox exec [--config-fd <n>] -- <command> [args...]
 *       Reads a NUL-delimited config from fd <n> (default 3) - no JSON, no escapes:
 *           "relay-sandbox/1\0" then pairs "<key>\0<value>\0", key one of
 *           ro <abs path>       read + execute beneath the path (or of the file)
 *           rw <abs path>       full access beneath the path (or read/write/truncate of the file)
 *           tcp <port>          allow TCP connect to the port (Landlock ABI >= 4; implies tcp_restrict)
 *           tcp_restrict 1      refuse TCP bind and connect except the tcp ports (Landlock ABI >= 4; exits 125 below 4)
 *       Then sets PR_SET_DUMPABLE=0 and PR_SET_NO_NEW_PRIVS=1, strips the env denylist (and every LD_* variable),
 *       applies the ruleset and execvp()s the command. Paths are opened O_PATH|O_NOFOLLOW and refused when they are
 *       symlinks; fstat picks the file or the directory access mask. Exits 125 when the sandbox cannot be set up,
 *       126/127 like env(1).
 *
 *       Note on PR_SET_DUMPABLE across execvp(): Linux resets MMF_DUMPABLE to 1 in setup_new_exec() whenever a normal
 *       readable binary is exec'd, and an unprivileged helper cannot prevent that reset (and mainline /proc/<pid>/status
 *       has no Dumpable: line). PR_SET_DUMPABLE=0 protects this helper itself while it reads the config and before
 *       execvp(). After execvp(), secrets are protected because (1) stripped tokens are gone from environ, and
 *       (2) PR_SET_NO_NEW_PRIVS=1 + landlock_restrict_self() survive execve() and enforce Landlock ptrace scoping,
 *       preventing the sandboxed process from reading /proc/<pid>/environ or /proc/<pid>/mem of its parent, unrestricted
 *       same-UID peers, or sibling sandboxed commands. Any secret a command must actually hold belongs on an inherited
 *       pipe/FD or stdin (M42 Decision #2), not in environ.
 *
 *   relay-sandbox kill <pid> <pgid> <starttime> [signal]
 *       Signals process group <pgid> only when /proc/<pid>/stat still shows that process group and start time, so a
 *       recycled pid is never signalled. Exit 0 signalled, 3 identity mismatch, 4 no such process, 2 usage, 1 error.
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/landlock.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

/* Debian Bookworm's headers (Linux 6.1) stop at ABI v2: the later constants and structs are spelled out here. */
#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif
#ifndef LANDLOCK_CREATE_RULESET_VERSION
#define LANDLOCK_CREATE_RULESET_VERSION (1U << 0)
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER /* ABI v2 */
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE /* ABI v3 */
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV /* ABI v5 */
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif
#ifndef LANDLOCK_ACCESS_NET_BIND_TCP /* ABI v4 */
#define LANDLOCK_ACCESS_NET_BIND_TCP (1ULL << 0)
#endif
#ifndef LANDLOCK_ACCESS_NET_CONNECT_TCP /* ABI v4 */
#define LANDLOCK_ACCESS_NET_CONNECT_TCP (1ULL << 1)
#endif
#ifndef __NR_openat2
#define __NR_openat2 437
#endif
#define RELAY_RESOLVE_NO_SYMLINKS 0x04ULL
struct relay_open_how {
  uint64_t flags;
  uint64_t mode;
  uint64_t resolve;
};
/* enum values, so not testable with #ifndef: the kernel ABI fixes them */
#define RELAY_RULE_PATH_BENEATH 1
#define RELAY_RULE_NET_PORT 2

/* Our own copies so the net fields exist whatever the headers say; the kernel reads them by size. */
struct relay_ruleset_attr {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
};
struct relay_path_beneath_attr {
  uint64_t allowed_access;
  int32_t parent_fd;
} __attribute__((packed));
struct relay_net_port_attr {
  uint64_t allowed_access;
  uint64_t port;
};

#define FS_V1 ((1ULL << 13) - 1)
#define FS_FILE_RIGHTS (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE | \
                        LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV)
#define FS_READ_RIGHTS (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)

#define EXIT_SETUP 125
#define CONFIG_MAX (64 * 1024)
#define RULES_MAX 256
#define CONFIG_MAGIC "relay-sandbox/1"

extern char **environ;

/* TODO(M42 Decision #1): provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, ...) still pass through; the strict
 * env allowlist must land before os-landlock is enabled for untrusted execute.
 * NOTE: the read-only mask omits IOCTL_DEV on ABI v5, so ioctls on device nodes (/dev/tty, /dev/pts) fail unless the
 * caller adds them as narrow "rw" rules. Callers must also pass paths without symlinked components (e.g. realpath'd). */
static const char *const ENV_DENYLIST[] = {
    "RELAY_UPDATER_TOKEN", "UPDATER_TOKEN", "RELAY_TOOL_TOKEN", NULL,
};

struct path_rule {
  const char *path;
  int writable;
};

struct config {
  struct path_rule paths[RULES_MAX];
  int path_count;
  uint16_t ports[RULES_MAX];
  int port_count;
  int tcp_restrict;
};

static int landlock_abi(void) {
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  return abi < 0 ? 0 : (int)abi;
}

static uint64_t handled_fs(int abi) {
  uint64_t fs = FS_V1;
  if (abi >= 2) fs |= LANDLOCK_ACCESS_FS_REFER;
  if (abi >= 3) fs |= LANDLOCK_ACCESS_FS_TRUNCATE;
  if (abi >= 5) fs |= LANDLOCK_ACCESS_FS_IOCTL_DEV;
  return fs;
}

static int create_ruleset(int abi, uint64_t fs, uint64_t net) {
  struct relay_ruleset_attr attr = {.handled_access_fs = fs, .handled_access_net = abi >= 4 ? net : 0};
  size_t size = abi >= 4 ? sizeof(attr) : sizeof(attr.handled_access_fs);
  return (int)syscall(__NR_landlock_create_ruleset, &attr, size, 0U);
}

static int add_path_fd(int ruleset, int fd, uint64_t access) {
  struct relay_path_beneath_attr attr = {.allowed_access = access, .parent_fd = fd};
  return (int)syscall(__NR_landlock_add_rule, ruleset, RELAY_RULE_PATH_BENEATH, &attr, 0U);
}

static int restrict_self(int ruleset) {
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) return -1;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  return (int)syscall(__NR_landlock_restrict_self, ruleset, 0U);
}

static int fail(const char *what, const char *detail) {
  fprintf(stderr, "relay-sandbox: %s%s%s\n", what, detail ? ": " : "", detail ? detail : "");
  return EXIT_SETUP;
}

/* ---- probe ---- */

static int probe_child(int abi) {
  uint64_t fs = handled_fs(abi);
  int ruleset = create_ruleset(abi, fs, 0);
  if (ruleset < 0) return fail("landlock_create_ruleset", strerror(errno));
  int root = open("/", O_PATH | O_CLOEXEC | O_DIRECTORY);
  if (root < 0 || add_path_fd(ruleset, root, FS_READ_RIGHTS & fs) != 0) return fail("landlock_add_rule", strerror(errno));
  close(root);
  if (restrict_self(ruleset) != 0) return fail("landlock_restrict_self", strerror(errno));
  close(ruleset);
  int writer = open("/dev/null", O_WRONLY | O_CLOEXEC);
  int enforced = writer < 0 && errno == EACCES;
  if (writer >= 0) close(writer);
  printf("abi=%d dumpable=%d no_new_privs=%d enforced=%d\n", abi, prctl(PR_GET_DUMPABLE, 0, 0, 0, 0),
         prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0), enforced);
  fflush(stdout);
  return enforced ? 0 : 1;
}

static int cmd_probe(void) {
  int abi = landlock_abi();
  if (abi < 1) {
    printf("abi=0 dumpable=%d no_new_privs=0 enforced=0\n", prctl(PR_GET_DUMPABLE, 0, 0, 0, 0));
    return 1;
  }
  fflush(stdout);
  pid_t child = fork();
  if (child < 0) return fail("fork", strerror(errno));
  if (child == 0) _exit(probe_child(abi));
  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) return fail("waitpid", strerror(errno));
  }
  return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}

/* ---- exec ---- */

static int parse_int(const char *text, long min, long max, long *out) {
  char *end = NULL;
  /* strtol() skips leading whitespace and accepts signs; all callers parse plain non-negative decimals */
  if (!text || !isdigit((unsigned char)text[0])) return -1;
  errno = 0;
  long value = strtol(text, &end, 10);
  if (errno || *end || value < min || value > max) return -1;
  *out = value;
  return 0;
}

static ssize_t read_config(int fd, char *buffer, size_t capacity) {
  size_t used = 0;
  for (;;) {
    if (used == capacity) return -1;
    ssize_t got = read(fd, buffer + used, capacity - used);
    if (got < 0 && errno == EINTR) continue;
    if (got < 0) return -1;
    if (got == 0) return (ssize_t)used;
    used += (size_t)got;
  }
}

static int add_entry(struct config *config, const char *key, const char *value) {
  if (!strcmp(key, "ro") || !strcmp(key, "rw")) {
    if (value[0] != '/' || config->path_count == RULES_MAX) return -1;
    config->paths[config->path_count++] = (struct path_rule){.path = value, .writable = key[1] == 'w'};
    return 0;
  }
  long number = 0;
  if (!strcmp(key, "tcp")) {
    if (parse_int(value, 1, 65535, &number) || config->port_count == RULES_MAX) return -1;
    config->ports[config->port_count++] = (uint16_t)number;
    config->tcp_restrict = 1;
    return 0;
  }
  if (!strcmp(key, "tcp_restrict")) {
    if (parse_int(value, 0, 1, &number)) return -1;
    config->tcp_restrict |= (int)number;
    return 0;
  }
  return -1;
}

/* Splits "magic\0k\0v\0k\0v\0..." in place; every token must be NUL-terminated and keys must be known. */
static int parse_config(char *buffer, size_t length, struct config *config) {
  if (length == 0 || buffer[length - 1] != '\0') return -1;
  const char *tokens[2 * RULES_MAX * 2 + 1];
  size_t count = 0;
  for (size_t at = 0; at < length; at += strlen(buffer + at) + 1) {
    if (count == sizeof(tokens) / sizeof(tokens[0])) return -1;
    tokens[count++] = buffer + at;
  }
  if (strcmp(tokens[0], CONFIG_MAGIC) != 0 || count % 2 != 1) return -1;
  for (size_t i = 1; i < count; i += 2) {
    if (add_entry(config, tokens[i], tokens[i + 1]) != 0) {
      fprintf(stderr, "relay-sandbox: bad config entry %s\n", tokens[i]);
      return -1;
    }
  }
  return 0;
}

static int add_path_rule(int ruleset, const struct path_rule *rule, uint64_t fs) {
  /* RESOLVE_NO_SYMLINKS rejects a symlink in ANY component, not just the last; O_NOFOLLOW is the ENOSYS fallback. */
  struct relay_open_how how = {.flags = O_PATH | O_CLOEXEC, .mode = 0, .resolve = RELAY_RESOLVE_NO_SYMLINKS};
  int fd = (int)syscall(__NR_openat2, AT_FDCWD, rule->path, &how, sizeof(how));
  if (fd < 0 && errno == ENOSYS) fd = open(rule->path, O_PATH | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0 && errno == ELOOP) return fail(rule->path, "is a symlink, refused");
  if (fd < 0) return fail(rule->path, strerror(errno));
  struct stat info;
  if (fstat(fd, &info) != 0) {
    close(fd);
    return fail(rule->path, strerror(errno));
  }
  if (S_ISLNK(info.st_mode)) {
    close(fd);
    return fail(rule->path, "is a symlink, refused");
  }
  uint64_t access = rule->writable ? fs : FS_READ_RIGHTS;
  if (!S_ISDIR(info.st_mode)) access &= FS_FILE_RIGHTS;
  int added = add_path_fd(ruleset, fd, access & fs);
  close(fd);
  return added == 0 ? 0 : fail("landlock_add_rule", rule->path);
}

static int add_port_rules(int ruleset, const struct config *config) {
  for (int i = 0; i < config->port_count; i++) {
    struct relay_net_port_attr attr = {.allowed_access = LANDLOCK_ACCESS_NET_CONNECT_TCP, .port = config->ports[i]};
    if (syscall(__NR_landlock_add_rule, ruleset, RELAY_RULE_NET_PORT, &attr, 0U) != 0) {
      return fail("landlock_add_rule tcp", strerror(errno));
    }
  }
  return 0;
}

/*
 * Strips sensitive tokens and every dynamic-linker override (all LD_* variables) before execvp().
 * NODE_OPTIONS is intentionally left intact because the M43 resource governor passes the heap cap there;
 * the permanent fix is the strict environment allowlist from M42 Decision #1.
 */
static int strip_env(void) {
  for (int i = 0; ENV_DENYLIST[i]; i++) unsetenv(ENV_DENYLIST[i]);
  if (!environ) return 0;
  for (size_t i = 0; environ[i];) {
    if (strncmp(environ[i], "LD_", 3) == 0) {
      const char *eq = strchr(environ[i], '=');
      size_t len = eq ? (size_t)(eq - environ[i]) : strlen(environ[i]);
      /* fail closed: an LD_* override that cannot be removed must never reach execvp() */
      char *name = strndup(environ[i], len);
      if (!name) return fail("strndup", strerror(errno));
      const char *before = environ[i];
      unsetenv(name);
      free(name);
      if (environ[i] != before) continue; /* unsetenv compacted environ in place */
    }
    i++;
  }
  return 0;
}

static int apply_sandbox(const struct config *config) {
  int abi = landlock_abi();
  if (abi < 1) return fail("Landlock is not available on this kernel", NULL);
  if (config->tcp_restrict && abi < 4) {
    return fail("TCP restriction requires Landlock ABI 4 or newer", NULL);
  }
  uint64_t fs = handled_fs(abi);
  int net = config->tcp_restrict;
  int ruleset = create_ruleset(abi, fs, net ? LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP : 0);
  if (ruleset < 0) return fail("landlock_create_ruleset", strerror(errno));
  int status = 0;
  for (int i = 0; i < config->path_count && status == 0; i++) status = add_path_rule(ruleset, &config->paths[i], fs);
  if (status == 0 && net) status = add_port_rules(ruleset, config);
  if (status == 0 && restrict_self(ruleset) != 0) status = fail("landlock_restrict_self", strerror(errno));
  close(ruleset);
  return status;
}

static int cmd_exec(int argc, char **argv) {
  long config_fd = 3;
  int at = 2;
  if (at + 1 < argc && !strcmp(argv[at], "--config-fd")) {
    if (parse_int(argv[at + 1], 3, INT_MAX, &config_fd)) return fail("bad --config-fd", argv[at + 1]);
    at += 2;
  }
  if (at >= argc || strcmp(argv[at], "--") != 0 || at + 1 >= argc) return fail("usage", "exec [--config-fd n] -- command [args...]");
  static char buffer[CONFIG_MAX];
  static struct config config;
  ssize_t length = read_config((int)config_fd, buffer, sizeof(buffer));
  if (length < 0) return fail("cannot read config", strerror(errno));
  close((int)config_fd);
  if (parse_config(buffer, (size_t)length, &config) != 0) return fail("malformed config", NULL);
  if (strip_env() != 0) return EXIT_SETUP;
  int status = apply_sandbox(&config);
  if (status != 0) return status;
  execvp(argv[at + 1], argv + at + 1);
  int code = errno == ENOENT ? 127 : 126;
  fprintf(stderr, "relay-sandbox: %s: %s\n", argv[at + 1], strerror(errno));
  return code;
}

/* ---- kill ---- */

/* Reads pgrp (field 5) and starttime (field 22) of /proc/<pid>/stat, parsing after the last ')' of comm. */
static int read_identity(pid_t pid, long long *pgrp, unsigned long long *starttime) {
  char path[64], text[4096];
  snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t length = read(fd, text, sizeof(text) - 1);
  close(fd);
  if (length <= 0) return -1;
  text[length] = '\0';
  const char *cursor = strrchr(text, ')');
  if (!cursor) return -1;
  /* after ')': 3 state, 4 ppid, 5 pgrp, 6 session, 7 tty_nr, 8 tpgid, 9-15 flags..stime, 16-21 cutime..itrealvalue,
     22 starttime */
  int matched = sscanf(cursor + 1, " %*c %*d %lld %*d %*d %*d %*u %*u %*u %*u %*u %*u %*u %*d %*d %*d %*d %*d %*d %llu",
                       pgrp, starttime);
  return matched == 2 ? 0 : -1;
}

/*
 * Verifies <pid>'s process group and boot-relative starttime in /proc/<pid>/stat before signalling -<pgid>.
 * There is a narrow inherent TOCTOU window between read_identity() and kill() because Linux has no pidfd-based
 * signal syscall for process groups; checking (pgid, starttime) closes the long-lived PID-recycling race.
 * If the group leader <pid> has already exited, read_identity() fails and this intentionally returns 4 ("gone")
 * without signalling -<pgid>: once the leader is gone, we can no longer prove the process group is still the same one.
 */
static int cmd_kill(int argc, char **argv) {
  long pid = 0, pgid = 0, sig = SIGTERM;
  if (argc < 5 || argc > 6 || parse_int(argv[2], 1, INT_MAX, &pid) || parse_int(argv[3], 1, INT_MAX, &pgid)) {
    fprintf(stderr, "relay-sandbox: usage: kill <pid> <pgid> <starttime> [signal]\n");
    return 2;
  }
  /* strtoull() skips leading whitespace and wraps a leading '-': only a plain run of digits is a starttime */
  if (!isdigit((unsigned char)argv[4][0])) {
    fprintf(stderr, "relay-sandbox: bad starttime or signal\n");
    return 2;
  }
  char *end = NULL;
  errno = 0;
  unsigned long long expected = strtoull(argv[4], &end, 10);
  if (errno || *end || (argc == 6 && parse_int(argv[5], 1, 64, &sig))) {
    fprintf(stderr, "relay-sandbox: bad starttime or signal\n");
    return 2;
  }
  long long pgrp = -1;
  unsigned long long starttime = 0;
  if (read_identity((pid_t)pid, &pgrp, &starttime) != 0) {
    fprintf(stderr, "relay-sandbox: no process %ld\n", pid);
    return 4;
  }
  if (pgrp != pgid || starttime != expected) {
    fprintf(stderr, "relay-sandbox: process %ld is pgid %lld start %llu, not pgid %ld start %llu: refused\n", pid, pgrp,
            starttime, pgid, expected);
    return 3;
  }
  if (kill(-(pid_t)pgid, (int)sig) != 0) {
    if (errno == ESRCH) return 4;
    fprintf(stderr, "relay-sandbox: kill: %s\n", strerror(errno));
    return 1;
  }
  return 0;
}

int main(int argc, char **argv) {
  /* First, before any config is read: nothing else may ptrace this process or read its /proc files. */
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) return fail("PR_SET_DUMPABLE", strerror(errno));
  if (argc >= 2 && !strcmp(argv[1], "probe")) return cmd_probe();
  if (argc >= 2 && !strcmp(argv[1], "exec")) return cmd_exec(argc, argv);
  if (argc >= 2 && !strcmp(argv[1], "kill")) return cmd_kill(argc, argv);
  fprintf(stderr, "relay-sandbox: usage: relay-sandbox probe | exec [--config-fd n] -- command... | kill pid pgid starttime [signal]\n");
  return 2;
}
