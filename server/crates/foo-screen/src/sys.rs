//! Process confinement, and every `unsafe` in this crate. Linux x86-64.

use std::io;
use std::time::Duration;

/// Exit as soon as the server's end of the socket closes, however it died and
/// whatever the main thread is doing. The thread sleeps in `poll` until then.
pub fn exit_on_hangup() -> io::Result<()> {
    std::thread::Builder::new()
        .stack_size(64 << 10)
        .spawn(|| {
            let mut fd = libc::pollfd {
                fd: 0,
                events: libc::POLLRDHUP,
                revents: 0,
            };
            // SAFETY: one valid pollfd; `_exit` has no preconditions.
            unsafe {
                while libc::poll(&mut fd, 1, -1) < 1 {}
                libc::_exit(0);
            }
        })
        .map(drop)
}

/// Close everything but standard input, output and error.
pub fn close_inherited() {
    // SAFETY: nothing in this process has opened a descriptor yet.
    unsafe {
        if libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) != 0 {
            for fd in 3..4096 {
                libc::close(fd);
            }
        }
    }
}

pub fn limit_resources(address_space: u64) {
    let exactly = |value| libc::rlimit {
        rlim_cur: value,
        rlim_max: value,
    };
    // SAFETY: valid structs and no other pointers. A failure means a lower
    // hard limit is already set. Not dumpable also keeps a piped core handler
    // from running.
    unsafe {
        libc::setrlimit(libc::RLIMIT_AS, &exactly(address_space));
        libc::setrlimit(libc::RLIMIT_CORE, &exactly(0));
        libc::prctl(libc::PR_SET_DUMPABLE, 0);
    }
}

fn timer(value: Duration) -> libc::itimerval {
    let zero = libc::timeval {
        tv_sec: 0,
        tv_usec: 0,
    };
    libc::itimerval {
        it_interval: zero,
        it_value: libc::timeval {
            tv_sec: value.as_secs() as _,
            tv_usec: value.subsec_micros() as _,
        },
    }
}

/// Run `work` with `budget` of CPU time; `SIGPROF` kills the process when it
/// is used up. Returns what is left.
pub fn with_cpu_budget<T>(budget: Duration, work: impl FnOnce() -> T) -> (T, Duration) {
    let armed = timer(budget.max(Duration::from_millis(1)));
    let mut left = timer(Duration::ZERO);
    // SAFETY: valid structs; `left` receives the previous value on disarm.
    unsafe { libc::setitimer(libc::ITIMER_PROF, &armed, std::ptr::null_mut()) };
    let out = work();
    let off = timer(Duration::ZERO);
    // SAFETY: as above.
    unsafe { libc::setitimer(libc::ITIMER_PROF, &off, &mut left) };
    let left = Duration::new(
        left.it_value.tv_sec as u64,
        left.it_value.tv_usec as u32 * 1000,
    );
    (out, left)
}

/// True if input is waiting on standard input.
pub fn input_pending() -> bool {
    let mut fd = libc::pollfd {
        fd: 0,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid pollfd and no waiting.
    unsafe { libc::poll(&mut fd, 1, 0) != 0 }
}

/// What the process still needs: memory, its socket, timers and dying. No
/// call that opens a file, makes a socket, starts a thread or runs a program.
/// Those that could reach another process are in `sandbox`, with limits.
const ALLOWED: &[libc::c_long] = &[
    libc::SYS_read,
    libc::SYS_write,
    libc::SYS_readv,
    libc::SYS_writev,
    libc::SYS_recvfrom,
    libc::SYS_sendto,
    libc::SYS_close,
    libc::SYS_poll,
    libc::SYS_ppoll,
    libc::SYS_mmap,
    libc::SYS_mremap,
    libc::SYS_munmap,
    libc::SYS_mprotect,
    libc::SYS_madvise,
    libc::SYS_brk,
    libc::SYS_futex,
    libc::SYS_sched_yield,
    libc::SYS_membarrier,
    libc::SYS_rseq,
    libc::SYS_clock_gettime,
    libc::SYS_nanosleep,
    libc::SYS_clock_nanosleep,
    libc::SYS_restart_syscall,
    libc::SYS_getrandom,
    libc::SYS_setitimer,
    libc::SYS_getitimer,
    libc::SYS_rt_sigaction,
    libc::SYS_rt_sigprocmask,
    libc::SYS_rt_sigreturn,
    libc::SYS_sigaltstack,
    libc::SYS_getpid,
    libc::SYS_gettid,
    libc::SYS_exit,
    libc::SYS_exit_group,
];

/// Refuse every other system call with `EPERM`, on all threads. False where
/// the kernel has no seccomp; the process then runs unconfined.
pub fn sandbox() -> bool {
    const LOAD: u16 = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
    const EQUAL: u16 = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
    const RETURN: u16 = (libc::BPF_RET | libc::BPF_K) as u16;
    const ARCH_X86_64: u32 = 0xc000_003e;
    let op = |code, k, jt, jf| libc::sock_filter { code, jt, jf, k };
    // `seccomp_data`: the call number at 0, the architecture at 4.
    let mut filter = vec![
        op(LOAD, 4, 0, 0),
        op(EQUAL, ARCH_X86_64, 1, 0),
        op(RETURN, libc::SECCOMP_RET_KILL_PROCESS, 0, 0),
        op(LOAD, 0, 0, 0),
    ];
    let allow = op(RETURN, libc::SECCOMP_RET_ALLOW, 0, 0);
    let refuse = op(RETURN, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32, 0, 0);
    for &call in ALLOWED {
        filter.push(op(EQUAL, call as u32, 0, 1));
        filter.push(allow);
    }
    // Calls that can reach another process, allowed only for some values of
    // one argument. `args` of `seccomp_data` start at 16, eight bytes each.
    // SAFETY: no preconditions.
    let pid = unsafe { libc::getpid() } as u32;
    let commands = [libc::F_GETFD, libc::F_SETFD, libc::F_GETFL].map(|c| c as u32);
    let guarded: [(libc::c_long, u32, &[u32]); 3] = [
        (libc::SYS_tgkill, 0, &[pid]),
        // 0 is the caller.
        (libc::SYS_sched_getaffinity, 0, &[0, pid]),
        // Not `F_SETOWN`, which aims signals at other processes.
        (libc::SYS_fcntl, 1, &commands),
    ];
    for (call, argument, values) in guarded {
        let n = values.len() as u8;
        filter.push(op(EQUAL, call as u32, 0, n + 3));
        filter.push(op(LOAD, 16 + 8 * argument, 0, 0));
        for (i, &value) in values.iter().enumerate() {
            let left = n - 1 - i as u8;
            filter.push(op(EQUAL, value, left, u8::from(left == 0)));
        }
        filter.push(allow);
        filter.push(refuse);
    }
    filter.push(refuse);
    let program = libc::sock_fprog {
        len: filter.len() as u16,
        filter: filter.as_mut_ptr(),
    };
    // SAFETY: the program and its filter outlive the call, which copies them.
    unsafe {
        libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
            && libc::syscall(
                libc::SYS_seccomp,
                libc::SECCOMP_SET_MODE_FILTER,
                libc::SECCOMP_FILTER_FLAG_TSYNC,
                &program,
            ) == 0
    }
}
