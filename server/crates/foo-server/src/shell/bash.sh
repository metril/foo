# Foo starts a login bash as `bash --posix` with ENV naming this file, which is
# then the only one bash reads. It leaves posix mode, reads the files a login
# shell reads, and adds the marks (OSC 133 and OSC 7). The prompt and its
# variables are left alone.
set +o posix
shopt -u inherit_errexit 2>/dev/null
if [[ -n ${_foo_env+x} ]]; then
  export ENV="$_foo_env"
  unset _foo_env
else
  unset ENV
fi
# posix mode has its own history file and mail interval.
if [[ -n ${_foo_histfile-} ]]; then
  unset _foo_histfile
else
  HISTFILE=$HOME/.bash_history
fi
if [[ -n ${_foo_mailcheck-} ]]; then
  unset _foo_mailcheck
else
  MAILCHECK=60
fi

# Each branch is read whole before your files are, so that no alias of yours
# applies to it. `&& :` keeps `set -e` in a file from ending the shell here.
# Older than 5.1 there is no PROMPT_COMMAND array, and no marks.
if ((BASH_VERSINFO[0] > 5 || BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1)); then
  _foo_folder() {
    # A read-only LC_ALL: the folder is not reported.
    builtin local LC_ALL=C _foo_i _foo_c _foo_n _foo_url= || return 0
    for ((_foo_i = 0; _foo_i < ${#PWD}; _foo_i++)); do
      _foo_c=${PWD:_foo_i:1}
      if [[ $_foo_c != [a-zA-Z0-9/._~-] ]]; then
        builtin printf -v _foo_n %d "'$_foo_c"
        builtin printf -v _foo_c '%%%02X' "$((_foo_n & 255))"
      fi
      _foo_url+=$_foo_c
    done
    builtin printf '\033]7;file://%s%s\007' "${HOSTNAME-}" "$_foo_url" 2>/dev/null >/dev/tty || :
    _foo[4]=$PWD
  }

  # In PROMPT_COMMAND, after yours. bash gives each entry the command's status.
  _foo_prompt() {
    builtin local _foo_code=$?
    if ((_foo[3])); then
      builtin printf '\033]133;D;%s\007' "$_foo_code" 2>/dev/null >/dev/tty || :
      _foo[3]=0
    fi
    # Unlike A, P starts no new line, which the server's screen would do and
    # the terminal you look at would not.
    builtin printf '\033]133;P;k=i\007' 2>/dev/null >/dev/tty || :
    [[ $PWD == "${_foo[4]}" ]] || _foo_folder
    _foo[2]=1
  }

  _foo_install() {
    builtin local _foo_a _foo_i _foo_p _foo_hook _foo_installer="${__bp_install_string-}"
    builtin local -a _foo_all
    # Exported, they would name these functions to other shells. A trace sent
    # to BASH_XTRACEFD would get past the redirection that hides ours.
    shopt -q promptvars && ! [[ -o allexport ]] && [[ -z ${BASH_XTRACEFD-} ]] || return 0
    for _foo_a in PS0 PROMPT_COMMAND; do
      _foo_p=$(builtin declare -p "$_foo_a" 2>/dev/null) || :
      _foo_p=${_foo_p#declare -}
      [[ ${_foo_p%% *} != *[xr]* ]] || return 0
    done
    # A final \ would take in what is added.
    _foo_a=${PS0-}
    _foo_a=${_foo_a##*[!\\]}
    ((${#_foo_a} % 2 == 0)) || return 0

    # An array, which is never exported: nothing, the mark for a command,
    # whether a prompt is up, whether a command is open, and the folder.
    _foo=('' $'\e]133;C\a' 0 0 '')
    # PS0 is shown before a command, and not for an empty line. The subscripts
    # are arithmetic: the second notes what was shown, without a subshell.
    PS0=${PS0-}'${_foo[2]+${_foo[_foo[2]]}${_foo[_foo[3]|=_foo[2], _foo[2]=0, 0]}}'

    # Yours stays first, where `PROMPT_COMMAND=...` changes it. Ours goes last,
    # but before bash-preexec's installer, which takes what follows it at the
    # first prompt for your first command.
    [[ ${PROMPT_COMMAND[0]+x} ]] || PROMPT_COMMAND[0]=
    _foo_hook=$'{\n_foo_prompt\n} 2>/dev/null'
    for _foo_i in "${!PROMPT_COMMAND[@]}"; do
      _foo_p=${PROMPT_COMMAND[_foo_i]}
      if [[ -n $_foo_hook && -n $_foo_installer && $_foo_p == *"$_foo_installer"* ]]; then
        _foo_all+=("${_foo_p%%"$_foo_installer"*}" "$_foo_hook")
        _foo_all+=("$_foo_installer${_foo_p#*"$_foo_installer"}")
        _foo_hook=
      else
        _foo_all+=("$_foo_p")
      fi
    done
    [[ -z $_foo_hook ]] || _foo_all+=("$_foo_hook")
    PROMPT_COMMAND=("${_foo_all[@]}")
  }

  # Takes our temporary entry out of PROMPT_COMMAND, wherever your files have
  # moved it, and numbers what they added after it as if it had not been there.
  _foo_tidy() {
    builtin local _foo_d _foo_i _foo_n=-1 _foo_gone= _foo_moved=
    builtin local -a _foo_all
    _foo_d=$(builtin declare -p PROMPT_COMMAND 2>/dev/null) || :
    _foo_d=${_foo_d#declare -}
    _foo_d=${_foo_d%% *}
    [[ $_foo_d != *r* ]] || return 0
    for _foo_i in "${!PROMPT_COMMAND[@]}"; do
      if [[ ${PROMPT_COMMAND[_foo_i]} == "$_foo_entry" ]]; then
        _foo_gone=1
        ((_foo_i == 9999)) || _foo_moved=1
      else
        if [[ -n $_foo_gone ]] || ((_foo_i > 9999)); then
          _foo_n=$((_foo_n + 1))
        else
          _foo_n=$_foo_i
        fi
        _foo_all[_foo_n]=${PROMPT_COMMAND[_foo_i]}
      fi
    done
    builtin unset PROMPT_COMMAND
    # A plain variable again, unless your files made an array of it.
    if [[ ${!_foo_all[*]} == 0 && -z $_foo_moved ]]; then
      PROMPT_COMMAND=${_foo_all[0]}
    else
      for _foo_i in "${!_foo_all[@]}"; do
        PROMPT_COMMAND[_foo_i]=${_foo_all[_foo_i]}
      done
    fi
    [[ $_foo_d != *x* ]] || builtin export PROMPT_COMMAND
  }

  # What is left to do after your files, in one function: a DEBUG trap sees the
  # call, and nothing in it.
  _foo_end() {
    builtin local _foo_code=$_foo_status _foo_debug=$1
    _foo_tidy
    # A DEBUG trap of yours would see our commands as its own at every prompt.
    # bash-preexec, which sets one, is made for sharing the prompt.
    [[ -n $_foo_debug && -z ${bash_preexec_imported-}${__bp_imported-} ]] || _foo_install
    [[ ${_foo+x} ]] || builtin unset -f _foo_folder _foo_prompt
    builtin unset _foo_status _foo_entry _foo_abort
    builtin unset -f _foo_install _foo_tidy _foo_end
    builtin return "$_foo_code"
  }

  # Ctrl-C in one of your files also stops the reading of this one. The first
  # prompt then runs this, and the shell is left unmarked. The trap is taken
  # away here and below, not in a function, which cannot see it.
  _foo_abort='[[ $(\builtin trap -p RETURN) != *_foo_status* ]] || \builtin trap - RETURN
    \_foo_tidy
    \builtin unset -f _foo_folder _foo_prompt _foo_install _foo_tidy _foo_end
    \builtin unset _foo_status _foo_entry _foo_abort'
  _foo_entry='{ \eval "${_foo_abort-}"; } 2>/dev/null'
  PROMPT_COMMAND[9999]=$_foo_entry

  # A file's last status is what the first prompt sees. `return` hides it from
  # us, but not from this trap.
  _foo_status=0
  builtin trap '{ _foo_status=$?; } >/dev/null 2>&1' RETURN
  # From here on a DEBUG trap of yours may be set. It runs where our commands
  # are redirected, so that a title it prints for one of ours goes nowhere.
  if [ -r /etc/profile ]; then . /etc/profile && { :; } >/dev/null; fi
  # systemd's script there leaves index 0 empty for your `PROMPT_COMMAND=`,
  # unless the variable exists, as it does with our entry in it.
  { [[ ${PROMPT_COMMAND[0]+x} || ${PROMPT_COMMAND[10000]-} != __systemd_osc_context_precmdline ]] ||
    PROMPT_COMMAND[0]=; } >/dev/null 2>&1
  if { [ -r ~/.bash_profile ]; } >/dev/null 2>&1; then
    . ~/.bash_profile && { :; } >/dev/null
  elif { [ -r ~/.bash_login ]; } >/dev/null 2>&1; then
    . ~/.bash_login && { :; } >/dev/null
  elif { [ -r ~/.profile ]; } >/dev/null 2>&1; then
    . ~/.profile && { :; } >/dev/null
  fi

  # Quiet, should a file have left `set -x` on.
  {
    [[ $(builtin trap -p RETURN) != *_foo_status* ]] || builtin trap - RETURN
    _foo_end "$(builtin trap -p DEBUG)" && :
  } >/dev/null 2>&1
else
  if [ -r /etc/profile ]; then . /etc/profile && { :; } >/dev/null; fi
  if { [ -r ~/.bash_profile ]; } >/dev/null 2>&1; then
    . ~/.bash_profile && { :; } >/dev/null
  elif { [ -r ~/.bash_login ]; } >/dev/null 2>&1; then
    . ~/.bash_login && { :; } >/dev/null
  elif { [ -r ~/.profile ]; } >/dev/null 2>&1; then
    . ~/.profile && { :; } >/dev/null
  fi
fi
