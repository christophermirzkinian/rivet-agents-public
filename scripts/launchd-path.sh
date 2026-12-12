# Sourced by the launchd installer. launchd_path "$PATH" prints the PATH a launchd job keeps: absolute entries, once
# each, without a checkout's node_modules/.bin, a package manager's node-gyp-bin, or anything under ~/Documents. An
# install run from a checkout would otherwise put that checkout's node_modules/.bin first in the job's PATH, where it
# outlives the checkout, and a path under ~/Documents stalls a launchd job while a macOS privacy prompt is pending.
launchd_path() {
  # ~/.local/bin, when the PATH has it, goes first: a wrapper installed there (a CLI shim, say) must win over the
  # Homebrew binary of the same name, whatever order the installing shell had.
  local local_bin="$HOME/.local/bin"
  local out="" dir
  while IFS= read -r dir; do
    # A trailing slash names the same directory, so it never slips an entry past the patterns below. Any checkout's
    # .claude/bin goes too: a reinstall from a chat runner's worktree put its .claude/bin gh wrapper first, and the
    # bridge lost every GitHub read when that worktree went. Codex's per-run temp dirs (*/tmp/arg0/*) and
    # the helper dir inside its installed package (*/codex-path) vanish the same way, on cleanup or an upgrade.
    while [[ "$dir" == */ && "$dir" != / ]]; do dir="${dir%/}"; done
    # A Homebrew keg (<prefix>/Cellar/<formula>/<version>/...) goes the same way at `brew upgrade`; its formula's
    # <prefix>/bin or <prefix>/opt link is the folder that lasts, so `command -v node` never finds the keg.
    [[ "$dir" == */.claude/bin || "$dir" == */tmp/arg0/* || "$dir" == */tmp/arg0-macos/* || "$dir" == */codex-path || "$dir" == */Cellar/*/*/* ]] && continue
    case "$dir" in
      /*) ;;
      *) continue ;;
    esac
    case "$dir" in
      */node_modules/.bin | */node-gyp-bin | "$HOME"/Documents | "$HOME"/Documents/*) continue ;;
    esac
    [[ ":$out:" == *":$dir:"* ]] || out="${out:+$out:}$dir"
  done < <(printf '%s\n' "$1" | tr ':' '\n')
  if [[ ":$out:" == *":$local_bin:"* ]]; then
    out=":$out:"
    out="${out/":$local_bin:"/:}"
    out="${out#:}"
    out="${out%:}"
    out="$local_bin${out:+:$out}"
  fi
  printf '%s' "$out"
}
