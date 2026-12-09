import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { parseNonStagedPorcelainZ, parsePorcelainZ, parseStagedPorcelainZ } from './core/git';
import { isExcluded, matchesMasks, parseMasks } from './core/mask';
import { CrashJournal, FileTxState, TxDocument, runFileTransaction } from './core/transaction';

interface JobKind {
    format: boolean;
    organize: boolean;
}

type PresetScope = 'open' | 'changed' | 'staged' | 'nonStaged' | 'selectedTabs';

interface DialogResult {
    organize: boolean;
    format: boolean;
    changedOnly: boolean;
    stagedOnly: boolean;
    nonStagedOnly: boolean;
    openOnly: boolean;
    masks: string[];
}

export function activate(context: vscode.ExtensionContext): void {
    crashJournal = new CrashJournal(context.globalStorageUri.fsPath);
    void recoverPendingBackups(crashJournal);

    context.subscriptions.push(
        // One shared output channel for the whole session (creating a new
        // channel on every failing run leaked channels that were never disposed).
        {
            dispose: () => {
                sessionChannel?.dispose();
                sessionChannel = undefined;
                crashJournal = undefined;
            },
        },
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatCode',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: false }, uri, uris, false)
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImports',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: false, organize: true }, uri, uris, false)
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganize',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: true }, uri, uris, false)
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatCodeFromTab',
            (uri?: unknown) => runEntry({ format: true, organize: false }, uri, undefined, true)
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImportsFromTab',
            (uri?: unknown) => runEntry({ format: false, organize: true }, uri, undefined, true)
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganizeFromTab',
            (uri?: unknown) => runEntry({ format: true, organize: true }, uri, undefined, true)
        ),
        // Direct one-shot commands (skip checkbox options dialog; optional file mask prompt)
        vscode.commands.registerCommand('reformatAndOrganize.reformatOpenFiles', () =>
            runEntry({ format: true, organize: false }, undefined, undefined, false, 'open')
        ),
        vscode.commands.registerCommand('reformatAndOrganize.organizeImportsOpenFiles', () =>
            runEntry({ format: false, organize: true }, undefined, undefined, false, 'open')
        ),
        vscode.commands.registerCommand('reformatAndOrganize.reformatAndOrganizeOpenFiles', () =>
            runEntry({ format: true, organize: true }, undefined, undefined, false, 'open')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatChangedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: false }, uri, uris, false, 'changed')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImportsChangedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: false, organize: true }, uri, uris, false, 'changed')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganizeChangedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: true }, uri, uris, false, 'changed')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: false }, uri, uris, false, 'staged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImportsStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: false, organize: true }, uri, uris, false, 'staged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganizeStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: true }, uri, uris, false, 'staged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatNonStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: false }, uri, uris, false, 'nonStaged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImportsNonStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: false, organize: true }, uri, uris, false, 'nonStaged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganizeNonStagedFiles',
            (uri?: unknown, uris?: unknown) =>
                runEntry({ format: true, organize: true }, uri, uris, false, 'nonStaged')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatSelectedTabs',
            (uri?: unknown) =>
                runEntry({ format: true, organize: false }, uri, undefined, true, 'selectedTabs')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.organizeImportsSelectedTabs',
            (uri?: unknown) =>
                runEntry({ format: false, organize: true }, uri, undefined, true, 'selectedTabs')
        ),
        vscode.commands.registerCommand(
            'reformatAndOrganize.reformatAndOrganizeSelectedTabs',
            (uri?: unknown) =>
                runEntry({ format: true, organize: true }, uri, undefined, true, 'selectedTabs')
        )
    );
}

export function deactivate(): void {}

const delay = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));

let sessionChannel: vscode.OutputChannel | undefined;
let crashJournal: CrashJournal | undefined;
let isRunActive = false;

const MAX_SAFE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB guard against OOM/slow streamed writes

async function recoverPendingBackups(journal: CrashJournal): Promise<void> {
    let pending;
    try {
        pending = await journal.listPendingBackups();
    } catch {
        // Never block extension activation if recovery storage cannot be read.
        return;
    }
    if (pending.length === 0) return;

    for (const entry of pending) {
        const name = path.basename(entry.targetPath);
        try {
            const choice = await vscode.window.showWarningMessage(
                `Reformat & Organize detected an interrupted save for "${name}" from a previous session. Restore original bytes?`,
                'Restore Original',
                'Discard Backup'
            );
            if (choice === 'Restore Original') {
                await journal.restoreBackup(entry);
                const openDoc = vscode.workspace.textDocuments.find(
                    d =>
                        d.uri.scheme === 'file' &&
                        normalizeFsPath(d.uri.fsPath) === normalizeFsPath(entry.targetPath)
                );
                if (openDoc?.isDirty) {
                    const reverted = await createTxDocument(openDoc).revertToDisk();
                    if (!reverted) {
                        void vscode.window.showWarningMessage(
                            `Restored "${name}" on disk, but the open editor still has unsaved changes. Revert the editor to avoid overwriting it.`
                        );
                        continue;
                    }
                }
                void vscode.window.showInformationMessage(`Restored "${name}" from backup.`);
            } else if (choice === 'Discard Backup') {
                await journal.commitBackup(entry);
            }
        } catch (e) {
            void vscode.window.showErrorMessage(
                `Failed to recover backup for "${name}": ${e instanceof Error ? e.message : String(e)}`
            );
        }
    }
}

/** Lazily-created, session-wide output channel (disposed on extension unload). */
function getSessionChannel(): vscode.OutputChannel {
    sessionChannel ??= vscode.window.createOutputChannel('Reformat & Organize');
    return sessionChannel;
}
/**
 * Type-safe helpers for working with VS Code tabs.
 */

async function getMultiSelectedEditorTabUris(anchor: vscode.Uri): Promise<vscode.Uri[]> {
    if (anchor.scheme !== 'file') {
        return [];
    }

    let previousClipboard: string | undefined;
    const sentinel = `__reformat_and_organize_${Date.now()}_${Math.random()}__`;

    try {
        previousClipboard = await vscode.env.clipboard.readText();
        await vscode.env.clipboard.writeText(sentinel);
        await vscode.commands.executeCommand('copyFilePath', anchor);

        const copied = await vscode.env.clipboard.readText();

        if (copied === sentinel) {
            return [];
        }

        const rawPaths = copied.split(/\r?\n/).filter(p => p.length > 0);

        const pathsByNormalized = new Map<string, string>();
        for (const rawPath of rawPaths) {
            pathsByNormalized.set(normalizeFsPath(rawPath), rawPath);
        }

        const uniquePaths = [...pathsByNormalized.keys()];

        if (uniquePaths.length <= 1) {
            return [];
        }

        const anchorPath = normalizeFsPath(anchor.fsPath);

        if (!uniquePaths.includes(anchorPath)) {
            return [];
        }

        return [...pathsByNormalized.values()].map(p => vscode.Uri.file(p));
    } catch {
        return [];
    } finally {
        if (previousClipboard !== undefined) {
            try {
                await vscode.env.clipboard.writeText(previousClipboard);
            } catch {
                // Clipboard restoration is best-effort.
            }
        }
    }
}

async function runEntry(
    kind: JobKind,
    uri?: unknown,
    uris?: unknown,
    fromEditorTab = false,
    presetScope?: PresetScope
): Promise<void> {
    if (isRunActive) {
        void vscode.window.showInformationMessage(
            'Reformat & Organize is already running. Wait for it to finish or cancel it first.'
        );
        return;
    }
    isRunActive = true;
    try {
        await runEntryInner(kind, uri, uris, fromEditorTab, presetScope);
    } catch (e) {
        // A deleted target, an unreadable folder etc. used to bubble up as an
        // unhandled rejection; surface it as a normal error message instead.
        void vscode.window.showErrorMessage(
            `Reformat & Organize failed: ${e instanceof Error ? e.message : String(e)}`
        );
    } finally {
        isRunActive = false;
    }
}

async function runEntryInner(
    kind: JobKind,
    uri?: unknown,
    uris?: unknown,
    fromEditorTab = false,
    presetScope?: PresetScope
): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('reformatAndOrganize');
    const showMaskPrompt = cfg.get<boolean>('showMaskPrompt', true);

    const hasExplicitArgs = uri !== undefined || uris !== undefined;
    const explicitMulti = extractUris(uris);
    const singleOrList = extractUris(uri);
    let targets: vscode.Uri[] = [];

    if (presetScope === 'open') {
        targets = openDocumentUris();
        if (targets.length === 0) {
            void vscode.window.showInformationMessage('No open local files found in this window.');
            return;
        }
    } else if (
        presetScope === 'changed' ||
        presetScope === 'staged' ||
        presetScope === 'nonStaged'
    ) {
        if (explicitMulti.length > 0) {
            targets = explicitMulti;
        } else if (singleOrList.length > 0) {
            targets = singleOrList;
        } else if (hasExplicitArgs) {
            void vscode.window.showWarningMessage(
                'Reformat & Organize only supports local files and folders.'
            );
            return;
        } else {
            const folders = vscode.workspace.workspaceFolders?.filter(f => f.uri.scheme === 'file');
            if (!folders || folders.length === 0) {
                void vscode.window.showWarningMessage('Open a local folder first.');
                return;
            }
            targets = folders.map(f => f.uri);
        }
    } else {
        if (explicitMulti.length > 0) {
            targets = explicitMulti;
        } else if (singleOrList.length > 1) {
            targets = singleOrList;
        } else if (singleOrList.length === 1) {
            if (fromEditorTab) {
                const selectedTabs = await getMultiSelectedEditorTabUris(singleOrList[0]);
                targets = selectedTabs.length > 1 ? selectedTabs : singleOrList;
            } else {
                targets = singleOrList;
            }
        }

        if (targets.length === 0 && hasExplicitArgs) {
            void vscode.window.showWarningMessage(
                'Reformat & Organize only supports local files and folders.'
            );
            return;
        }

        if (targets.length === 0 && vscode.window.activeTextEditor) {
            const activeUri = vscode.window.activeTextEditor.document.uri;
            if (activeUri.scheme === 'file') {
                if (fromEditorTab) {
                    const selectedTabs = await getMultiSelectedEditorTabUris(activeUri);
                    targets = selectedTabs.length > 1 ? selectedTabs : [activeUri];
                } else {
                    targets = [activeUri];
                }
            } else {
                void vscode.window.showWarningMessage(
                    'Reformat & Organize only supports saved local files and folders.'
                );
                return;
            }
        }
        if (targets.length === 0) {
            if (presetScope === 'selectedTabs') {
                void vscode.window.showWarningMessage(
                    'Open or right-click one or more local editor tabs first.'
                );
                return;
            }
            const folders = vscode.workspace.workspaceFolders?.filter(f => f.uri.scheme === 'file');
            if (!folders || folders.length === 0) {
                void vscode.window.showWarningMessage(
                    'Open a local folder or right-click a file/folder in the Explorer first.'
                );
                return;
            }
            targets = [folders[0].uri];
        }
    }

    targets = deduplicateUris(targets);

    let isSingleFile = false;
    if (!presetScope && targets.length === 1) {
        try {
            const stat = await vscode.workspace.fs.stat(targets[0]);
            isSingleFile = (stat.type & vscode.FileType.Directory) === 0;
        } catch {
            isSingleFile = false;
        }
    }

    const scopeName =
        presetScope === 'open'
            ? 'Open Files'
            : presetScope === 'changed'
              ? 'Changed Files (Git)'
              : presetScope === 'staged'
                ? 'Staged Files (Git)'
                : presetScope === 'nonStaged'
                  ? 'Non-Staged Files (Git)'
                  : targets.length === 1
                    ? path.basename(targets[0].fsPath)
                    : `${targets.length} selected items`;

    let job: DialogResult = {
        format: kind.format,
        organize:
            kind.organize ||
            (!presetScope &&
                kind.format &&
                cfg.get<boolean>('organizeImportsDuringFormat', false)),
        changedOnly: presetScope === 'changed',
        stagedOnly: presetScope === 'staged',
        nonStagedOnly: presetScope === 'nonStaged',
        openOnly: presetScope === 'open',
        masks: parseMasks(cfg.get<string>('include', '')),
    };

    if (presetScope) {
        // Direct scope commands skip the checkbox QuickPick completely; they
        // optionally prompt only for file masks when `showMaskPrompt` is enabled.
        if (showMaskPrompt) {
            const masks = await promptForFileMasks(scopeName, cfg);
            if (masks === undefined) {
                return;
            }
            job.masks = masks;
        }
    } else {
        // Import-only operations on a single file run immediately, like before.
        const shouldShowDialog =
            cfg.get<boolean>('showDialog', true) && !(!kind.format && isSingleFile);
        if (shouldShowDialog) {
            const fromDialog = await showScopeDialog(kind, scopeName, cfg, showMaskPrompt);
            if (!fromDialog) {
                return;
            }
            job = fromDialog;
        }
    }

    const excludes = cfg.get<string[]>('exclude', []);
    const files = await collectFiles(
        targets,
        job.masks,
        excludes,
        job.changedOnly,
        job.stagedOnly,
        job.nonStagedOnly,
        job.openOnly
    );
    if (files.length === 0) {
        void vscode.window.showInformationMessage(`No matching files found in ${scopeName}.`);
        return;
    }

    await processFiles(
        files,
        job,
        cfg.get<boolean>('saveAfterEdit', true),
        scopeName,
        getSessionChannel(),
        cfg.get<number>('organizeImportsTimeout', 0)
    );
}

/**
 * WebStorm-like scope dialog:
 *  step 1 — checkboxes (Optimize imports / Only changed files / Only staged files / Only non-staged files / Only open files);
 *  step 2 — file mask input, like WebStorm's "Filters" scope.
 */
async function promptForFileMasks(
    scopeName: string,
    cfg: vscode.WorkspaceConfiguration
): Promise<string[] | undefined> {
    const mask = await vscode.window.showInputBox({
        title: `File mask(s) — ${scopeName}`,
        prompt: 'Comma-separated masks like `*.ts, *.tsx`. Leave empty to include all files.',
        value: cfg.get<string>('include', ''),
        ignoreFocusOut: true,
    });
    if (mask === undefined) {
        return undefined;
    }
    return parseMasks(mask);
}

async function showScopeDialog(
    kind: JobKind,
    scopeName: string,
    cfg: vscode.WorkspaceConfiguration,
    showMaskPrompt: boolean
): Promise<DialogResult | undefined> {
    const OPTIMIZE = '$(references) Optimize imports';
    const CHANGED = '$(git-branch) Only changed files';
    const STAGED = '$(git-commit) Only staged files';
    const NON_STAGED = '$(git-branch) Only non-staged files';
    const OPEN = '$(files) Only open files';

    const items: vscode.QuickPickItem[] = [];
    if (kind.format && !kind.organize) {
        items.push({
            label: OPTIMIZE,
            detail: "Also run Organize Imports on every file (WebStorm's checkbox in the Reformat Code dialog).",
            picked: cfg.get<boolean>('organizeImportsDuringFormat', false),
        });
    }
    items.push({
        label: CHANGED,
        detail: 'Only process files reported as changed by Git (staged, unstaged and untracked).',
        picked: false,
    });
    items.push({
        label: STAGED,
        detail: 'Only process files staged for commit in Git (index).',
        picked: false,
    });
    items.push({
        label: NON_STAGED,
        detail: 'Only process files with changes that are not staged in the Git index, including untracked files.',
        picked: false,
    });
    items.push({
        label: OPEN,
        detail: 'Only process files already open in this VS Code window.',
        picked: false,
    });

    const dialogTitle =
        kind.format && kind.organize
            ? `Reformat & Organize: ${scopeName}`
            : kind.format
              ? `Reformat Code: ${scopeName}`
              : `Organize Imports: ${scopeName}`;

    const picked = (await vscode.window.showQuickPick(items, {
        title: dialogTitle,
        placeHolder: 'Options — Space to toggle, Enter to continue, Esc to cancel',
        canPickMany: true,
        ignoreFocusOut: true,
    })) as vscode.QuickPickItem[] | undefined;
    if (!picked) {
        return undefined;
    }

    let masks = parseMasks(cfg.get<string>('include', ''));
    if (showMaskPrompt) {
        const prompted = await promptForFileMasks(scopeName, cfg);
        if (prompted === undefined) {
            return undefined;
        }
        masks = prompted;
    }

    return {
        format: kind.format,
        organize: kind.organize || picked.some(p => p.label === OPTIMIZE),
        changedOnly: picked.some(p => p.label === CHANGED),
        stagedOnly: picked.some(p => p.label === STAGED),
        nonStagedOnly: picked.some(p => p.label === NON_STAGED),
        openOnly: picked.some(p => p.label === OPEN),
        masks,
    };
}

async function collectFiles(
    targets: vscode.Uri[],
    masks: string[],
    excludes: string[],
    changedOnly: boolean,
    stagedOnly: boolean,
    nonStagedOnly: boolean,
    openOnly: boolean
): Promise<vscode.Uri[]> {
    const byPath = new Map<string, vscode.Uri>();
    for (const target of targets) {
        let stat: vscode.FileStat;
        try {
            stat = await vscode.workspace.fs.stat(target);
        } catch {
            // Skip tabs or targets whose backing file was deleted on disk.
            continue;
        }
        if (stat.type & vscode.FileType.Directory) {
            const excludeGlob = excludes.length > 0 ? `{${excludes.join(',')}}` : undefined;
            const found = await vscode.workspace.findFiles(
                new vscode.RelativePattern(target, '**/*'),
                excludeGlob ?? null
            );
            for (const f of found) byPath.set(normalizeFsPath(f.fsPath), f);
        } else {
            byPath.set(normalizeFsPath(target.fsPath), target);
        }
    }

    let files = [...byPath.values()].filter(f => {
        const rel = vscode.workspace.asRelativePath(f, false).replace(/\\/g, '/');
        return matchesMasks(rel, masks) && !isExcluded(rel, excludes);
    });

    if (changedOnly || stagedOnly || nonStagedOnly) {
        const realPaths = await Promise.all(files.map(f => normalizeRealFsPath(f.fsPath)));
        let indexed = files.map((f, i) => ({ f, realPath: realPaths[i] }));

        if (changedOnly) {
            const changed = await gitChangedFiles(targets);
            indexed = indexed.filter(x => changed.has(x.realPath));
        }

        if (stagedOnly) {
            const staged = await gitStagedFiles(targets);
            indexed = indexed.filter(x => staged.has(x.realPath));
        }

        if (nonStagedOnly) {
            const nonStaged = await gitNonStagedFiles(targets);
            indexed = indexed.filter(x => nonStaged.has(x.realPath));
        }

        files = indexed.map(x => x.f);
    }

    if (openOnly) {
        const open = openDocumentPaths();
        files = files.filter(f => open.has(normalizeFsPath(f.fsPath)));
    }

    return files.sort((a, b) => a.fsPath.localeCompare(b.fsPath));
}

/**
 * Normalized paths of every file currently open in an editor tab in this window.
 *
 * ⚠️ `vscode.workspace.textDocuments` must NOT be used here: it contains every
 * document whose text model is merely LOADED IN MEMORY — including files
 * background-loaded by this very extension (or other ones) in earlier runs,
 * which have no tab at all. Including them silently processed files the user
 * never opened, breaking the "Only open files" scope.
 *
 * `vscode.window.tabGroups.all` enumerates exactly what the Open Editors view
 * shows, i.e. what a user perceives as "open", so it is the single source of
 * truth for this filter.
 */
function openDocumentUris(): vscode.Uri[] {
    const uris: vscode.Uri[] = [];

    for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
            const input = tab.input;
            if (input instanceof vscode.TabInputText) {
                if (input.uri.scheme === 'file') {
                    uris.push(input.uri);
                }
            } else if (input instanceof vscode.TabInputTextDiff) {
                // Diff editors show two versions; the "current" one is `modified`.
                if (input.modified.scheme === 'file') {
                    uris.push(input.modified);
                }
            }
        }
    }
    return deduplicateUris(uris);
}

function openDocumentPaths(): Set<string> {
    return new Set(openDocumentUris().map(u => normalizeFsPath(u.fsPath)));
}

function normalizeFsPath(p: string): string {
    // Windows (and UNC) paths are case-insensitive, and the drive-letter casing
    // can differ between URIs from findFiles and URIs from open editors, so a
    // plain string comparison would miss matches on Windows.
    const normalized = p.replace(/\\/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function normalizeRealFsPath(p: string): Promise<string> {
    try {
        return normalizeFsPath(await fs.realpath(p));
    } catch {
        return normalizeFsPath(p);
    }
}

function execGit(args: string[]): Promise<string | undefined> {
    return new Promise<string | undefined>(resolve => {
        cp.execFile('git', args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
            resolve(error ? undefined : stdout)
        );
    });
}

async function resolveGitRoots(targets: vscode.Uri[]): Promise<string[]> {
    const candidateDirs = new Set<string>();
    for (const t of targets) {
        try {
            const stat = await vscode.workspace.fs.stat(t);
            candidateDirs.add(
                stat.type & vscode.FileType.Directory ? t.fsPath : path.dirname(t.fsPath)
            );
        } catch {
            candidateDirs.add(path.dirname(t.fsPath));
        }
    }

    const roots = new Map<string, string>();
    for (const dir of candidateDirs) {
        const topLevel = await execGit(['-C', dir, 'rev-parse', '--show-toplevel']);
        if (topLevel) {
            const trimmed = topLevel.trim();
            if (trimmed) {
                roots.set(normalizeFsPath(trimmed), trimmed);
            }
        }
    }
    return [...roots.values()];
}

async function collectGitFiles(
    targets: vscode.Uri[],
    parser: (output: string) => string[],
    includeUntracked: boolean
): Promise<Set<string>> {
    const roots = await resolveGitRoots(targets);
    const statusArgs = [
        'status',
        '--porcelain=v1',
        '-z',
        includeUntracked ? '-uall' : '-uno',
    ];
    const matched = new Set<string>();
    for (const root of roots) {
        const realRoot = await normalizeRealFsPath(root);
        const output = await execGit(['-C', root, ...statusArgs]);
        if (!output) continue;
        for (const rel of parser(output)) {
            matched.add(normalizeFsPath(path.join(realRoot, rel)));
        }
    }
    return matched;
}

/** Absolute paths of all git-changed files in the repos of the given targets. */
function gitChangedFiles(targets: vscode.Uri[]): Promise<Set<string>> {
    return collectGitFiles(targets, parsePorcelainZ, true);
}

/** Absolute paths of all git-staged files in the repos of the given targets. */
function gitStagedFiles(targets: vscode.Uri[]): Promise<Set<string>> {
    return collectGitFiles(targets, parseStagedPorcelainZ, false);
}

/** Absolute paths of all files with non-staged Git changes in the repos of the given targets. */
function gitNonStagedFiles(targets: vscode.Uri[]): Promise<Set<string>> {
    return collectGitFiles(targets, parseNonStagedPorcelainZ, true);
}

function extractUri(item: unknown): vscode.Uri | undefined {
    if (!item || typeof item !== 'object') {
        if (item instanceof vscode.Uri) {
            return item;
        }
        return undefined;
    }

    if (item instanceof vscode.Uri) {
        return item;
    }

    const obj = item as Record<string, unknown>;

    // Handle context menu tab object: { group: ..., tab: ... }
    if ('tab' in obj && typeof obj.tab === 'object' && obj.tab !== null) {
        return extractUri(obj.tab);
    }

    if ('resourceUri' in obj && obj.resourceUri instanceof vscode.Uri) {
        return obj.resourceUri;
    }

    if ('uri' in obj && obj.uri instanceof vscode.Uri) {
        return obj.uri;
    }

    if ('input' in obj) {
        return getTabUriFromInput(obj.input);
    }

    return undefined;
}

function getTabUriFromInput(input: unknown): vscode.Uri | undefined {
    if (input instanceof vscode.TabInputText) {
        return input.uri;
    }
    if (input instanceof vscode.TabInputTextDiff) {
        return input.modified;
    }
    if (typeof input === 'object' && input !== null) {
        if ('uri' in input) {
            const candidate = (input as Record<string, unknown>).uri;
            if (candidate instanceof vscode.Uri) {
                return candidate;
            }
        }
        if ('modified' in input) {
            const candidate = (input as Record<string, unknown>).modified;
            if (candidate instanceof vscode.Uri) {
                return candidate;
            }
        }
    }
    return undefined;
}

function extractUris(arg: unknown): vscode.Uri[] {
    if (!arg) {
        return [];
    }

    // VS Code sometimes passes an object containing an array of selected items: { uris: [...] } or { tabs: [...] }
    if (
        typeof arg === 'object' &&
        arg !== null &&
        !Array.isArray(arg) &&
        !(arg instanceof vscode.Uri)
    ) {
        const obj = arg as Record<string, unknown>;
        if (Array.isArray(obj.uris)) {
            return extractUris(obj.uris);
        }
        if (Array.isArray(obj.tabs)) {
            return extractUris(obj.tabs);
        }
    }

    if (Array.isArray(arg)) {
        const uris: vscode.Uri[] = [];
        for (const item of arg) {
            const u = extractUri(item);
            if (u && u.scheme === 'file') {
                uris.push(u);
            }
        }
        return uris;
    }

    const single = extractUri(arg);
    if (single && single.scheme === 'file') {
        return [single];
    }
    return [];
}

function deduplicateUris(uris: vscode.Uri[]): vscode.Uri[] {
    const seen = new Set<string>();
    const result: vscode.Uri[] = [];
    for (const u of uris) {
        const key = normalizeFsPath(u.fsPath);
        if (!seen.has(key)) {
            seen.add(key);
            result.push(u);
        }
    }
    return result;
}

async function processFiles(
    files: vscode.Uri[],
    job: DialogResult,
    saveAfterEdit: boolean,
    scopeName: string,
    channel: vscode.OutputChannel,
    organizeTimeoutMs: number
): Promise<void> {
    const verb = [job.organize ? 'Organizing imports' : '', job.format ? 'Reformatting' : '']
        .filter(Boolean)
        .join(' + ');
    const errors: string[] = [];
    let processed = 0;
    let cancelled = false;

    await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `${verb}: ${scopeName} (${files.length} files)`,
            cancellable: true,
        },
        async (progress, token) => {
            for (const file of files) {
                if (token.isCancellationRequested) {
                    cancelled = true;
                    break;
                }
                const rel = vscode.workspace.asRelativePath(file, false);
                progress.report({ message: rel, increment: 100 / files.length });
                try {
                    const precheckError = await precheckFile(file, saveAfterEdit);
                    if (precheckError) {
                        throw new Error(precheckError);
                    }
                    // openTextDocument loads the file in the BACKGROUND — no editor
                    // tab is opened and nothing flashes on screen.
                    const doc = await vscode.workspace.openTextDocument(file);
                    if (token.isCancellationRequested) {
                        cancelled = true;
                        break;
                    }

                    const txDoc = createTxDocument(doc);
                    const outcome = await runFileTransaction(txDoc, {
                        organize: job.organize,
                        format: job.format,
                        saveAfterEdit,
                        journal: crashJournal,
                        isCancelled: () => token.isCancellationRequested,
                        runOrganize: tx => organizeImports(doc, organizeTimeoutMs, token, tx),
                        runFormat: tx => formatDocument(doc, token, tx),
                    });

                    if (outcome === 'cancelled') {
                        cancelled = true;
                        break;
                    }
                    processed++;
                } catch (e) {
                    errors.push(`${rel}: ${e instanceof Error ? e.message : String(e)}`);
                }
            }
        }
    );

    const status = cancelled ? 'Cancelled' : 'Done';
    if (errors.length > 0) {
        for (const err of errors) channel.appendLine(err);
        channel.show(true);
        void vscode.window.showWarningMessage(
            `${status}: ${processed}/${files.length} files processed, ${errors.length} failed (see Output panel).`
        );
    } else {
        void vscode.window.showInformationMessage(
            `${status}: ${processed}/${files.length} files processed.`
        );
    }
}

/** Run the "source.organizeImports" code action on a document, in the background. */
async function organizeImports(
    doc: vscode.TextDocument,
    organizeTimeoutMs: number,
    token: vscode.CancellationToken,
    tx: FileTxState
): Promise<(() => Promise<void>) | undefined> {
    return withLanguageServerRetries(doc, organizeTimeoutMs, token, async () =>
        (await runSourceAction(doc, 'source.organizeImports', token, tx)) === 'applied'
            ? 'applied'
            : 'retry'
    );
}

/** Languages whose servers provide import actions — everything else gets a single attempt. */
const RETRYABLE_LANGUAGE_IDS = new Set([
    'typescript',
    'javascript',
    'typescriptreact',
    'javascriptreact',
]);

/**
 * Run `attempt` until it makes progress ('applied'), proves there is nothing
 * to do ('done'), or the timeout elapses.
 *
 * Empty results ('retry') usually mean the language server hasn't finished
 * loading the project yet, so they are retried — first while the document is
 * invisible, and, after a handful of fruitless attempts, again with the
 * document briefly surfaced in a preview tab: some language servers only
 * produce code actions for documents they treat as active editors.
 */
async function withLanguageServerRetries(
    doc: vscode.TextDocument,
    timeoutMs: number,
    token: vscode.CancellationToken,
    attempt: () => Promise<'applied' | 'done' | 'retry'>
): Promise<(() => Promise<void>) | undefined> {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY;
    // A couple of invisible attempts first; then surface the document if the
    // server still hasn't produced anything usable.
    const maxInvisibleAttempts = RETRYABLE_LANGUAGE_IDS.has(doc.languageId) ? 6 : 1;

    const runUntilDeadline = async (): Promise<void> => {
        while (!token?.isCancellationRequested && Date.now() < deadline) {
            const outcome = await attempt();
            if (outcome !== 'retry') return;
            if (!token?.isCancellationRequested && Date.now() < deadline) {
                await delay(400);
            }
        }
    };

    let attempts = 0;
    while (
        attempts < maxInvisibleAttempts &&
        !token?.isCancellationRequested &&
        Date.now() < deadline
    ) {
        attempts++;
        const outcome = await attempt();
        if (outcome !== 'retry') return undefined;
        if (
            attempts < maxInvisibleAttempts &&
            !token?.isCancellationRequested &&
            Date.now() < deadline
        ) {
            await delay(400);
        }
    }

    if (
        token?.isCancellationRequested ||
        !RETRYABLE_LANGUAGE_IDS.has(doc.languageId) ||
        Date.now() >= deadline
    ) {
        return undefined;
    }

    if (isDocumentVisible(doc)) {
        await delay(400);
        await runUntilDeadline();
        return undefined;
    }

    // Surface briefly so the language server treats the document like a real
    // editing session, then keep retrying until the deadline.
    let openedEditor: vscode.TextEditor | undefined;
    const preExistingCountByColumn = new Map<vscode.ViewColumn, number>();
    const targetUri = doc.uri.toString();
    for (const group of vscode.window.tabGroups.all) {
        let count = 0;
        for (const tab of group.tabs) {
            if (
                tab.input instanceof vscode.TabInputText &&
                tab.input.uri.toString() === targetUri
            ) {
                count++;
            }
        }
        if (count > 0) {
            preExistingCountByColumn.set(group.viewColumn, count);
        }
    }

    openedEditor = await vscode.window.showTextDocument(doc, {
        preview: true,
        preserveFocus: true,
        viewColumn: vscode.ViewColumn.Beside,
    });
    const openedColumn = openedEditor.viewColumn;
    const preExistingCount =
        openedColumn !== undefined ? (preExistingCountByColumn.get(openedColumn) ?? 0) : 0;
    const cleanup = () => closeCleanOpenedTab(doc, openedColumn, preExistingCount);

    try {
        await runUntilDeadline();
    } catch (e) {
        await cleanup();
        throw e;
    }
    return cleanup;
}

function isDocumentVisible(doc: vscode.TextDocument): boolean {
    return vscode.window.visibleTextEditors.some(
        e => e.document.uri.toString() === doc.uri.toString()
    );
}

/** Close only the tab opened by this extension for `doc`, when clean. */
async function closeCleanOpenedTab(
    doc: vscode.TextDocument,
    viewColumn: vscode.ViewColumn | undefined,
    preExistingCount: number
): Promise<void> {
    if (doc.isDirty || viewColumn === undefined) {
        return;
    }
    try {
        const targetGroup = vscode.window.tabGroups.all.find(g => g.viewColumn === viewColumn);
        if (!targetGroup) {
            return;
        }
        const targetUri = doc.uri.toString();
        const matchingTabs = targetGroup.tabs.filter(
            tab =>
                tab.input instanceof vscode.TabInputText &&
                tab.input.uri.toString() === targetUri
        );
        if (matchingTabs.length <= preExistingCount) {
            return;
        }
        // Editing promotes a preview tab out of preview mode; prefer a preview
        // tab if present, otherwise close the newly added tab in this column.
        const tabToClose =
            matchingTabs.find(tab => tab.isPreview) ?? matchingTabs[matchingTabs.length - 1];
        if (tabToClose) {
            await vscode.window.tabGroups.close(tabToClose);
        }
    } catch {
        // Closing is best-effort; a leftover tab is harmless.
    }
}

async function precheckFile(
    file: vscode.Uri,
    requireWritable: boolean
): Promise<string | undefined> {
    const stat = await vscode.workspace.fs.stat(file);
    if (stat.size > MAX_SAFE_FILE_BYTES) {
        return `Skipped: file is too large (${(stat.size / (1024 * 1024)).toFixed(1)} MB > 5 MB limit).`;
    }
    // Check OS read-only permissions before opening/mutating when saving to disk.
    // If the file is already open and dirty in VS Code, we never auto-save it anyway.
    const existingDoc = vscode.workspace.textDocuments.find(
        d => normalizeFsPath(d.uri.fsPath) === normalizeFsPath(file.fsPath)
    );
    if (requireWritable && !existingDoc?.isDirty) {
        try {
            await fs.access(file.fsPath, fs.constants.W_OK);
        } catch {
            return 'Skipped: file is read-only on disk.';
        }
    }
    return undefined;
}

function createTxDocument(doc: vscode.TextDocument): TxDocument {
    return {
        fsPath: doc.uri.fsPath,
        get isDirty() {
            return doc.isDirty;
        },
        get version() {
            return doc.version;
        },
        getText: () => doc.getText(),
        applySnapshot: async (snapshotText: string): Promise<boolean> => {
            const lastLine = doc.lineAt(Math.max(0, doc.lineCount - 1));
            const fullRange = new vscode.Range(new vscode.Position(0, 0), lastLine.range.end);
            const revertEdit = new vscode.WorkspaceEdit();
            revertEdit.replace(doc.uri, fullRange, snapshotText);
            return vscode.workspace.applyEdit(revertEdit);
        },
        revertToDisk: async (): Promise<boolean> => {
            if (!doc.isDirty) {
                return true;
            }
            const previousEditor = vscode.window.activeTextEditor;
            const targetUri = doc.uri.toString();
            const preExistingCountByColumn = new Map<vscode.ViewColumn, number>();
            for (const group of vscode.window.tabGroups.all) {
                let count = 0;
                for (const tab of group.tabs) {
                    if (
                        tab.input instanceof vscode.TabInputText &&
                        tab.input.uri.toString() === targetUri
                    ) {
                        count++;
                    }
                }
                if (count > 0) {
                    preExistingCountByColumn.set(group.viewColumn, count);
                }
            }
            try {
                const editor = await vscode.window.showTextDocument(doc, {
                    preview: true,
                    preserveFocus: false,
                    viewColumn: previousEditor?.viewColumn ?? vscode.ViewColumn.Active,
                });
                const openedColumn = editor.viewColumn;
                const preExistingCount =
                    openedColumn !== undefined
                        ? (preExistingCountByColumn.get(openedColumn) ?? 0)
                        : 0;
                await vscode.commands.executeCommand('workbench.action.files.revert');
                if (!doc.isDirty) {
                    await closeCleanOpenedTab(doc, openedColumn, preExistingCount);
                }
                if (
                    previousEditor &&
                    previousEditor.document.uri.toString() !== editor.document.uri.toString()
                ) {
                    await vscode.window.showTextDocument(previousEditor.document, {
                        viewColumn: previousEditor.viewColumn,
                        preserveFocus: false,
                    });
                }
                return !doc.isDirty;
            } catch {
                return false;
            }
        },
        save: async (): Promise<boolean> => doc.save(),
    };
}

/**
 * Extract only text edits targeting `targetUri` into a fresh text-only WorkspaceEdit.
 * Returns `undefined` if any text edit targets another resource. Rebuilding the edit
 * guarantees hidden file operations (`createFile`/`deleteFile`/`renameFile`) or
 * notebook edits on the provider's WorkspaceEdit can never be executed.
 */
function buildSingleFileTextEdit(
    edit: vscode.WorkspaceEdit,
    targetUri: vscode.Uri
): vscode.WorkspaceEdit | undefined {
    const targetNorm = normalizeFsPath(targetUri.fsPath);
    const collected: vscode.TextEdit[] = [];
    for (const [uri, textEdits] of edit.entries()) {
        if (uri.scheme !== 'file' || normalizeFsPath(uri.fsPath) !== targetNorm) {
            return undefined;
        }
        collected.push(...textEdits);
    }
    const safeEdit = new vscode.WorkspaceEdit();
    if (collected.length > 0) {
        safeEdit.set(targetUri, collected);
    }
    return safeEdit;
}

/** Apply the first available source action of `kind` to the whole document. */
async function runSourceAction(
    doc: vscode.TextDocument,
    kind: string,
    token: vscode.CancellationToken,
    tx: FileTxState
): Promise<'applied' | 'none'> {
    const versionBeforeProvider = doc.version;
    if (versionBeforeProvider !== tx.expectedVersion) {
        tx.externalMutationDetected = true;
        throw new Error('Document was modified concurrently before organizing imports.');
    }
    const lastLine = doc.lineAt(Math.max(0, doc.lineCount - 1));
    const fullRange = new vscode.Range(new vscode.Position(0, 0), lastLine.range.end);
    const actions = await vscode.commands.executeCommand<
        Array<vscode.CodeAction | vscode.Command> | undefined
    >('vscode.executeCodeActionProvider', doc.uri, fullRange, kind, 10);
    if (token.isCancellationRequested) {
        return 'none';
    }
    if (doc.version !== versionBeforeProvider) {
        tx.externalMutationDetected = true;
        throw new Error('Document was modified concurrently while organizing imports.');
    }
    const action = (actions ?? []).find(a => {
        if (!a) return false;
        if ('disabled' in a && a.disabled) return false;
        if (typeof a.command === 'string') return true;
        return Boolean(('edit' in a && a.edit) || a.command);
    });
    if (!action) return 'none'; // language has no such source action — not an error
    await applyCodeAction(doc, action, tx);
    return 'applied';
}

function isCommand(action: vscode.CodeAction | vscode.Command): action is vscode.Command {
    return typeof action.command === 'string';
}

async function applyCodeAction(
    doc: vscode.TextDocument,
    action: vscode.CodeAction | vscode.Command,
    tx: FileTxState
): Promise<void> {
    if (isCommand(action)) {
        const versionBefore = doc.version;
        try {
            await vscode.commands.executeCommand(action.command, ...(action.arguments ?? []));
        } finally {
            if (doc.version !== versionBefore) {
                tx.ownMutationOccurred = true;
                tx.expectedVersion = doc.version;
            }
        }
        return;
    }
    if (action.edit) {
        const safeEdit = buildSingleFileTextEdit(action.edit, doc.uri);
        if (!safeEdit) {
            throw new Error('Refused code action edit targeting files outside the current document.');
        }
        if (safeEdit.size > 0) {
            const versionBefore = doc.version;
            const applied = await vscode.workspace.applyEdit(safeEdit);
            if (!applied) {
                throw new Error('Failed to apply code action edits.');
            }
            if (doc.version > versionBefore + 1) {
                tx.externalMutationDetected = true;
                throw new Error('Document was modified concurrently while applying code action edits.');
            }
            if (doc.version !== versionBefore) {
                tx.ownMutationOccurred = true;
                tx.expectedVersion = doc.version;
            }
        }
    }
    if (action.command) {
        const versionBefore = doc.version;
        try {
            await vscode.commands.executeCommand(
                action.command.command,
                ...(action.command.arguments ?? [])
            );
        } finally {
            if (doc.version !== versionBefore) {
                tx.ownMutationOccurred = true;
                tx.expectedVersion = doc.version;
            }
        }
    }
}

/** Format a document in the background using its registered formatter. */
async function formatDocument(
    doc: vscode.TextDocument,
    token: vscode.CancellationToken,
    tx: FileTxState
): Promise<void> {
    const versionBeforeProvider = doc.version;
    if (versionBeforeProvider !== tx.expectedVersion) {
        tx.externalMutationDetected = true;
        throw new Error('Document was modified concurrently before formatting.');
    }
    const editorCfg = vscode.workspace.getConfiguration('editor', doc);
    const edits = await vscode.commands.executeCommand<vscode.TextEdit[] | undefined>(
        'vscode.executeFormatDocumentProvider',
        doc.uri,
        {
            tabSize: editorCfg.get<number>('tabSize', 4),
            insertSpaces: editorCfg.get<boolean>('insertSpaces', true),
        }
    );
    if (token.isCancellationRequested) {
        return;
    }
    if (doc.version !== versionBeforeProvider) {
        tx.externalMutationDetected = true;
        throw new Error('Document was modified concurrently during formatting.');
    }
    if (edits && edits.length > 0) {
        const we = new vscode.WorkspaceEdit();
        we.set(doc.uri, edits);
        const versionBeforeApply = doc.version;
        const applied = await vscode.workspace.applyEdit(we);
        if (!applied) {
            throw new Error('Failed to apply formatting edits.');
        }
        if (doc.version > versionBeforeApply + 1) {
            tx.externalMutationDetected = true;
            throw new Error('Document was modified concurrently while applying formatting edits.');
        }
        if (doc.version !== versionBeforeApply) {
            tx.ownMutationOccurred = true;
            tx.expectedVersion = doc.version;
        }
    }
}
