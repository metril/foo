# Playwright's browsers, with the programs the tests run under `foo`: real sudo,
# sudo-rs and ssh, which run only in a container.
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    htop openssh-client openssh-server python3 sudo sudo-rs vim zsh && rm -rf /var/lib/apt/lists/*
RUN ssh-keygen -A && mkdir -p /run/sshd && echo 'Defaults timestamp_timeout=0' >/etc/sudoers.d/timestamp
COPY entry.sh /entry.sh
ENTRYPOINT ["sh", "/entry.sh"]
