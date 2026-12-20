#!/bin/bash
#
# Sync changes from local files into this repository so they can be committed
# for use on other machines.

set -e

R="$(dirname "$0")"

DIRECTION='in'

while getopts 'oOh' opt; do
    case "$opt" in
        o)
            echo "Copying missing files to home directory..."
            DIRECTION='out'
            ;;
        O)
            echo "Overwriting files in home directory..."
            DIRECTION='overwrite'
            ;;

        ?|h)
            echo "Usage: $(basename "$0") [-o|-O] [file ...]"
            echo "  (default)  Sync files from \$HOME into this repository"
            echo "  -o         Copy missing files from this repository to \$HOME"
            echo "  -O         Overwrite files in \$HOME from this repository"
            echo "  file ...   Optional paths relative to home/ (e.g. vimrc, home/vimrc, config/zed)"
            exit 1
            ;;
    esac
done
shift "$(($OPTIND -1))"

files=()
if [ "$#" -gt 0 ]; then
    for arg in "$@"; do
        # Normalize leading ./, home/, and . so vimrc, .vimrc, and home/vimrc all work.
        norm="${arg#./}"
        norm="${norm#home/}"
        norm="${norm#.}"
        norm="${norm%/}"

        if [ -f "$R/home/$norm" ]; then
            files+=("$norm")
        elif [ -d "$R/home/$norm" ]; then
            while IFS= read -r f; do
                files+=("$f")
            done < <(cd "$R" && find "home/$norm" -type f -not -name ".*" -not -name "README.md" | cut -c6-)
        else
            echo "Error: '$arg' not found in $R/home/" >&2
            exit 1
        fi
    done
else
    # Sync all files in the repo home/ directory already.
    while IFS= read -r f; do
        files+=("$f")
    done < <(cd "$R" && find home -type f -not -name ".*" -not -name "README.md" | cut -c6-)
fi

link_failed=0

sync_link() {
    local target="$1"
    local link="$2"

    case "$DIRECTION" in
        out)
            if [ ! -e "$link" ] && [ ! -L "$link" ]; then
                echo "Linking: $link -> $target"
                mkdir -p "$(dirname "$link")"
                ln -s "$target" "$link"
            else
                echo "File already present: $link"
            fi
            ;;
        overwrite)
            if [ -L "$link" ] || [ -f "$link" ]; then
                if ! rm -f "$link"; then
                    echo "Error: cannot remove '$link' to link to '$target'" >&2
                    link_failed=1
                    return 0
                fi
            elif [ -d "$link" ]; then
                if ! rmdir "$link"; then
                    echo "Error: refusing to replace non-empty or unremovable directory '$link' with symlink to '$target' (check 'ls -A' and migrate its contents first)" >&2
                    link_failed=1
                    return 0
                fi
            elif [ -e "$link" ]; then
                echo "Error: refusing to replace non-regular path '$link' with symlink to '$target'" >&2
                link_failed=1
                return 0
            fi
            echo "Linking: $link -> $target"
            if ! mkdir -p "$(dirname "$link")" || ! ln -s "$target" "$link"; then
                echo "Error: failed to link '$link' -> '$target'" >&2
                link_failed=1
                return 0
            fi
            ;;
    esac
}

sync_agents_md=false
sync_skill_names=()

for f in "${files[@]}"; do
    case "$f" in
        agents/AGENTS.md) sync_agents_md=true ;;
        agents/skills/*/*)
            skill="${f#agents/skills/}"
            skill="${skill%%/*}"
            seen=false
            if [ "${#sync_skill_names[@]}" -gt 0 ]; then
                for existing in "${sync_skill_names[@]}"; do
                    if [ "$existing" = "$skill" ]; then
                        seen=true
                        break
                    fi
                done
            fi
            if [ "$seen" = false ]; then
                sync_skill_names+=("$skill")
            fi
            ;;
    esac

    # Copy the "." version from the home directory. We omit the "." here to
    # make the times in the repo easier to work with.
    live="$HOME/.$f"
    store="$R/home/$f"

    case "$DIRECTION" in
        out)
            if [ ! -f "$live" ]; then
                echo "Initializing: $store -> $live"
                mkdir -p "$(dirname "$live")"
                cp "$store" "$live"
            else
                echo "File already present: $live"
            fi
	    ;;

        overwrite)
            echo "Overwriting: $store -> $live"
            mkdir -p "$(dirname "$live")"
            cp "$store" "$live"
	    ;;

        in)
            if [ -f "$live" ]; then
                echo "Syncing: $live -> $store"
                cp "$live" "$store"
            else
                echo "Skipping sync for: $store"
            fi
	    ;;

    esac
done

# Point agent-specific instruction and skill paths at ~/.agents/ so all agents
# share a single source of truth in $HOME while keeping ~/.claude/skills/ as a
# real directory (so Claude-only folders like synced/ don't pollute ~/.agents/skills/).
if [ "$DIRECTION" != "in" ] && [ "$sync_agents_md" = true ]; then
    sync_link "../.agents/AGENTS.md" "$HOME/.claude/CLAUDE.md"
    sync_link "../../.agents/AGENTS.md" "$HOME/.pi/agent/AGENTS.md"
    sync_link "../.agents/AGENTS.md" "$HOME/.codex/AGENTS.md"
fi

if [ "$DIRECTION" != "in" ] && [ "${#sync_skill_names[@]}" -gt 0 ]; then
    claude_skills_dir="$HOME/.claude/skills"
    if [ -L "$claude_skills_dir" ]; then
        case "$DIRECTION" in
            out)
                echo "Error: refusing to create per-skill links through symlink '$claude_skills_dir' (migrate to a real directory or run -O)" >&2
                link_failed=1
                sync_skill_names=()
                ;;
            overwrite)
                echo "Replacing legacy directory symlink: $claude_skills_dir"
                if ! rm -f "$claude_skills_dir" || ! mkdir -p "$claude_skills_dir"; then
                    echo "Error: failed to replace symlink '$claude_skills_dir' with a real directory" >&2
                    link_failed=1
                    sync_skill_names=()
                fi
                ;;
        esac
    elif [ -e "$claude_skills_dir" ] && [ ! -d "$claude_skills_dir" ]; then
        echo "Error: refusing to use non-directory '$claude_skills_dir' for per-skill symlinks" >&2
        link_failed=1
        sync_skill_names=()
    fi

    if [ "${#sync_skill_names[@]}" -gt 0 ]; then
        for skill in "${sync_skill_names[@]}"; do
            sync_link "../../.agents/skills/$skill" "$claude_skills_dir/$skill"
        done
    fi
fi

exit "$link_failed"
