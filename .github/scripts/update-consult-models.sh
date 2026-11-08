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
#   google/, openai/ and xai/ model pinned in pi.md. The Fireworks "*-latest"
#   routers track releases on their own.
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

# The first version number in an id: gemini-4-neon -> 4, gpt-6.2-astra -> 6.2.
version_of() { grep -oE '[0-9]+(\.[0-9]+)*' <<<"$1" | head -1; }

# Prose name for an id, so "Gemini 4 Neon" moves along with gemini-4-neon.
# Empty when the family has no fixed prose form.
display_of() {
  local v
  v="$(version_of "$1")"
  case "$1" in
    gemini-*) local n="${1#gemini-"$v"-}"; n="${n%%-*}"; echo "Gemini $v ${n^}" ;;
    gpt-*) local n="${1#gpt-"$v"-}"; echo "GPT-$v ${n^}" ;;
  esac
}

# Swap models across the skill. Placeholders first so a new value that equals
# another old value (fallback <- old primary) isn't rewritten twice.
olds=() news=()
queue() {
  [[ -n $1 && -n $2 && $1 != "$2" ]] || return 0
  # Never move a pin to an older version.
  [[ "$(printf '%s\n' "$(version_of "$1")" "$(version_of "$2")" | newest)" == "$(version_of "$2")" ]] || return 0
  olds+=("$1"); news+=("$2"); echo "$1 -> $2"
  local od nd
  od="$(display_of "$1")"; nd="$(display_of "$2")"
  if [[ -n $od && -n $nd && $od != "$nd" ]]; then
    olds+=("$od"); news+=("$nd"); echo "  $od -> $nd"
  fi
}
apply() {
  local i
  local -a files
  ((${#olds[@]})) || return 0
  mapfile -t files < <(git -C "$root" ls-files -- "$skill")
  for i in "${!olds[@]}"; do
    (cd "$root" && OLD="${olds[$i]}" TOK="@@MODEL$i@@" perl -pi -e 's/(?<![\w.-])\Q$ENV{OLD}\E(?![\w.-])/$ENV{TOK}/g' "${files[@]}")
  done
  for i in "${!news[@]}"; do
    (cd "$root" && NEW="${news[$i]}" TOK="@@MODEL$i@@" perl -pi -e 's/\Q$ENV{TOK}\E/$ENV{NEW}/g' "${files[@]}")
  done
}

# bump <catalog> <pinned id>: queue the newest catalog id in the pin's family,
# i.e. the same id with any version in place of the pinned one.
bump() {
  local catalog="$1" pin="$2" v pre post family new
  v="$(version_of "$pin")"
  pre="${pin%%"$v"*}"; post="${pin#*"$v"}"
  family="^${pre//./\\.}[0-9.]+${post//./\\.}\$"
  new="$(grep -E "$family" <<<"$catalog" | newest || true)"
  if [[ -z $new ]]; then
    echo "no catalog model in the family of $pin, leaving it" >&2
    return 0
  fi
  queue "$pin" "$new"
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
  env PI_CODING_AGENT_DIR="$tmp" GEMINI_API_KEY=x OPENAI_API_KEY=x XAI_API_KEY=x \
    pi --offline --list-models | awk 'NR > 1 { print $1 "/" $2 }'
  rm -rf "$tmp"
}

if command -v pi >/dev/null && pi_models="$(list_pi_models)" && [[ -n $pi_models ]]; then
  # `provider/id` pins in backticks; the leading backtick skips the
  # openrouter/google/... fallbacks, which follow their google/ pin.
  for provider in google openai xai; do
    catalog="$(sed -n "s|^$provider/||p" <<<"$pi_models")"
    pins="$(grep -oE "\`$provider/[^\`]+\`" "$pi_md" | tr -d '`' | sed "s|^$provider/||" | sort -u)"
    while read -r pin; do
      [[ -n $pin ]] && bump "$catalog" "$pin"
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
