#!/usr/bin/env bash
# Installs the /implement skill into Claude Code's user skills folder (macOS, Linux, WSL).
# On native Windows use install.ps1 instead: symlinks from Git Bash are unreliable there.
#
#   bash install.sh               symlink ~/.claude/skills/implement to this repository
#   bash install.sh --copy        copy the three files the skill needs instead
#   bash install.sh --uninstall   remove what this script created
#   bash install.sh --force       replace a different link, or move a foreign folder aside
#   bash install.sh --target DIR  install somewhere else (default ~/.claude/skills/implement)
#
# Specialist skills (optional; a pass without its skills uses a built-in checklist):
#   Every run REPORTS which plugins from specialist-plugins.txt are installed.
#   bash install.sh --install-specialists   also install the missing ones (asks first)
#   bash install.sh --install-specialists --yes          ...without asking (needed when not interactive)
#   bash install.sh --install-specialists --claude-cli P ...if claude is not on PATH
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${HOME}/.claude/skills/implement"
MARKER=".implement-skill-install"
PAYLOAD=(SKILL.md implement-idea.js README.md)
MODE=link
FORCE=0
UNINSTALL=0
INSTALL_SPECIALISTS=0
YES=0
CLAUDE_CLI=""

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --copy) MODE=copy ;;
    --force) FORCE=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --install-specialists) INSTALL_SPECIALISTS=1 ;;
    --yes|-y) YES=1 ;;
    --claude-cli) [ $# -ge 2 ] || { echo "--claude-cli needs a path" >&2; exit 2; }; CLAUDE_CLI="$2"; shift ;;
    --target) [ $# -ge 2 ] || { echo "--target needs a directory" >&2; exit 2; }; TARGET="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }

for f in SKILL.md implement-idea.js; do
  [ -f "$SRC/$f" ] || { echo "Run this script from the repository: $f not found in $SRC" >&2; exit 1; }
done

case "$(uname -s 2>/dev/null || echo unknown)" in
  MINGW*|MSYS*|CYGWIN*)
    if [ "$MODE" = link ] && [ "$UNINSTALL" = 0 ]; then
      warn "Git Bash on Windows cannot create real symlinks. Use install.ps1 (it makes a junction), or pass --copy."
      exit 1
    fi ;;
esac

# ---------------------------------------------------------------- uninstall
if [ "$UNINSTALL" = 1 ]; then
  if [ -L "$TARGET" ]; then
    rm "$TARGET"; say "Removed the link $TARGET. The repository was not touched."
  elif [ -f "$TARGET/$MARKER" ]; then
    rm -rf "$TARGET"; say "Removed the copy at $TARGET."
  elif [ -e "$TARGET" ]; then
    echo "$TARGET was not created by this installer, so it was left alone." >&2; exit 1
  else
    say "Nothing to remove: $TARGET does not exist."
  fi
  exit 0
fi

# ---------------------------------------------------------------- install
mkdir -p "$(dirname "$TARGET")"
already=0
if [ -L "$TARGET" ]; then
  current="$(readlink "$TARGET")"
  if [ "$current" = "$SRC" ]; then
    say "Already installed: $TARGET -> $SRC"; already=1
  elif [ "$FORCE" = 1 ]; then
    rm "$TARGET"; say "Replaced the link that pointed at $current"
  else
    echo "$TARGET is a link to $current. Use --force to replace it." >&2; exit 1
  fi
elif [ -f "$TARGET/$MARKER" ]; then
  rm -rf "$TARGET"; say "Replaced the previous copy."
elif [ -e "$TARGET" ]; then
  if [ "$FORCE" = 1 ]; then
    backup="$TARGET.bak-$(date +%Y%m%d-%H%M%S)"
    mv "$TARGET" "$backup"; say "Moved the existing folder to $backup"
  else
    echo "$TARGET already exists and was not created by this installer. Use --force to move it aside." >&2; exit 1
  fi
fi

if [ "$already" = 0 ]; then
  if [ "$MODE" = link ]; then
    ln -s "$SRC" "$TARGET"; say "Linked $TARGET -> $SRC"
  else
    mkdir -p "$TARGET"
    for f in "${PAYLOAD[@]}"; do [ -f "$SRC/$f" ] && cp "$SRC/$f" "$TARGET/$f"; done
    echo "copied from $SRC" > "$TARGET/$MARKER"
    say "Copied the skill to $TARGET (re-run this script after a git pull to update it)."
  fi
fi

for f in SKILL.md implement-idea.js; do
  [ -f "$TARGET/$f" ] || { echo "Install check failed: $f is missing from $TARGET" >&2; exit 1; }
done
say "Install check passed: SKILL.md and implement-idea.js are in place."

# ---------------------------------------------------------------- specialist skills
# Plugin NAMES that are installed, whatever marketplace they came from (a plugin synced from
# claude.ai shows up as name@synced). The CLI is the source of truth; if it is missing or fails
# we read the plugin.json files under ~/.claude/plugins instead.
find_claude() {
  if [ -n "$CLAUDE_CLI" ]; then
    if [ -x "$CLAUDE_CLI" ]; then echo "$CLAUDE_CLI"; else warn "--claude-cli $CLAUDE_CLI is not executable." ; fi
  else
    command -v claude 2>/dev/null || true
  fi
}

# Plugin NAMES that are available, whatever marketplace they came from. Two sources are combined:
#   1. `claude plugin list --json`, which lists plugins installed through the CLI.
#   2. Plugins synced from your claude.ai account, kept in ~/.claude/plugins/synced. They are loaded
#      in every session but `plugin list` does NOT report them (checked against CLI 2.1.325, which
#      answered [] while four of them were active), so they are always read from disk.
# If the CLI is missing or fails, every plugin.json under ~/.claude/plugins is read instead,
# except marketplace clones, which hold a plugin.json for every plugin on offer.
installed_plugin_names() {
  local cli="$1" out="" listed=0 f
  if [ -n "$cli" ]; then
    if out="$("$cli" plugin list --json 2>/dev/null)" && [ -n "$out" ]; then listed=1; else out=""; fi
  fi
  if [ "$listed" = 1 ]; then
    printf '%s' "$out" | { grep -o '"id"[[:space:]]*:[[:space:]]*"[^"]*"' || true; } | sed 's/.*:[[:space:]]*"\([^"@]*\).*/\1/'
  fi
  [ -d "$HOME/.claude/plugins" ] || return 0
  if [ "$listed" = 1 ]; then
    # synced/<account>/<plugin>/.claude-plugin/plugin.json
    find "$HOME/.claude/plugins/synced" -mindepth 4 -maxdepth 4 -name plugin.json -path '*/.claude-plugin/plugin.json' 2>/dev/null
  else
    find "$HOME/.claude/plugins" -name plugin.json -not -path '*/.staging/*' -not -path '*/.trash/*' -not -path '*/marketplaces/*' 2>/dev/null
  fi | while IFS= read -r f; do
    { grep -m1 -o '"name"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" || true; } | sed 's/.*:[[:space:]]*"\(.*\)"/\1/'
  done
}

show_manual() {  # args: "source|plugin|marketplace" triples, one per argument
  local seen="" item src plug mkt
  for item in "$@"; do
    src="${item%%|*}"
    case " $seen " in *" $src "*) ;; *) say "      /plugin marketplace add $src"; seen="$seen $src" ;; esac
  done
  for item in "$@"; do
    plug="${item#*|}"; mkt="${plug#*|}"; plug="${plug%%|*}"
    say "      /plugin install $plug@$mkt"
  done
}

run_specialists() {
  local registry="$SRC/specialist-plugins.txt"
  if [ ! -f "$registry" ]; then warn "specialist-plugins.txt is missing, so the specialist skills were not checked."; return 0; fi
  local cli have line plugin market source skills state shown n
  cli="$(find_claude)"
  have="$(installed_plugin_names "$cli" || true)"

  say ""
  say "Specialist skills (optional: a pass without its skills uses a built-in checklist)"
  local missing=()
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    IFS='|' read -r plugin market source skills <<EOF
$line
EOF
    plugin="${plugin//[[:space:]]/}"; market="${market//[[:space:]]/}"; source="${source//[[:space:]]/}"
    if [ "$plugin" = "@builtin" ]; then printf '  %-30s %-10s %s\n' "built into Claude Code" "ok" "$skills"; continue; fi
    if printf '%s\n' "$have" | grep -qxF "$plugin"; then state="installed"; else state="MISSING"; missing+=("$source|$plugin|$market"); fi
    n=$(printf '%s\n' $skills | wc -l | tr -d ' ')
    shown="$(printf '%s\n' $skills | head -5 | tr '\n' ' ' | sed 's/ $//')"
    [ "$n" -gt 5 ] && shown="$shown (+$((n - 5)) more)"
    printf '  %-30s %-10s %s\n' "$plugin" "$state" "$shown"
  done < "$registry"

  if [ "${#missing[@]}" -eq 0 ]; then say "  Every specialist skill is available."; return 0; fi

  if [ "$INSTALL_SPECIALISTS" = 0 ]; then
    say ""
    say "  ${#missing[@]} plugin(s) missing. To install them, run:  bash install.sh --install-specialists"
    say "  or, inside Claude Code:"
    show_manual "${missing[@]}"
    return 0
  fi

  say ""
  if [ -z "$cli" ]; then
    warn "The claude command was not found, so nothing could be installed automatically."
    say "  Use --claude-cli <path to claude>, or run these inside Claude Code:"
    show_manual "${missing[@]}"
    return 1
  fi
  say "About to install, from these sources (third-party code that runs with your permissions):"
  local item
  for item in "${missing[@]}"; do
    source="${item%%|*}"; plugin="${item#*|}"; market="${plugin#*|}"; plugin="${plugin%%|*}"
    printf '  %-30s from %s  (marketplace %s)\n' "$plugin" "$source" "$market"
  done
  say "  Each plugin adds its skills to every Claude Code session (about 150 skills in total,"
  say "  each costing a one-line description of context). Review the sources before you accept."
  if [ "$YES" = 0 ]; then
    if [ ! -t 0 ]; then
      warn "Not running interactively, so nothing was installed. Re-run with --yes to confirm without a prompt."
      return 0
    fi
    local answer
    read -r -p "Install ${#missing[@]} plugin(s) now? [y/N] " answer
    case "$answer" in y|Y|yes|YES) ;; *) say "Skipped. Nothing was installed."; return 0 ;; esac
  fi

  local failed=() added="" bad_sources=""
  for item in "${missing[@]}"; do
    source="${item%%|*}"
    case " $added " in *" $source "*) continue ;; esac
    added="$added $source"
    say "  adding marketplace $source"
    "$cli" plugin marketplace add "$source" || bad_sources="$bad_sources $source"
  done
  for item in "${missing[@]}"; do
    source="${item%%|*}"; plugin="${item#*|}"; market="${plugin#*|}"; plugin="${plugin%%|*}"
    case " $bad_sources " in *" $source "*) failed+=("$item"); continue ;; esac
    say "  installing $plugin@$market"
    "$cli" plugin install "$plugin@$market" || failed+=("$item")
  done
  say ""
  local done_count=$(( ${#missing[@]} - ${#failed[@]} ))
  [ "$done_count" -gt 0 ] && say "  Installed or already present: $done_count of ${#missing[@]}. Restart Claude Code so it loads them."
  if [ "${#failed[@]}" -gt 0 ]; then
    local names="" f p
    for f in "${failed[@]}"; do p="${f#*|}"; p="${p%%|*}"; names="${names:+$names, }$p"; done
    warn "${#failed[@]} plugin(s) could not be installed: $names"
    say "  Try these inside Claude Code and read its error message:"
    show_manual "${failed[@]}"
    return 1
  fi
  return 0
}

specialist_status=0
run_specialists || specialist_status=$?

# ---------------------------------------------------------------- environment report
say ""
say "Environment"
command -v git >/dev/null 2>&1 && say "  git   found (required)" || warn "git was not found. The skill needs it to branch, commit and push."
if command -v gh >/dev/null 2>&1; then say "  gh    found (opens the pull request)"
else say "  gh    not found (optional): without it the branch is pushed but no pull request is opened. See https://cli.github.com"; fi

flag="${CLAUDE_CODE_WORKFLOWS:-}"
if [ -z "$flag" ] && [ -f "$HOME/.claude/settings.json" ] && grep -q '"CLAUDE_CODE_WORKFLOWS"[[:space:]]*:[[:space:]]*"1"' "$HOME/.claude/settings.json"; then flag=1; fi
if [ "$flag" = 1 ]; then say "  CLAUDE_CODE_WORKFLOWS=1 found"
else
  warn "CLAUDE_CODE_WORKFLOWS is not set to 1. The skill needs the Workflow tool."
  say '  Add this to ~/.claude/settings.json (merge it into the existing "env" object if there is one):'
  say '      { "env": { "CLAUDE_CODE_WORKFLOWS": "1" } }'
fi

say ""
say "Done. Start a NEW Claude Code session so it picks the skill up, then try:"
say "  /implement --stop-before-ship <a small idea>"
if [ "$INSTALL_SPECIALISTS" = 1 ] && [ "$specialist_status" -ne 0 ]; then exit 2; fi
