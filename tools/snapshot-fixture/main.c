/* Record real terminal sessions with libghostty-vt: run a program on a pty,
 * feed its output to a terminal, type at it, then write out the raw output,
 * a snapshot of the terminal and the visible text.
 *
 * usage: snapshot-fixture OUT_DIR
 */
/* The calls under assert() do the work, so it must never compile out. */
#undef NDEBUG
#include <assert.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include <ghostty/vt.h>

#define COLS 80
#define ROWS 24
/* A program is done reacting once it is silent this long. */
#define QUIET_MS 700

static FILE *out_file(const char *dir, const char *name, const char *suffix) {
  char path[1024];
  snprintf(path, sizeof path, "%s/%s%s", dir, name, suffix);
  FILE *f = fopen(path, "wb");
  assert(f != NULL);
  return f;
}

static void write_all(int fd, const uint8_t *data, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, data, len);
    assert(n > 0);
    data += n;
    len -= (size_t)n;
  }
}

/* Answer the program's queries, as the server would. */
static void reply(GhosttyTerminal t, void *userdata, const uint8_t *data,
                  size_t len) {
  (void)t;
  write_all(*(int *)userdata, data, len);
}

static void drain(int fd, GhosttyTerminal t, FILE *raw) {
  struct pollfd p = {.fd = fd, .events = POLLIN};
  uint8_t buf[4096];
  while (poll(&p, 1, QUIET_MS) > 0) {
    ssize_t n = read(fd, buf, sizeof buf);
    if (n <= 0) return;
    fwrite(buf, 1, (size_t)n, raw);
    ghostty_terminal_vt_write(t, buf, (size_t)n);
  }
}

static bool to_file(void *userdata, const uint8_t *data, size_t len) {
  return fwrite(data, 1, len, userdata) == len;
}

static void write_text(GhosttyTerminal t, FILE *f) {
  GhosttyFormatterTerminalOptions opts =
      GHOSTTY_INIT_SIZED(GhosttyFormatterTerminalOptions);
  opts.emit = GHOSTTY_FORMATTER_FORMAT_PLAIN;
  opts.trim = true;
  GhosttyFormatter formatter;
  assert(ghostty_formatter_terminal_new(NULL, &formatter, t, opts) ==
         GHOSTTY_SUCCESS);
  GhosttyWriter writer = {.write = to_file, .userdata = f};
  assert(ghostty_formatter_format(formatter, writer) == GHOSTTY_SUCCESS);
  ghostty_formatter_free(formatter);
}

static void record(const char *dir, const char *name, char *const argv[],
                   const char *const keys[]) {
  GhosttyTerminal t;
  assert(ghostty_terminal_new(NULL, &t, COLS, ROWS) == GHOSTTY_SUCCESS);
  /* Snapshots need the unfinished input tracked from the start. */
  const size_t continuation_max = 1024 * 1024;
  assert(ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES,
                              &continuation_max) == GHOSTTY_SUCCESS);
  assert(ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES,
                              NULL) == GHOSTTY_SUCCESS);

  int fd;
  struct winsize size = {.ws_row = ROWS, .ws_col = COLS};
  pid_t pid = forkpty(&fd, NULL, NULL, &size);
  assert(pid >= 0);
  if (pid == 0) {
    execvp(argv[0], argv);
    _exit(127);
  }
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_USERDATA, &fd);
  ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_WRITE_PTY, (const void *)reply);

  FILE *raw = out_file(dir, name, ".vt");
  drain(fd, t, raw);
  for (size_t i = 0; keys[i] != NULL; i++) {
    write_all(fd, (const uint8_t *)keys[i], strlen(keys[i]));
    drain(fd, t, raw);
  }
  fclose(raw);

  /* Capture while the program is still running. */
  uint8_t *snapshot;
  size_t len;
  assert(ghostty_snapshot_encode_alloc(t, NULL, &snapshot, &len) ==
         GHOSTTY_SUCCESS);
  FILE *f = out_file(dir, name, ".snapshot");
  fwrite(snapshot, 1, len, f);
  fclose(f);
  f = out_file(dir, name, ".expected.txt");
  write_text(t, f);
  fclose(f);

  /* The snapshot must restore on its own. */
  GhosttySnapshotDecoder decoder;
  GhosttyTerminal restored;
  assert(ghostty_snapshot_decoder_new_buf(NULL, &decoder, snapshot, len) ==
         GHOSTTY_SUCCESS);
  assert(ghostty_snapshot_decoder_decode(decoder, &restored) ==
         GHOSTTY_SUCCESS);
  f = out_file(dir, name, ".restored.txt");
  write_text(restored, f);
  fclose(f);

  ghostty_snapshot_decoder_free(decoder);
  ghostty_terminal_free(restored);
  ghostty_free(NULL, snapshot, len);
  kill(pid, SIGKILL);
  waitpid(pid, NULL, 0);
  close(fd);
  ghostty_terminal_free(t);
}

/* Numbered lines ending at 600, as the same pane looks with less and with more
 * of its history. */
static void history(const char *dir, const char *name, int first) {
  GhosttyTerminal t;
  assert(ghostty_terminal_new(NULL, &t, COLS, ROWS) == GHOSTTY_SUCCESS);
  const size_t continuation_max = 1024 * 1024;
  assert(ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES,
                              &continuation_max) == GHOSTTY_SUCCESS);
  assert(ghostty_terminal_set(t, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES,
                              NULL) == GHOSTTY_SUCCESS);
  for (int i = first; i <= 600; i++) {
    char line[32];
    int n = snprintf(line, sizeof line, "%sline %d", i == first ? "" : "\r\n", i);
    ghostty_terminal_vt_write(t, (const uint8_t *)line, (size_t)n);
  }
  uint8_t *snapshot;
  size_t len;
  assert(ghostty_snapshot_encode_alloc(t, NULL, &snapshot, &len) ==
         GHOSTTY_SUCCESS);
  FILE *f = out_file(dir, name, ".snapshot");
  fwrite(snapshot, 1, len, f);
  fclose(f);
  ghostty_free(NULL, snapshot, len);
  ghostty_terminal_free(t);
}

static void write_sample(void) {
  FILE *f = fopen("sample.py", "w");
  assert(f != NULL);
  fputs("\"\"\"Fixture file edited in vim.\"\"\"\n\n", f);
  for (int i = 1; i <= 20; i++)
    fprintf(f,
            "def step_%02d(value):\n"
            "    # add %d, then report it\n"
            "    print(f\"step %d: {value + %d}\")\n\n",
            i, i, i, i);
  fclose(f);
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  const char *out = argv[1];

  /* Nothing from the host environment may end up in a fixture. */
  clearenv();
  setenv("PATH", "/usr/bin:/bin", 1);
  setenv("HOME", "/tmp", 1);
  setenv("LANG", "C.UTF-8", 1);
  setenv("TERM", "xterm-256color", 1);
  setenv("PS1", "\\[\\e[1;32m\\]demo\\[\\e[0m\\]$ ", 1);
  char work[] = "/tmp/fixture-XXXXXX";
  assert(mkdtemp(work) != NULL && chdir(work) == 0);
  write_sample();

  char *vim[] = {"vim",
                 "-Nu",
                 "NONE",
                 "-i",
                 "NONE",
                 "-n",
                 "-c",
                 "syntax on",
                 "-c",
                 "set number ruler showcmd mouse=a ttymouse=sgr t_BE=\x1b[?2004h",
                 "sample.py",
                 NULL};
  const char *const vim_keys[] = {"12G", "/report\r", NULL};
  record(out, "vim", vim, vim_keys);

  char *shell[] = {"bash", "--norc", "--noprofile", "-i", NULL};
  const char *const shell_keys[] = {
      "printf '\\033[1mbold\\033[0m \\033[3mitalic\\033[0m "
      "\\033[4munderline\\033[0m \\033[7mreverse\\033[0m\\n'\r",
      "for i in {0..15}; do printf '\\033[48;5;%dm  ' $i; done; "
      "printf '\\033[0m\\n'\r",
      "printf '\\033[38;2;255;128;0mtruecolor\\033[0m\\n'\r",
      "echo 'wide: \xe4\xbd\xa0\xe5\xa5\xbd emoji: \xf0\x9f\x9a\x80 "
      "accents: caf\xc3\xa9'\r",
      "seq -s ' ' 1 60\r",
      NULL};
  record(out, "shell", shell, shell_keys);

  /* Only for size reporting: a screen with a long scrollback. */
  const char *const long_keys[] = {
      "for i in {1..10000}; do printf '\\033[32mINFO\\033[0m request %d "
      "handled in %d ms\\n' $i $((i % 97)); done\r",
      NULL};
  record(out, "scrollback10k", shell, long_keys);

  history(out, "history-short", 401);
  history(out, "history-long", 1);

  unlink("sample.py");
  rmdir(work);
  return 0;
}
