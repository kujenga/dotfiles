#!/usr/bin/env bash
# Keep the /consult skill's pinned models on the newest version of each family.
#
# Which family to use (Neon vs Carbon, Hydrogen at xhigh, ...) is a judgement
# call made by hand in the skill. This script only moves a pin to a newer
# version of the same family, e.g. gemini-4-neon -> gemini-5-neon or
# grok-4.7 -> grok-4.8, and never to an older one. Model families it hasn't
# seen in a newer generation are reported for a human to evaluate.
#
# Codex: `codex debug models` (bundled catalog, no auth). Primary and fallback
#   become the two highest-priority "-sol" models.
# pi: the catalog bundled with pi (no auth, see list_pi_models). Bumps every
#   google/, openai/, anthropic/, xai/, and radius/ model pinned in pi.md
#   independently so direct-provider updates never rewrite a radius/ pin before
#   Radius serves it. The Fireworks "*-latest" routers track releases on their own.
# agy: `agy models`, which needs a signed-in CLI, so it's skipped in CI.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
skill="$root/home/agents/skills/consult"
codex_md="$skill/agents/codex.md"
agy_md="$skill/agents/agy.md"
pi_md="$skill/agents/pi.md"

# Current value from a "- **<label>:** `<model>`" line.
current() { sed -n "s/^- \*\*$2:\*\* \`\([^\`]*\)\`.*/\1/p" "$1" | head -1; }

newest() { sort -V | tail -1; }

# The first version number in an id: gemini-4-neon -> 4, gpt-6.2-astra -> 6.2,
# claude-fable-5-2 -> 5-2.
version_of() { grep -oE '[0-9]+([.-][0-9]+)*' <<<"$1" | head -1 || true; }

# Prose name for an id, so "Gemini 4 Neon" moves along with gemini-4-neon.
# Empty when the family has no fixed prose form.
display_of() {
  local id="${1#radius/}" v
  v="$(version_of "$id")"
  case "$id" in
    gemini-*) local n="${id#gemini-"$v"-}"; n="${n%%-*}"; echo "Gemini $v ${n^}" ;;
    gpt-*) local n="${id#gpt-"$v"-}"; echo "GPT-$v ${n^}" ;;
    claude-fable-*) echo "Claude Fable ${v//-/.}" ;;
  esac
}

# Swap models across the skill. Placeholders first so a new value that equals
# another old value (fallback <- old primary) isn't rewritten twice.
olds=() news=()
has_old() {
  local x
  for x in "${olds[@]-}"; do
    [[ "$x" == "$1" ]] && return 0
  done
  return 1
}
queue() {
  [[ -n $1 && -n $2 && $1 != "$2" ]] || return 0
  has_old "$1" && return 0
  # Never move a pin to an older version.
  [[ "$(printf '%s\n' "$(version_of "$1")" "$(version_of "$2")" | newest)" == "$(version_of "$2")" ]] || return 0
  olds+=("$1"); news+=("$2"); echo "$1 -> $2"
  local od nd
  od="$(display_of "$1")"; nd="$(display_of "$2")"
  if [[ -n $od && -n $nd && $od != "$nd" ]] && ! has_old "$od"; then
    olds+=("$od"); news+=("$nd"); echo "  $od -> $nd"
  fi
}
apply() {
  local i
  local -a files
  ((${#olds[@]})) || return 0
  mapfile -t files < <(git -C "$root" ls-files -- "$skill")
  for i in "${!olds[@]}"; do
    # Never let a bare/direct-provider bump rewrite a `radius/`-prefixed pin;
    # `radius/` pins are queued explicitly as `radius/<old> -> radius/<new>`.
    if [[ "${olds[$i]}" == radius/* ]]; then
      (cd "$root" && OLD="${olds[$i]}" TOK="@@MODEL$i@@" perl -pi -e 's/(?<![\w.-])\Q$ENV{OLD}\E(?![\w.-])/$ENV{TOK}/g' "${files[@]}")
    else
      (cd "$root" && OLD="${olds[$i]}" TOK="@@MODEL$i@@" perl -pi -e 's/(?<!radius\/)(?<![\w.-])\Q$ENV{OLD}\E(?![\w.-])/$ENV{TOK}/g' "${files[@]}")
    fi
  done
  for i in "${!news[@]}"; do
    (cd "$root" && NEW="${news[$i]}" TOK="@@MODEL$i@@" perl -pi -e 's/\Q$ENV{TOK}\E/$ENV{NEW}/g' "${files[@]}")
  done
}

# bump <catalog> <pinned id> [prefix]: queue the newest catalog id in the pin's
# family, i.e. the same id with any version in place of the pinned one.
bump() {
  local catalog="$1" pin="$2" prefix="${3:-}" v pre post family new
  v="$(version_of "$pin")"
  [[ -n $v ]] || return 0
  pre="${pin%%"$v"*}"; post="${pin#*"$v"}"
  family="^${pre//./\\.}[0-9]+([.-][0-9]+)*${post//./\\.}\$"
  new="$(grep -E "$family" <<<"$catalog" | newest || true)"
  if [[ -z $new ]]; then
    echo "no catalog model in the family of $prefix$pin, leaving it" >&2
    return 0
  fi
  queue "$prefix$pin" "$prefix$new"
}

# Report catalog families newer than anything pinned for that vendor, e.g. a
# first Gemini 5 tier, since no rule can choose between them.
report_new_families() {
  local catalog="$1" prefix="$2" pinned="$3" top
  top="$(grep -oE "^$prefix-[0-9.]+" <<<"$pinned" | sed "s/^$prefix-//" | newest || true)"
  [[ -n $top ]] || return 0
  grep -E "^$prefix-[0-9.]+-[a-z]+$" <<<"$catalog" | while read -r id; do
    # Skip ids a pin is already moving to.
    [[ " ${news[*]-} " == *" $id "* ]] && continue
    [[ "$(printf '%s\n' "$top" "$(version_of "$id")" | newest)" != "$top" ]] && echo "$id"
  done || true
}
new_families=()

mapfile -t sol < <(codex debug models | jq -r '
  [.models[] | select(.visibility == "list" and (.slug | test("^gpt-[0-9.]+-sol$")))]
  | sort_by(.priority) | .[0:2][] | .slug')
if ((${#sol[@]} < 2)); then
  echo "codex: expected at least two -sol models, got: ${sol[*]:-none}" >&2
  exit 1
fi
queue "$(current "$codex_md" Model)" "${sol[0]}"
queue "$(current "$codex_md" 'Fallback model')" "${sol[1]}"

# pi only lists providers it has credentials for. Placeholder keys plus an
# empty config dir make it list the bundled catalog for those providers
# without touching (or needing) the user's real logins.
list_pi_models() {
  local tmp
  tmp="$(mktemp -d)"
  env PI_CODING_AGENT_DIR="$tmp" GEMINI_API_KEY=x OPENAI_API_KEY=x ANTHROPIC_API_KEY=x XAI_API_KEY=x RADIUS_API_KEY=x \
    pi --offline --list-models | awk 'NR > 1 { print $1 "/" $2 }'
  rm -rf "$tmp"
}

if command -v pi >/dev/null && pi_models="$(list_pi_models)" && [[ -n $pi_models ]]; then
  # Markdown table rows start with a leading `|`, so `$4` is the `radius` (1st)
  # column and `$5` is the `Direct` (2nd) column (`google/`/`openai/`/`anthropic/`/`xai/`).
  # Restricting to `$4`/`$5` skips parenthetical alternatives like `radius/gpt-6.2-astra`
  # and `openrouter/...` fallbacks in `$6`.
  radius_col="$(awk -F'|' '/^\|/ { print $4 }' "$pi_md")"
  direct_col="$(awk -F'|' '/^\|/ { print $5 }' "$pi_md")"
  for provider in google openai anthropic xai radius; do
    catalog="$(sed -n "s|^$provider/||p" <<<"$pi_models")"
    source_text="$direct_col"
    prefix=""
    if [[ $provider == radius ]]; then
      source_text="$radius_col"
      prefix="radius/"
    fi
    pins="$(grep -oE "\`$provider/[^\`]+\`" <<<"$source_text" | tr -d '`' | sed "s|^$provider/||" | grep -E '[0-9]' | sort -u || true)"
    while read -r pin; do
      [[ -n $pin ]] && bump "$catalog" "$pin" "$prefix"
    done <<<"$pins"
    case "$provider" in
      google) mapfile -t -O "${#new_families[@]}" new_families < <(report_new_families "$catalog" gemini "$pins") ;;
      openai) mapfile -t -O "${#new_families[@]}" new_families < <(report_new_families "$catalog" gpt "$pins") ;;
    esac
  done
else
  echo "pi: unavailable, leaving its models as is" >&2
fi

if command -v agy >/dev/null && agy_list="$(agy models 2>/dev/null | awk '{ print $1 }')"; then
  bump "$agy_list" "$(current "$agy_md" Model)"
else
  echo "agy: unavailable, leaving its model as is" >&2
fi

apply

if ((${#new_families[@]})); then
  {
    echo "### New model families to evaluate for /consult"
    echo
    echo "Newer than anything pinned, so not picked automatically:"
    echo
    printf -- "- \`%s\`\n" "${new_families[@]}"
  } | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" >&2
fi
