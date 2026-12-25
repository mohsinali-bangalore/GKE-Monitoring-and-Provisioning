#!/usr/bin/env zsh
# Adds the startGke / stopGke / restartGke / statusGke aliases to your ~/.zshrc.
#
#   ./setup-aliases.zsh              install (or refresh) the aliases
#   ./setup-aliases.zsh --uninstall  remove them again
#   ./setup-aliases.zsh --help
#
# The aliases are written as one marked block, so running this again replaces that block instead of adding
# duplicates (handy after moving the project folder). Alias lines with the same names that you added to
# ~/.zshrc by hand are commented out ("# [replaced by setup-aliases.zsh] ..."); a backup of the original
# is saved as ~/.zshrc.bak-<timestamp> before anything is changed. Honours $ZDOTDIR like zsh does.

emulate -L zsh
setopt err_return pipe_fail no_unset

BEGIN_MARK="# >>> GKE Monitoring UI aliases >>>"
END_MARK="# <<< GKE Monitoring UI aliases <<<"
NAMES=(startGke stopGke restartGke statusGke)

# The project folder is the one this script lives in, whatever directory it is run from.
PROJECT_DIR="${${(%):-%x}:A:h}"
ZSHRC="${ZDOTDIR:-$HOME}/.zshrc"

usage() {
  print -r -- "Usage: ${${(%):-%x}:t} [--uninstall | --help]"
  print -r -- "Adds the aliases ${(j:, :)NAMES} to $ZSHRC (or removes them with --uninstall)."
}

mode=install
case "${1:-}" in
  "") ;;
  --uninstall|-u) mode=uninstall ;;
  --help|-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

if [[ $mode == install ]]; then
  if [[ ! -f $PROJECT_DIR/package.json || ! -f $PROJECT_DIR/bg.js ]]; then
    print -u2 -r -- "Error: $PROJECT_DIR does not look like the monitoring UI folder (package.json / bg.js missing)."
    exit 1
  fi
  if ! command -v npm >/dev/null 2>&1; then
    print -u2 -r -- "Warning: npm was not found on your PATH; the aliases need it to work."
  fi
fi

[[ -f $ZSHRC ]] || : > "$ZSHRC"

# Read the file as lines, dropping our block (if present) and neutralising hand-written aliases of the same names.
alias_re="^[[:space:]]*alias[[:space:]]+(${(j:|:)NAMES})="
lines=("${(@f)$(<"$ZSHRC")}")
kept=()
in_block=0
had_block=0
replaced=()
for line in "${lines[@]}"; do
  if [[ $line == "$BEGIN_MARK" ]]; then in_block=1; had_block=1; continue; fi
  if (( in_block )); then
    [[ $line == "$END_MARK" ]] && in_block=0
    continue
  fi
  if [[ $line =~ $alias_re ]]; then
    replaced+=("${match[1]}")
    kept+=("# [replaced by setup-aliases.zsh] $line")
  else
    kept+=("$line")
  fi
done

if (( in_block )); then
  print -u2 -r -- "Error: found '$BEGIN_MARK' in $ZSHRC without the closing line. Fix or remove it by hand, then run again."
  exit 1
fi

# Nothing to change when uninstalling and nothing is installed.
if [[ $mode == uninstall && $had_block == 0 ]]; then
  print -r -- "No GKE aliases block found in $ZSHRC; nothing to remove."
  exit 0
fi

backup="$ZSHRC.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$ZSHRC" "$backup"

# Drop trailing blank lines so repeated runs do not pile them up.
while (( ${#kept} )) && [[ -z ${kept[-1]} ]]; do kept[-1]=(); done

q="${(q)PROJECT_DIR}"
tmp="$(mktemp "${ZSHRC}.XXXXXX")"
{
  (( ${#kept} )) && print -r -- "${(F)kept}"
  if [[ $mode == install ]]; then
    (( ${#kept} )) && print
    print -r -- "$BEGIN_MARK"
    print -r -- "# Managed by $PROJECT_DIR/setup-aliases.zsh - re-run it to update, or use --uninstall."
    print -r -- "alias startGke='npm --prefix $q run start:bg'"
    print -r -- "alias stopGke='npm --prefix $q run stop'"
    print -r -- "alias restartGke='npm --prefix $q run restart'"
    print -r -- "alias statusGke='npm --prefix $q run status'"
    print -r -- "$END_MARK"
  fi
} > "$tmp"
chmod --reference="$ZSHRC" "$tmp" 2>/dev/null || chmod "$(stat -f %Lp "$ZSHRC" 2>/dev/null || echo 644)" "$tmp"
mv "$tmp" "$ZSHRC"

if [[ $mode == install ]]; then
  print -r -- "Aliases written to $ZSHRC (backup: $backup)"
  (( ${#replaced} )) && print -r -- "Commented out your old definitions of: ${(j:, :)${(u)replaced}}"
  print -r -- ""
  print -r -- "  startGke    start the monitoring UI in the background"
  print -r -- "  stopGke     stop it"
  print -r -- "  restartGke  restart it"
  print -r -- "  statusGke   show whether it is running"
  print -r -- ""
  print -r -- "Open a new terminal, or run:  source $ZSHRC"
else
  print -r -- "Aliases removed from $ZSHRC (backup: $backup)"
  print -r -- "Open a new terminal (or run: unalias ${NAMES[*]}) for it to take effect in this one."
fi
