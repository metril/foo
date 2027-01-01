FROM alpine:3.21
RUN apk add --no-cache openssh vim htop less tmux fish zsh bash procps-ng
COPY setup.sh /setup.sh
RUN sh /setup.sh && rm /setup.sh
CMD ["/usr/sbin/sshd", "-D", "-e"]
