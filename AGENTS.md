# Guidance for Agents

Personal dotfiles repository, used to track local configuration across machines.

## Rules

- Do not commit anything that appears in any way to be machine-specific, personal, or otherwise private information.
- The assistant may push to the remote only with explicit human approval. Before pushing, it must review the outgoing commits, including their messages and full diffs, and verify that they contain no machine-specific, personal, sensitive, or otherwise private information.

## Layout

- `home/` mirrors `$HOME` with leading dots stripped (e.g. `home/agents/skills/` ↔ `~/.agents/skills/`).
- `install.sh` intended to be run on new machines
- `sync.sh` copies tracked files between `$HOME` and `home/` (`./sync.sh [path]` pulls into `home/`; `-o` copies missing files out; `-O` overwrites `$HOME`, replacing regular files, symlinks, and empty directories at shared agent link paths (`~/.claude/CLAUDE.md`, `~/.pi/agent/AGENTS.md`, `~/.codex/AGENTS.md`, and per-skill symlinks `~/.claude/skills/<skill>` inside a real `~/.claude/skills/` directory so Claude-only folders like `synced/` stay out of `~/.agents/skills/`) — if a link path is a non-empty real directory, `-O` refuses to remove it and exits non-zero after copying files and updating other links).
- `tests/` contains automated tests (`./tests/run.sh`, also run in CI via `.github/workflows/test.yml`).

## References

- General resources on dotfiles <https://dotfiles.github.io/>
- GitHub Codespaces install pathway for dotfiles: <https://docs.github.com/en/codespaces/setting-your-user-preferences/personalizing-github-codespaces-for-your-account#dotfiles>

