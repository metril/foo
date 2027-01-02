# Foo puts its folder first in XDG_DATA_DIRS so that fish reads this. It takes
# the folder out again. fish 4 sends the marks itself; for fish 3 they are
# added here (OSC 133 and OSC 7).
if set -q _foo_data_dir
    set -l rest (string split : -- "$XDG_DATA_DIRS" | string match -v -- $_foo_data_dir | string join :)
    if set -q _foo_data_unset; and test "$rest" = /usr/local/share:/usr/share
        set -e XDG_DATA_DIRS
    else
        set -gx XDG_DATA_DIRS $rest
    end
    # fish made its lists of folders from XDG_DATA_DIRS before it read this.
    for name in fish_function_path fish_complete_path __fish_vendor_confdirs __fish_vendor_functionsdirs __fish_vendor_completionsdirs
        set -q $name; and set $name (string match -v -- "$_foo_data_dir/*" $$name)
    end
    # Without the variable, a fish 3 built for elsewhere has no /usr/local here.
    if set -q _foo_data_unset; and string match -q '3.*' -- $version; and test "$__fish_data_dir" != /usr/local/share/fish
        for name in fish_function_path fish_complete_path __fish_vendor_confdirs __fish_vendor_functionsdirs __fish_vendor_completionsdirs
            set -q $name; and set $name (string match -v -- '/usr/local/share/fish/*' $$name)
        end
    end
    set -e _foo_data_dir
    set -e _foo_data_unset

    if status is-interactive; and string match -q '3.*' -- $version
        function _foo_prompt --on-event fish_prompt
            if test "$PWD" != "$_foo_folder"
                set -g _foo_folder $PWD
                printf '\e]7;file://%s%s\a' $hostname (string escape --style=url -- $PWD) 2>/dev/null >/dev/tty
            end
            printf '\e]133;A\a' 2>/dev/null >/dev/tty
        end

        function _foo_preexec --on-event fish_preexec
            # What replaces the shell never ends for it.
            string match -qr '(^|[;&|])\s*exec\s' -- $argv[1]; and return
            set -g _foo_open 1
            printf '\e]133;C\a' 2>/dev/null >/dev/tty
        end

        function _foo_postexec --on-event fish_postexec
            set -l code $status
            set -q _foo_open; or return
            set -e _foo_open
            printf '\e]133;D;%s\a' $code 2>/dev/null >/dev/tty
        end
    end
end
