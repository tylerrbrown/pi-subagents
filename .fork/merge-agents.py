"""Restore Tyler's fork AGENTS.md policy after an upstream merge.

Git driver: py -3 .fork/merge-agents.py %O %A %B
Writes the merged result to %A. Exit 0 is clean. Exit 1 leaves a conflict.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

BAN_LINES = (
    "- **Never commit.** The user commits manually. At most, suggest a concise commit message as text.",
    "- **Never push**, tag, or create branches unless the user explicitly asks.",
)
USER_OVERRIDE = (
    "## User Override\n\n"
    "If the user's instructions conflict with any rule in this document, "
    "ask for explicit confirmation before overriding. Only then execute their instructions."
)
BEGIN = "<!-- fork:overrides begin -->"
END = "<!-- fork:overrides end -->"
NEW_BAN = re.compile(r"never commit|never push|## User Override", re.IGNORECASE)


def repo_root() -> Path:
    found = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return Path(found.stdout.strip())


def merge_file(ancestor: Path, ours: Path, theirs: Path) -> tuple[str, int]:
    result = subprocess.run(
        ["git", "merge-file", "-p", str(ours), str(ancestor), str(theirs)],
        capture_output=True,
    )
    text = result.stdout.decode("utf-8")
    if result.returncode < 0:
        sys.stderr.write(result.stderr.decode("utf-8", errors="replace"))
        raise SystemExit(1)
    return text.replace("\r\n", "\n"), result.returncode


def strip_known(text: str) -> str:
    lines = [line for line in text.split("\n") if line not in BAN_LINES]
    text = "\n".join(lines)
    text = text.replace(USER_OVERRIDE + "\n", "")
    text = text.replace(USER_OVERRIDE, "")
    return re.sub(r"\n{3,}", "\n\n", text)


def restore_block(text: str, block: str) -> str:
    block = block.strip("\n") + "\n"
    pattern = re.compile(re.escape(BEGIN) + r".*?" + re.escape(END) + r"\n?", re.DOTALL)
    if pattern.search(text):
        return pattern.sub(block, text, count=1).rstrip("\n") + "\n"
    return text.rstrip("\n") + "\n\n" + block


def outside_block(text: str) -> str:
    return re.sub(re.escape(BEGIN) + r".*?" + re.escape(END), "", text, flags=re.DOTALL)


def main() -> int:
    if len(sys.argv) != 4:
        sys.stderr.write("usage: merge-agents.py ancestor ours theirs\n")
        return 1
    ancestor, ours, theirs = (Path(arg) for arg in sys.argv[1:])
    try:
        block_path = repo_root() / ".fork" / "agents-overrides.md"
    except (subprocess.CalledProcessError, OSError) as exc:
        sys.stderr.write(f"fork merge driver could not find the repo root: {exc}\n")
        return 1
    if not block_path.is_file():
        sys.stderr.write(f"fork merge driver missing {block_path}\n")
        return 1
    block = block_path.read_text(encoding="utf-8").replace("\r\n", "\n")
    if BEGIN not in block or END not in block:
        sys.stderr.write("fork override block is missing its markers\n")
        return 1

    merged, merge_status = merge_file(ancestor, ours, theirs)
    if merge_status != 0 or "<<<<<<<" in merged:
        ours.write_text(merged, encoding="utf-8", newline="\n")
        sys.stderr.write("AGENTS.md merge conflict is outside the fork override. Resolve it by hand.\n")
        return 1

    restored = restore_block(strip_known(merged), block)
    if NEW_BAN.search(outside_block(restored)):
        ours.write_text(restored, encoding="utf-8", newline="\n")
        sys.stderr.write(
            "Upstream AGENTS.md has a new never-commit or never-push ban. The known lines were not enough.\n"
        )
        return 1

    ours.write_text(restored, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
