<!-- fork:overrides begin -->
## Fork overrides

This block is Tyler's fork policy. It replaces the upstream ban on committing, pushing, and creating branches, and it replaces the upstream requirement to ask before overriding this file. The merge driver restores this block after an upstream merge.

- Commit, push, and create branches when the assigned work says to land changes on this fork. Follow the repo rules for what may be committed. Do not wait for a separate confirmation that repeats that assignment.
- Do not run `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`, or any force push.
- Do not stage, stash, or revert files you did not change.
- Do not create release tags, run `npm version`, or run `npm publish` unless Tyler explicitly asks.
<!-- fork:overrides end -->
