# A host as Foo first finds it: sshd and plain users, no Foo.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-server vim htop less tmux fish zsh procps && rm -rf /var/lib/apt/lists/*
COPY setup.sh /setup.sh
RUN sh /setup.sh && rm /setup.sh
CMD ["/usr/sbin/sshd", "-D", "-e"]
