import * as assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

export const EXTENSION_ID = 'SeyMi.reformat-and-organize';

export const COMMANDS = {
    reformatCode: 'reformatAndOrganize.reformatCode',
    organizeImports: 'reformatAndOrganize.organizeImports',
    reformatAndOrganize: 'reformatAndOrganize.reformatAndOrganize',
    reformatCodeFromTab: 'reformatAndOrganize.reformatCodeFromTab',
    organizeImportsFromTab: 'reformatAndOrganize.organizeImportsFromTab',
    reformatAndOrganizeFromTab: 'reformatAndOrganize.reformatAndOrganizeFromTab',
    reformatOpenFiles: 'reformatAndOrganize.reformatOpenFiles',
    organizeImportsOpenFiles: 'reformatAndOrganize.organizeImportsOpenFiles',
    reformatAndOrganizeOpenFiles: 'reformatAndOrganize.reformatAndOrganizeOpenFiles',
    reformatChangedFiles: 'reformatAndOrganize.reformatChangedFiles',
    organizeImportsChangedFiles: 'reformatAndOrganize.organizeImportsChangedFiles',
    reformatAndOrganizeChangedFiles: 'reformatAndOrganize.reformatAndOrganizeChangedFiles',
    reformatStagedFiles: 'reformatAndOrganize.reformatStagedFiles',
    organizeImportsStagedFiles: 'reformatAndOrganize.organizeImportsStagedFiles',
    reformatAndOrganizeStagedFiles: 'reformatAndOrganize.reformatAndOrganizeStagedFiles',
    reformatNonStagedFiles: 'reformatAndOrganize.reformatNonStagedFiles',
    organizeImportsNonStagedFiles: 'reformatAndOrganize.organizeImportsNonStagedFiles',
    reformatAndOrganizeNonStagedFiles: 'reformatAndOrganize.reformatAndOrganizeNonStagedFiles',
    reformatSelectedTabs: 'reformatAndOrganize.reformatSelectedTabs',
    organizeImportsSelectedTabs: 'reformatAndOrganize.organizeImportsSelectedTabs',
    reformatAndOrganizeSelectedTabs: 'reformatAndOrganize.reformatAndOrganizeSelectedTabs',
} as const;

export const DIALOG_LABELS = {
    optimize: '$(references) Optimize imports',
    changed: '$(git-branch) Only changed files',
    staged: '$(git-commit) Only staged files',
    nonStaged: '$(git-branch) Only non-staged files',
    open: '$(files) Only open files',
} as const;

export function getWorkspaceRoot(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    assert.ok(folder, 'E2E tests require an open workspace folder.');
    return folder.uri.fsPath;
}

export async function ensureExtensionActivated(): Promise<vscode.Extension<unknown>> {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `Extension ${EXTENSION_ID} not found in Extension Development Host.`);
    if (!ext.isActive) {
        await ext.activate();
    }
    return ext;
}

export function execGitSync(cwd: string, args: string[]): string {
    return cp.execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

export async function writeWorkspaceFile(
    rootDir: string,
    relPath: string,
    content: string
): Promise<vscode.Uri> {
    const fullPath = path.join(rootDir, relPath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf8');
    return vscode.Uri.file(fullPath);
}

export async function readWorkspaceFile(rootDir: string, relPath: string): Promise<string> {
    return fs.readFile(path.join(rootDir, relPath), 'utf8');
}

export async function initGitRepo(repoDir: string): Promise<void> {
    await fs.mkdir(repoDir, { recursive: true });
    execGitSync(repoDir, ['init']);
    execGitSync(repoDir, ['config', 'user.email', 'e2e@example.com']);
    execGitSync(repoDir, ['config', 'user.name', 'E2E Runner']);
    // Avoid CRLF/LF autocrlf and global GPG/SSH commit-signing surprises across hosts.
    execGitSync(repoDir, ['config', 'core.autocrlf', 'false']);
    execGitSync(repoDir, ['config', 'commit.gpgsign', 'false']);
}

export async function closeAllEditors(): Promise<void> {
    // Revert any dirty open or background-loaded text documents first so closing
    // editors never triggers VS Code's blocking "Save changes?" modal dialog.
    const dirtyDocs = vscode.workspace.textDocuments.filter(doc => doc.isDirty);
    for (const doc of dirtyDocs) {
        try {
            await vscode.window.showTextDocument(doc, { preview: false });
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        } catch {
            // Ignore if the document was already closed or disposed.
        }
    }

    const remainingTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
    if (remainingTabs.length > 0) {
        await vscode.window.tabGroups.close(remainingTabs, true);
    }
}

export async function resetExtensionConfig(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('reformatAndOrganize');
    const keys = [
        'include',
        'exclude',
        'showDialog',
        'showMaskPrompt',
        'organizeImportsDuringFormat',
        'saveAfterEdit',
        'organizeImportsTimeout',
    ];
    for (const key of keys) {
        await cfg.update(key, undefined, vscode.ConfigurationTarget.Workspace);
        await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
    }
}

export async function updateExtensionConfig(
    values: Partial<{
        include: string;
        exclude: string[];
        showDialog: boolean;
        showMaskPrompt: boolean;
        organizeImportsDuringFormat: boolean;
        saveAfterEdit: boolean;
        organizeImportsTimeout: number;
    }>
): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('reformatAndOrganize');
    for (const [key, value] of Object.entries(values)) {
        await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
    }
}

export async function createScenarioDir(prefix: string): Promise<string> {
    const root = getWorkspaceRoot();
    const dir = path.join(root, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await fs.mkdir(dir, { recursive: true });
    return dir;
}

export async function removeScenarioDir(dir: string): Promise<void> {
    await closeAllEditors();
    try {
        await fs.rm(dir, { recursive: true, force: true });
    } catch {
        // Best-effort cleanup on Windows if a file handle lingers briefly.
    }
}

/**
 * Create a minimal tsconfig.json in `dir` so VS Code's built-in tsserver
 * recognizes the TypeScript project and provides `source.organizeImports`.
 */
export async function writeTsConfig(dir: string): Promise<void> {
    await writeWorkspaceFile(
        dir,
        'tsconfig.json',
        JSON.stringify(
            {
                compilerOptions: {
                    target: 'ES2022',
                    module: 'commonjs',
                    strict: true,
                    noEmit: true,
                },
                include: ['**/*.ts'],
            },
            null,
            2
        ) + '\n'
    );
}

/**
 * Deterministic test formatter that replaces FORMAT marker comments with
 * a tag recording the exact `FormattingOptions` passed by VS Code.
 */
export function registerDeterministicFormatter(
    selector: vscode.DocumentSelector
): {
    disposable: vscode.Disposable;
    receivedOptions: Map<string, vscode.FormattingOptions>;
} {
    const receivedOptions = new Map<string, vscode.FormattingOptions>();
    const disposable = vscode.languages.registerDocumentFormattingEditProvider(selector, {
        provideDocumentFormattingEdits(
            document: vscode.TextDocument,
            options: vscode.FormattingOptions
        ): vscode.TextEdit[] {
            receivedOptions.set(document.uri.fsPath, { ...options });
            const text = document.getText();
            const indent = options.insertSpaces ? ' '.repeat(options.tabSize) : '\t';
            const formatted = text.replace(/\/\*FORMAT\*\//g, `/*FORMATTED:${indent.length}:${options.insertSpaces}*/`);
            if (formatted === text) {
                return [];
            }
            const lastLine = document.lineAt(Math.max(0, document.lineCount - 1));
            const fullRange = new vscode.Range(new vscode.Position(0, 0), lastLine.range.end);
            return [vscode.TextEdit.replace(fullRange, formatted)];
        },
    });
    return { disposable, receivedOptions };
}
