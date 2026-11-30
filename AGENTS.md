# Guidance for Agents

Personal dotfiles repository, used to track local configuration across machines.

## Rules

- Do not commit anything that appears in any way to be machine-specific, personal, or otherwise private information.
- Never push to the remote, only the user may do that in this repo.

## Layout

- `home/` mirrors `$HOME` with leading dots stripped (e.g. `home/agents/skills/` ↔ `~/.agents/skills/`).
- `install.sh` intended to be run on new machines
- `sync.sh` copies tracked files between `$HOME` and `home/` (`./sync.sh [path]` pulls into `home/`; `-o` copies missing files out; `-O` overwrites `$HOME`).

## References

- General resources on dotfiles <https://dotfiles.github.io/>
- GitHub Codespaces install pathway for dotfiles: <https://docs.github.com/en/codespaces/setting-your-user-preferences/personalizing-github-codespaces-for-your-account#dotfiles>

