import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
function realpathOrResolve(path) {
    const abs = resolve(path);
    try {
        return realpathSync(abs);
    }
    catch {
        return abs;
    }
}
/** Compare two filesystem paths, case-insensitively on Windows. */
export function samePath(a, b) {
    const left = realpathOrResolve(a);
    const right = realpathOrResolve(b);
    return process.platform === "win32"
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}
function isWithinOrEqual(parent, child) {
    const rel = relative(realpathOrResolve(parent), realpathOrResolve(child));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
function gitCommonDir(worktreeRoot) {
    const gitEntry = join(resolve(worktreeRoot), ".git");
    try {
        const stat = statSync(gitEntry);
        if (stat.isDirectory())
            return realpathOrResolve(gitEntry);
        if (!stat.isFile() || stat.size > 8192)
            return undefined;
        const match = /^gitdir:\s*(.+)$/.exec(readFileSync(gitEntry, "utf8").trim());
        if (!match)
            return undefined;
        const gitDir = resolve(worktreeRoot, match[1]);
        const commonFile = join(gitDir, "commondir");
        if (existsSync(commonFile)) {
            const commonRel = readFileSync(commonFile, "utf8").trim();
            if (commonRel)
                return realpathOrResolve(resolve(gitDir, commonRel));
        }
        return realpathOrResolve(gitDir);
    }
    catch {
        return undefined;
    }
}
/**
 * Shared workspace root (`REPO_HOME` or `CLAUDE_HOME`) when running under the
 * user's default Pi agent profile. Disabled when `PI_CODING_AGENT_DIR` relocates
 * Pi into an isolated container/test profile outside that workspace, or when a
 * Vitest sandbox redirects `HOME` to a temporary directory.
 */
export function sharedWorkspaceRoot(env = process.env) {
    const raw = env.REPO_HOME?.trim() || env.CLAUDE_HOME?.trim();
    if (!raw)
        return undefined;
    const candidate = resolve(raw);
    const customAgentDir = env.PI_CODING_AGENT_DIR?.trim();
    if (customAgentDir) {
        const defaultAgentDir = resolve(homedir(), ".pi", "agent");
        const resolvedAgentDir = resolve(customAgentDir);
        if (!samePath(resolvedAgentDir, defaultAgentDir) && !isWithinOrEqual(dirname(resolvedAgentDir), candidate)) {
            return undefined;
        }
    }
    if (env.VITEST && env.HOME?.trim() && !isWithinOrEqual(resolve(env.HOME.trim()), candidate)) {
        return undefined;
    }
    try {
        return statSync(candidate).isDirectory() ? candidate : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Project read scopes, root first and cwd last, bounded by the nearest Git
 * worktree root. A .git file is a boundary too; its target is never followed.
 * Without a Git boundary, retain the historical current-directory-only scope.
 * This is for reads only: settings writes must continue to target cwd.
 */
export function projectReadScopes(cwd) {
    const scopes = [];
    let dir = resolve(cwd);
    for (;;) {
        scopes.push(dir);
        if (existsSync(join(dir, ".git")))
            return scopes.reverse();
        const parent = dirname(dir);
        if (parent === dir)
            return [cwd];
        dir = parent;
    }
}
/**
 * Read scopes from lowest to highest precedence across the shared workspace
 * root (`REPO_HOME` / `CLAUDE_HOME`) and the target Git worktree (`projectReadScopes`).
 * Linked Git worktrees of the shared workspace repository itself already carry
 * their branch's tracked tree, so `shared` is not prepended twice for them.
 */
export function inheritedReadScopes(cwd, env = process.env) {
    const scopes = projectReadScopes(cwd);
    const shared = sharedWorkspaceRoot(env);
    if (!shared || scopes.some((scope) => samePath(scope, shared)))
        return scopes;
    const scopeGit = gitCommonDir(scopes[0]);
    const sharedGit = gitCommonDir(shared);
    if (scopeGit && sharedGit && samePath(scopeGit, sharedGit))
        return scopes;
    return [shared, ...scopes];
}
