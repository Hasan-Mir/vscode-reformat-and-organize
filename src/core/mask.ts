/**
 * WebStorm-style file mask handling (pure functions — unit tested).
 *
 * A mask string looks like: "*.ts, *.tsx" (masks may also contain `/` and `**`).
 */

/** Split a comma/semicolon separated mask string into individual masks. */
export function parseMasks(input: string): string[] {
    return input
        .split(/[,;]/)
        .map(s => s.trim())
        .filter(s => s.length > 0);
}

type MaskToken =
    | { kind: 'any_dirs' }
    | { kind: 'star_star' }
    | { kind: 'star' }
    | { kind: 'qmark' }
    | { kind: 'lit'; ch: string };

function tokenizeMask(mask: string): MaskToken[] {
    const tokens: MaskToken[] = [];
    for (let i = 0; i < mask.length; i++) {
        const ch = mask[i];
        if (ch === '*') {
            if (mask[i + 1] === '*') {
                while (mask[i + 1] === '*') i++;
                const prev = tokens[tokens.length - 1];
                const atSegmentStart =
                    !prev || prev.kind === 'any_dirs' || (prev.kind === 'lit' && prev.ch === '/');
                if (atSegmentStart && mask[i + 1] === '/') {
                    i++;
                    if (prev?.kind !== 'any_dirs') {
                        tokens.push({ kind: 'any_dirs' });
                    }
                } else if (prev?.kind !== 'star_star') {
                    tokens.push({ kind: 'star_star' });
                }
            } else {
                const prev = tokens[tokens.length - 1];
                if (prev?.kind !== 'star' && prev?.kind !== 'star_star') {
                    tokens.push({ kind: 'star' });
                }
            }
        } else if (ch === '?') {
            tokens.push({ kind: 'qmark' });
        } else {
            tokens.push({ kind: 'lit', ch });
        }
    }
    return tokens;
}

/** Linear-time O(|pattern| * |text|) glob matcher (immune to ReDoS). */
function matchGlob(mask: string, text: string): boolean {
    const tokens = tokenizeMask(mask.toLowerCase());
    const s = text.toLowerCase();
    const n = s.length;
    let dp = new Uint8Array(n + 1);
    dp[0] = 1;

    for (const tok of tokens) {
        const next = new Uint8Array(n + 1);
        if (tok.kind === 'lit') {
            for (let j = 0; j < n; j++) {
                if (dp[j] && s[j] === tok.ch) next[j + 1] = 1;
            }
        } else if (tok.kind === 'qmark') {
            for (let j = 0; j < n; j++) {
                if (dp[j] && s[j] !== '/') next[j + 1] = 1;
            }
        } else if (tok.kind === 'star') {
            let active = false;
            for (let j = 0; j <= n; j++) {
                if (dp[j]) active = true;
                if (active) next[j] = 1;
                if (j < n && s[j] === '/') active = false;
            }
        } else if (tok.kind === 'star_star') {
            let active = false;
            for (let j = 0; j <= n; j++) {
                if (dp[j]) active = true;
                if (active) next[j] = 1;
            }
        } else if (tok.kind === 'any_dirs') {
            let active = false;
            for (let j = 0; j <= n; j++) {
                if (dp[j]) {
                    next[j] = 1;
                    active = true;
                }
                if (active && j < n && s[j] === '/') {
                    next[j + 1] = 1;
                }
            }
        }
        dp = next;
    }
    return dp[n] === 1;
}

/**
 * Convert one mask into a RegExp.
 * `*` matches within a path segment, `?` matches one character, `**` matches
 * across segments (matching zero or more directories when followed by `/`).
 */
export function maskToRegExp(mask: string): RegExp {
    let re = '';
    for (const tok of tokenizeMask(mask)) {
        if (tok.kind === 'any_dirs') {
            re += '(?:.*/)?';
        } else if (tok.kind === 'star_star') {
            re += '.*';
        } else if (tok.kind === 'star') {
            re += '[^/]*';
        } else if (tok.kind === 'qmark') {
            re += '[^/]';
        } else if ('\\.[]{}()+-^$|'.includes(tok.ch)) {
            re += '\\' + tok.ch;
        } else {
            re += tok.ch;
        }
    }
    return new RegExp(`^${re}$`, 'i');
}

/**
 * Does `relPath` (workspace-relative, `/`-separated) match at least one mask?
 * Masks without a `/` are matched against the basename, masks with a `/`
 * against the whole relative path. An empty mask list matches everything.
 */
export function matchesMasks(relPath: string, masks: string[]): boolean {
    if (masks.length === 0) return true;
    const base = relPath.split('/').pop() ?? relPath;
    return masks.some(m => matchGlob(m, m.includes('/') ? relPath : base));
}

/** Is `relPath` excluded by one of the exclude glob patterns? */
export function isExcluded(relPath: string, patterns: string[]): boolean {
    return patterns.some(p => matchGlob(p, relPath));
}
