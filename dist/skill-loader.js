/**
 * skill-loader.ts — Preload named skills.
 *
 * Roots, in precedence order:
 *   - <cwd>/.pi/skills           (project, Pi's standard)
 *   - <cwd>/.claude/skills       (project, Claude Code)
 *   - <cwd>/.agents/skills       (project, cross-tool Agent Skills spec — https://agentskills.io)
 *   - getAgentDir()/skills       (user, default ~/.pi/agent/skills — Pi's standard)
 *   - ~/.agents/skills           (user, cross-tool Agent Skills spec)
 *   - ~/.pi/skills               (legacy global, pre-Pi)
 *
 * Layout per root:
 *   - <root>/<name>.md            (flat file at the top level)
 *   - <root>/.../<name>/SKILL.md  (directory skill, may be nested — Pi's standard)
 *
 * Recursion skips dotfile entries and node_modules. A directory that itself contains
 * SKILL.md is a skill — we don't descend into it (Pi: skills don't nest).
 *
 * Symlinks are rejected for security (deviation from Pi, which follows them).
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isSymlink, isUnsafeName, safeReadFile } from "./memory.js";
import { inheritedReadScopes } from "./project-scope.js";
export function preloadSkills(skillNames, cwd) {
    return skillNames.map((name) => ({ name, content: loadSkillContent(name, cwd) }));
}
function loadSkillContent(name, cwd) {
    if (isUnsafeName(name)) {
        return `(Skill "${name}" skipped: name contains path traversal characters)`;
    }
    const projectRoots = [...inheritedReadScopes(cwd)].reverse().flatMap((scope) => [
        join(scope, ".pi", "skills"), // project — Pi standard
        join(scope, ".claude", "skills"), // project — Claude Code
        join(scope, ".agents", "skills"), // project — Agent Skills spec
    ]);
    const roots = [
        ...projectRoots,
        join(getAgentDir(), "skills"), // user — Pi standard
        join(homedir(), ".agents", "skills"), // user — Agent Skills spec
        join(homedir(), ".pi", "skills"), // legacy global, pre-Pi
    ];
    for (const root of roots) {
        const content = findInRoot(root, name);
        if (content !== undefined)
            return content;
    }
    return `(Skill "${name}" not found in .pi/skills/, .claude/skills/, .agents/skills/, or global skill locations)`;
}
function findInRoot(root, name) {
    if (isSymlink(root))
        return undefined; // reject symlinked roots entirely
    const flat = safeReadFile(join(root, `${name}.md`))?.trim();
    if (flat !== undefined)
        return flat;
    return findSkillDirectory(root, name);
}
/** BFS under `root` for a directory named `name` containing `SKILL.md`. Pi-conforming filters. */
function findSkillDirectory(root, name) {
    if (!existsSync(root))
        return undefined;
    const queue = [root];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined)
            continue;
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        }
        catch {
            continue;
        }
        // Deterministic byte-order traversal — locale-independent.
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            if (entry.name.startsWith(".") || entry.name === "node_modules")
                continue;
            // Symlinked dirs already filtered by entry.isDirectory() — Dirent uses lstat semantics.
            const path = join(current, entry.name);
            const skillMd = join(path, "SKILL.md");
            const isSkillDir = existsSync(skillMd);
            if (isSkillDir) {
                if (entry.name === name) {
                    const content = safeReadFile(skillMd)?.trim();
                    if (content !== undefined)
                        return content;
                }
                continue; // Pi rule: skills don't nest — don't descend into a skill dir
            }
            queue.push(path);
        }
    }
    return undefined;
}
