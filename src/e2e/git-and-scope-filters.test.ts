import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    COMMANDS,
    DIALOG_LABELS,
    closeAllEditors,
    createScenarioDir,
    ensureExtensionActivated,
    execGitSync,
    initGitRepo,
    readWorkspaceFile,
    registerDeterministicFormatter,
    removeScenarioDir,
    resetExtensionConfig,
    updateExtensionConfig,
    writeWorkspaceFile,
} from './helpers';

function stubScopeDialog(
    sandbox: sinon.SinonSandbox,
    pickedLabels: string[],
    maskValue: string
): void {
    sandbox.stub(vscode.window, 'showQuickPick').callsFake(async items => {
        const resolved = await Promise.resolve(items);
        const list = resolved as vscode.QuickPickItem[];
        return list.filter(item => pickedLabels.includes(item.label)) as never;
    });
    sandbox.stub(vscode.window, 'showInputBox').resolves(maskValue);
}

suite('E2E: Git Scope Filters, Open Files, Nested Repos & Dialogs', () => {
    let scenarioDir: string;
    let sandbox: sinon.SinonSandbox;
    let formatterDisposable: vscode.Disposable;

    suiteSetup(async () => {
        await ensureExtensionActivated();
    });

    setup(async () => {
        sandbox = sinon.createSandbox();
        await closeAllEditors();
        await resetExtensionConfig();
        scenarioDir = await createScenarioDir('e2e-git');
        ({ disposable: formatterDisposable } = registerDeterministicFormatter({
            language: 'plaintext',
            scheme: 'file',
        }));
    });

    teardown(async () => {
        formatterDisposable.dispose();
        sandbox.restore();
        await resetExtensionConfig();
        await removeScenarioDir(scenarioDir);
    });

    test('Only changed files formats staged, unstaged, and untracked files inside new directories (-uall)', async () => {
        await initGitRepo(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'clean.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/\n');
        execGitSync(scenarioDir, ['add', '.']);
        execGitSync(scenarioDir, ['commit', '-m', 'initial']);

        // Create staged, unstaged, and untracked-in-new-directory changes.
        await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/ // staged\n');
        execGitSync(scenarioDir, ['add', 'staged.txt']);
        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/ // unstaged\n');
        await writeWorkspaceFile(scenarioDir, 'newdir/nested-untracked.txt', '/*FORMAT*/\n');

        stubScopeDialog(sandbox, [DIALOG_LABELS.changed], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean.txt'), '/*FORMAT*/\n');
        assert.ok((await readWorkspaceFile(scenarioDir, 'staged.txt')).includes('/*FORMATTED:'));
        assert.ok((await readWorkspaceFile(scenarioDir, 'unstaged.txt')).includes('/*FORMATTED:'));
        assert.ok(
            (await readWorkspaceFile(scenarioDir, 'newdir/nested-untracked.txt')).includes('/*FORMATTED:'),
            'Untracked file inside newly created directory must be processed (-uall)'
        );
    });

    test('Only staged files formats staged changes only and skips unstaged & untracked files', async () => {
        await initGitRepo(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'clean.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/\n');
        execGitSync(scenarioDir, ['add', '.']);
        execGitSync(scenarioDir, ['commit', '-m', 'initial']);

        await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/ // staged\n');
        execGitSync(scenarioDir, ['add', 'staged.txt']);
        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/ // unstaged\n');
        await writeWorkspaceFile(scenarioDir, 'untracked.txt', '/*FORMAT*/\n');

        stubScopeDialog(sandbox, [DIALOG_LABELS.staged], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean.txt'), '/*FORMAT*/\n');
        assert.ok((await readWorkspaceFile(scenarioDir, 'staged.txt')).includes('/*FORMATTED:'));
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'unstaged.txt'), '/*FORMAT*/ // unstaged\n');
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'untracked.txt'), '/*FORMAT*/\n');
    });

    test('Only non-staged files formats unstaged, MM, and untracked files while skipping staged-only', async () => {
        await initGitRepo(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'staged-only.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'both.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/\n');
        execGitSync(scenarioDir, ['add', '.']);
        execGitSync(scenarioDir, ['commit', '-m', 'initial']);

        await writeWorkspaceFile(scenarioDir, 'staged-only.txt', '/*FORMAT*/ // staged\n');
        execGitSync(scenarioDir, ['add', 'staged-only.txt']);

        await writeWorkspaceFile(scenarioDir, 'both.txt', '/*FORMAT*/ // step1\n');
        execGitSync(scenarioDir, ['add', 'both.txt']);
        await writeWorkspaceFile(scenarioDir, 'both.txt', '/*FORMAT*/ // step2\n');

        await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/ // unstaged\n');
        await writeWorkspaceFile(scenarioDir, 'untracked.txt', '/*FORMAT*/\n');

        stubScopeDialog(sandbox, [DIALOG_LABELS.nonStaged], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

        assert.strictEqual(
            await readWorkspaceFile(scenarioDir, 'staged-only.txt'),
            '/*FORMAT*/ // staged\n',
            'Staged-only file must be excluded by Only non-staged files'
        );
        assert.ok((await readWorkspaceFile(scenarioDir, 'both.txt')).includes('/*FORMATTED:'));
        assert.ok((await readWorkspaceFile(scenarioDir, 'unstaged.txt')).includes('/*FORMATTED:'));
        assert.ok((await readWorkspaceFile(scenarioDir, 'untracked.txt')).includes('/*FORMATTED:'));
    });

    test('Only open files processes real open tabs and ignores background-loaded textDocuments', async () => {
        const openTabUri = await writeWorkspaceFile(scenarioDir, 'open-tab.txt', '/*FORMAT*/\n');
        const bgLoadedUri = await writeWorkspaceFile(scenarioDir, 'bg-loaded.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'closed.txt', '/*FORMAT*/\n');

        // Open one file in an actual tab; load the second only in memory (no tab).
        const openDoc = await vscode.workspace.openTextDocument(openTabUri);
        await vscode.window.showTextDocument(openDoc, { preview: false });
        await vscode.workspace.openTextDocument(bgLoadedUri);

        stubScopeDialog(sandbox, [DIALOG_LABELS.open], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

        assert.ok((await readWorkspaceFile(scenarioDir, 'open-tab.txt')).includes('/*FORMATTED:'));
        assert.strictEqual(
            await readWorkspaceFile(scenarioDir, 'bg-loaded.txt'),
            '/*FORMAT*/\n',
            'Background-loaded textDocument with no tab must NOT be treated as open'
        );
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'closed.txt'), '/*FORMAT*/\n');
    });

    test('combined filters (Only changed + Only open) intersect both scopes', async () => {
        await initGitRepo(scenarioDir);
        const changedAndOpen = await writeWorkspaceFile(scenarioDir, 'changed-open.txt', '/*FORMAT*/\n');
        const cleanAndOpen = await writeWorkspaceFile(scenarioDir, 'clean-open.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'changed-closed.txt', '/*FORMAT*/\n');
        execGitSync(scenarioDir, ['add', '.']);
        execGitSync(scenarioDir, ['commit', '-m', 'initial']);

        await writeWorkspaceFile(scenarioDir, 'changed-open.txt', '/*FORMAT*/ // mod\n');
        await writeWorkspaceFile(scenarioDir, 'changed-closed.txt', '/*FORMAT*/ // mod\n');

        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(changedAndOpen), {
            preview: false,
        });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(cleanAndOpen), {
            preview: false,
        });

        stubScopeDialog(sandbox, [DIALOG_LABELS.changed, DIALOG_LABELS.open], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

        assert.ok((await readWorkspaceFile(scenarioDir, 'changed-open.txt')).includes('/*FORMATTED:'));
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean-open.txt'), '/*FORMAT*/\n');
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'changed-closed.txt'), '/*FORMAT*/ // mod\n');
    });

    test('nested Git repo subfolder resolves --show-toplevel accurately', async () => {
        const nestedRepo = path.join(scenarioDir, 'nested-repo');
        await initGitRepo(nestedRepo);
        await writeWorkspaceFile(nestedRepo, 'packages/web/clean.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(nestedRepo, 'packages/web/mod.txt', '/*FORMAT*/\n');
        execGitSync(nestedRepo, ['add', '.']);
        execGitSync(nestedRepo, ['commit', '-m', 'init nested']);

        await writeWorkspaceFile(nestedRepo, 'packages/web/mod.txt', '/*FORMAT*/ // edited\n');

        stubScopeDialog(sandbox, [DIALOG_LABELS.changed], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        // Target the monorepo subfolder inside the nested repo directly.
        const subFolderUri = vscode.Uri.file(path.join(nestedRepo, 'packages/web'));
        await vscode.commands.executeCommand(COMMANDS.reformatCode, subFolderUri);

        assert.strictEqual(await readWorkspaceFile(nestedRepo, 'packages/web/clean.txt'), '/*FORMAT*/\n');
        assert.ok((await readWorkspaceFile(nestedRepo, 'packages/web/mod.txt')).includes('/*FORMATTED:'));
    });

    test('Git scope filter works when target folder is accessed through a symlink', async function () {
        const realRepo = path.join(scenarioDir, 'real-repo');
        const linkRepo = path.join(scenarioDir, 'link-repo');
        await initGitRepo(realRepo);
        await writeWorkspaceFile(realRepo, 'clean.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(realRepo, 'mod.txt', '/*FORMAT*/\n');
        execGitSync(realRepo, ['add', '.']);
        execGitSync(realRepo, ['commit', '-m', 'init']);
        await writeWorkspaceFile(realRepo, 'mod.txt', '/*FORMAT*/ // edited\n');

        try {
            await fs.symlink(realRepo, linkRepo, process.platform === 'win32' ? 'junction' : 'dir');
        } catch {
            // Skip cleanly on Windows environments without symlink/junction privileges.
            this.skip();
            return;
        }

        stubScopeDialog(sandbox, [DIALOG_LABELS.changed], '*.txt');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(linkRepo));

        assert.strictEqual(await readWorkspaceFile(realRepo, 'clean.txt'), '/*FORMAT*/\n');
        assert.ok((await readWorkspaceFile(realRepo, 'mod.txt')).includes('/*FORMATTED:'));
    });

    test('cancelling QuickPick or InputBox leaves all files untouched', async () => {
        const fileUri = await writeWorkspaceFile(scenarioDir, 'cancel.txt', '/*FORMAT*/\n');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true });

        // 1. Cancel QuickPick
        const qpStub = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
        await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);
        assert.strictEqual(qpStub.callCount, 1, 'Expected QuickPick dialog to be shown');
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'cancel.txt'), '/*FORMAT*/\n');

        // 2. Accept QuickPick, cancel InputBox
        qpStub.callsFake(async () => [] as never);
        const inputStub = sandbox.stub(vscode.window, 'showInputBox').resolves(undefined);
        await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);
        assert.strictEqual(qpStub.callCount, 2, 'Expected QuickPick dialog to be shown on second run');
        assert.strictEqual(inputStub.callCount, 1, 'Expected InputBox dialog to be shown after QuickPick');
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'cancel.txt'), '/*FORMAT*/\n');
    });

    test('Explorer multi-selection deduplicates URIs and formats all selected files', async () => {
        const fileA = await writeWorkspaceFile(scenarioDir, 'a.txt', '/*FORMAT*/\n');
        const fileB = await writeWorkspaceFile(scenarioDir, 'b.txt', '/*FORMAT*/\n');
        await writeWorkspaceFile(scenarioDir, 'unselected.txt', '/*FORMAT*/\n');

        await updateExtensionConfig({ showDialog: false, include: '*.txt', saveAfterEdit: true });
        await vscode.commands.executeCommand(COMMANDS.reformatCode, fileA, [fileA, fileB, fileA]);

        assert.ok((await readWorkspaceFile(scenarioDir, 'a.txt')).includes('/*FORMATTED:'));
        assert.ok((await readWorkspaceFile(scenarioDir, 'b.txt')).includes('/*FORMATTED:'));
        assert.strictEqual(await readWorkspaceFile(scenarioDir, 'unselected.txt'), '/*FORMAT*/\n');
    });

    test('reformatCodeFromTab processes tab URI and restores previous clipboard text', async () => {
        const tabUri = await writeWorkspaceFile(scenarioDir, 'tab.txt', '/*FORMAT*/\n');
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tabUri), {
            preview: false,
        });

        const marker = `e2e-clipboard-marker-${Date.now()}`;
        await vscode.env.clipboard.writeText(marker);

        await updateExtensionConfig({ showDialog: false, include: '*.txt', saveAfterEdit: true });
        await vscode.commands.executeCommand(COMMANDS.reformatCodeFromTab, tabUri);

        assert.ok((await readWorkspaceFile(scenarioDir, 'tab.txt')).includes('/*FORMATTED:'));
        const afterClipboard = await vscode.env.clipboard.readText();
        assert.strictEqual(afterClipboard, marker, 'Clipboard must be restored after FromTab command');
    });
});
