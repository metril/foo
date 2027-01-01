# Foo starts a login bash as `bash --posix` with ENV naming this file, which is
# then the only one bash reads. It leaves posix mode, reads the files a login
# shell reads, and adds the marks (OSC 133 and OSC 7).
set +o posix
shopt -u inherit_errexit 2>/dev/null
if [[ -n ${_foo_env+x} ]]; then
  export ENV="$_foo_env"
  unset _foo_env
else
  unset ENV
fi
# In posix mode the history file is another one.
if [[ -n ${_foo_histfile-} ]]; then
  unset _foo_histfile
else
  HISTFILE=$HOME/.bash_history
fi
# As is how often mail is looked for.
if [[ ${MAILCHECK-} == 600 && ${MAILCHECK@a} != *x* ]]; then
  MAILCHECK=60
fi

# Defined before your files are read, so that no alias of yours applies.
if ((BASH_VERSINFO[0] > 4 || BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4)); then
  # Closes a command that was opened: $1 is its status.
  _foo_done() {
    if [[ ${_foo_armed-} == 0 ]]; then
      builtin printf '\033]133;D;%s\007' "$1" 2>/dev/null >/dev/tty
      _foo_armed=1
    fi
  }

  _foo_folder() {
    builtin local LC_ALL=C i c n url=
    for ((i = 0; i < ${#PWD}; i++)); do
      c=${PWD:i:1}
      if [[ $c != [a-zA-Z0-9/._~-] ]]; then
        builtin printf -v n %d "'$c"
        builtin printf -v c '%%%02X' "$((n & 255))"
      fi
      url+=$c
    done
    builtin printf '\033]7;file://%s%s\007' "${HOSTNAME-}" "$url" 2>/dev/null >/dev/tty
    _foo_pwd=$PWD
  }

  # First in PROMPT_COMMAND. It passes the command's status on.
  _foo_prompt() {
    builtin local code=$?
    _foo_done "$code"
    # Unlike A, P starts no new line, which the server's screen would do and
    # the terminal you look at would not.
    builtin printf '\033]133;P;k=i\007' 2>/dev/null >/dev/tty
    [[ $PWD == "${_foo_pwd-}" ]] || _foo_folder
    _foo_armed=1
    return "$code"
  }

  # Last in PROMPT_COMMAND, after whatever sets the prompt.
  _foo_after() {
    # Only if _foo_prompt has been taken out.
    _foo_done "$?"
    # An exported prompt would pass the mark on, and a final \ would take it in.
    if [[ ${PS1-} != *"$_foo_b"* && ! ${PS1-} =~ (^|[^\\])(\\\\)*\\$ ]]; then
      [[ ${PS1@a} == *x* ]] || PS1=${PS1-}$_foo_b
    fi
  }

  _foo_install() {
    # Exported, they would name these functions to other shells.
    shopt -q promptvars && ! [[ -o allexport ]] || return 0
    [[ ! ${PS0+set} || ${PS0@a} != *[xr]* ]] || return 0
    [[ ! ${PROMPT_COMMAND+set} || ${PROMPT_COMMAND@a} != *[xr]* ]] || return 0
    [[ ! ${PS0-} =~ (^|[^\\])(\\\\)*\\$ ]] || return 0

    _foo_b='\[\e]133;B\a\]'
    # PS0 is shown before a command, and not for an empty line. The subscripts
    # are arithmetic: the second notes that it has been, without a subshell.
    _foo_mark=('' $'\e]133;C\a')
    _foo_armed=1
    PS0=${PS0-}'${_foo_mark[_foo_armed]}${_foo_mark[_foo_armed=0]}'
    if ((BASH_VERSINFO[0] > 5 || BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1)); then
      PROMPT_COMMAND=('_foo_prompt && :' "${PROMPT_COMMAND[@]}")
    else
      PROMPT_COMMAND=$'_foo_prompt && :\n'${PROMPT_COMMAND-}
    fi
    # _foo_after goes last, but before bash-preexec's installer, which takes
    # what follows it at the first prompt for your first command.
    builtin local i part installer="${__bp_install_string-}"
    if [[ -n $installer ]]; then
      for i in "${!PROMPT_COMMAND[@]}"; do
        part=${PROMPT_COMMAND[i]}
        if [[ $part == *"$installer"* ]]; then
          PROMPT_COMMAND[i]=${part%%"$installer"*}$'\n_foo_after\n'$installer${part#*"$installer"}
          return
        fi
      done
    fi
    if ((BASH_VERSINFO[0] > 5 || BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1)); then
      PROMPT_COMMAND+=(_foo_after)
    else
      PROMPT_COMMAND+=$'\n_foo_after'
    fi
  }
fi

# `&&` and `||` keep `set -e` in one of these from ending the shell here.
_foo_status=0
if [ -r /etc/profile ]; then
  . /etc/profile && _foo_status=0 || _foo_status=$?
fi
if [ -r ~/.bash_profile ]; then
  . ~/.bash_profile && _foo_status=0 || _foo_status=$?
elif [ -r ~/.bash_login ]; then
  . ~/.bash_login && _foo_status=0 || _foo_status=$?
elif [ -r ~/.profile ]; then
  . ~/.profile && _foo_status=0 || _foo_status=$?
fi

# A DEBUG trap of yours would see our commands as its own. bash-preexec, which
# sets one, is made for sharing the prompt.
if declare -F _foo_install >/dev/null; then
  if [[ -n ${bash_preexec_imported-}${__bp_imported-} || -z $(trap -p DEBUG) ]]; then
    _foo_install
  fi
  unset -f _foo_install
fi
# The first prompt sees the status your files ended with.
if [[ $- != *e* ]]; then
  _foo_return() {
    local code=$_foo_status
    unset _foo_status
    unset -f _foo_return
    return "$code"
  }
  _foo_return
else
  unset _foo_status
fi
