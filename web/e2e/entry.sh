# Inside the test container, as root: gives the user who runs the tests a
# password that sudo and sshd take, starts sshd, and becomes that user.
set -eu
name=$(getent passwd "$E2E_UID" | cut -d: -f1)
if [ -z "$name" ]; then
    name=e2e
    getent group "$E2E_GID" >/dev/null || groupadd -g "$E2E_GID" "$name"
    useradd -u "$E2E_UID" -g "$E2E_GID" -M -d /tmp "$name"
fi
usermod -s /bin/bash "$name"
echo "$name:$E2E_PASSWORD" | chpasswd
echo "$name ALL=(ALL) ALL" >/etc/sudoers.d/e2e
chmod 440 /etc/sudoers.d/e2e
/usr/sbin/sshd -o ListenAddress=127.0.0.1
exec setpriv --reuid="$E2E_UID" --regid="$E2E_GID" --init-groups \
    env HOME=/tmp USER="$name" LOGNAME="$name" /src/web/node_modules/.bin/playwright test "$@"
