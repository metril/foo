/* `ssh`, run as a child of this process, which passes on signals and its exit.
 *
 * Foundation on Linux learns that a child ended from a descriptor the child
 * inherits. ssh closes every descriptor above 2 as it starts, so Foundation
 * would take it for gone and block, waiting, while it still runs. This process
 * keeps that descriptor open. Darwin watches the process itself and needs none
 * of this. */
#include <signal.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <unistd.h>

static volatile pid_t child;

static void forward(int signal) { kill(child, signal); }

int main(int argc, char **argv) {
    (void)argc;
    sigset_t block, old;
    sigemptyset(&block);
    sigaddset(&block, SIGTERM);
    sigaddset(&block, SIGINT);
    sigaddset(&block, SIGHUP);
    sigprocmask(SIG_BLOCK, &block, &old);
    child = fork();
    if (child < 0) return 255;
    if (child == 0) {
        sigprocmask(SIG_SETMASK, &old, NULL);
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        execv("/usr/bin/ssh", argv);
        _exit(127);
    }
    struct sigaction action = {0};
    action.sa_handler = forward;
    action.sa_flags = SA_RESTART;
    sigaction(SIGTERM, &action, NULL);
    sigaction(SIGINT, &action, NULL);
    sigaction(SIGHUP, &action, NULL);
    sigprocmask(SIG_SETMASK, &old, NULL);
    /* The streams are ssh's alone, so that their ends mean what they say. */
    int null = open("/dev/null", O_RDWR);
    for (int fd = 0; fd < 3; fd++) dup2(null, fd);
    int status = 0;
    while (waitpid(child, &status, 0) < 0) {}
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    signal(WTERMSIG(status), SIG_DFL);
    raise(WTERMSIG(status));
    return 128 + WTERMSIG(status);
}
