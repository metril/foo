set -eu
# u0..u19 use the distribution's own login shell; each test takes its own.
add() { # name shell
    if command -v useradd >/dev/null; then
        useradd -m -s "$2" "$1"
    else
        adduser -D -s "$2" "$1"
    fi
    echo "$1:e2e-password" | chpasswd
}
default=/bin/bash
[ -f /etc/alpine-release ] && default=/bin/ash
i=0
while [ $i -lt 20 ]; do
    add "u$i" "$default"
    i=$((i + 1))
done
add noisy /bin/bash
add fishy "$(command -v fish)"
add zshy "$(command -v zsh)"
home() { eval echo "~$1"; }
# Shells that print on login, interactive or not.
printf 'echo "Welcome from .bashrc"\necho "FOO1 is not yet, FOO"\nPS1="$ "\n' >"$(home noisy)/.bashrc"
printf '. ~/.bashrc\necho "Welcome from .profile"\n' >"$(home noisy)/.bash_profile"
mkdir -p "$(home fishy)/.config/fish"
printf 'echo "Welcome from config.fish"\n' >"$(home fishy)/.config/fish/config.fish"
printf 'echo "Welcome from .zshenv"\n' >"$(home zshy)/.zshenv"
printf 'PROMPT="%% "\n' >"$(home zshy)/.zshrc"
chown -R fishy:fishy "$(home fishy)"
chown -R noisy:noisy "$(home noisy)"
chown -R zshy:zshy "$(home zshy)"
echo 'Message of the day: nothing to report.' >/etc/motd
echo 'Authorised use only. This banner precedes the login.' >/etc/banner
cat >/etc/ssh/sshd_config.e2e <<'CONF'
# The test run's public keys, mounted read-only.
AuthorizedKeysFile /keys/authorized_keys
StrictModes no
PasswordAuthentication yes
Banner /etc/banner
PrintMotd yes
MaxSessions 20
MaxStartups 100
CONF
# The first value wins, so these go first.
sed -i '1i Include /etc/ssh/sshd_config.e2e' /etc/ssh/sshd_config
ssh-keygen -A >/dev/null
mkdir -p /run/sshd
