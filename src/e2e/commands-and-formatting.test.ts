import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    COMMANDS,
    closeAllEditors,
    createScenarioDir,
    ensureExtensionActivated,
    readWorkspaceFile,
    registerDeterministicFormatter,
    removeScenarioDir,
    resetExtensionConfig,
    updateExtensionConfig,
    writeTsConfig,
    writeWorkspaceFile,
} from './helpers';

suite('E2E: Commands, Formatting, Organize Imports & Edge Cases', () => {
    let scenarioDir: string;
    let sandbox: sinon.SinonSandbox;

    suiteSetup(async () => {
        await ensureExtensionActivated();
    });

    setup(async () => {
        sandbox = sinon.createSandbox();
        await closeAllEditors();
        await resetExtensionConfig();
        scenarioDir = await createScenarioDir('e2e-fmt');
    });

    teardown(async () => {
        sandbox.restore();
        await resetExtensionConfig();
        await removeScenarioDir(scenarioDir);
    });

    test('activates extension and registers all contributed commands', async () => {
        const commands = await vscode.commands.getCommands(true);
        for (const cmd of Object.values(COMMANDS)) {
            assert.ok(commands.includes(cmd), `Expected command ${cmd} to be registered`);
        }
    });

    test('single-file Organize Imports runs immediately with real tsserver (no dialog) and saves', async () => {
        await writeTsConfig(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'a.ts', 'export const alpha = 1;\n');
        await writeWorkspaceFile(scenarioDir, 'b.ts', 'export const beta = 2;\n');
        const targetUri = await writeWorkspaceFile(
            scenarioDir,
            'target.ts',
            [
                "import { beta } from './b';",
                "import { alpha } from './a';",
                '',
                'export const value = alpha;',
                '',
            ].join('\n')
        );

        // Even with showDialog: true, single-file Organize Imports must bypass the dialog.
        const quickPickSpy = sandbox.spy(vscode.window, 'showQuickPick');
        await updateExtensionConfig({ showDialog: true, saveAfterEdit: true, organizeImportsTimeout: 20000 });

        await vscode.commands.executeCommand(COMMANDS.organizeImports, targetUri);

        assert.strictEqual(quickPickSpy.callCount, 0, 'Single-file Organize Imports should not show dialog');
        const updated = await readWorkspaceFile(scenarioDir, 'target.ts');
        assert.ok(!updated.includes("from './b'"), `Expected unused import './b' to be removed, got:\n${updated}`);
        assert.ok(updated.includes("from './a'"), `Expected used import './a' to remain, got:\n${updated}`);
    });

    test('Reformat Code with organizeImportsDuringFormat formats and organizes imports with real tsserver', async () => {
        await writeTsConfig(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'helper.ts', 'export const used = 42;\nexport const unused = 0;\n');
        const targetUri = await writeWorkspaceFile(
            scenarioDir,
            'messy.ts',
            [
                "import { unused, used } from './helper';",
                'export   const   result=used+1;',
                '',
            ].join('\n')
        );

        await updateExtensionConfig({
            showDialog: false,
            organizeImportsDuringFormat: true,
            saveAfterEdit: true,
            organizeImportsTimeout: 20000,
        });

        await vscode.commands.executeCommand(COMMANDS.reformatCode, targetUri);

        const updated = await readWorkspaceFile(scenarioDir, 'messy.ts');
        assert.ok(!updated.includes('unused'), `Expected unused import to be removed, got:\n${updated}`);
        assert.ok(updated.includes('export const result = used + 1;'), `Expected formatted TS output, got:\n${updated}`);
    });

    test('formatDocument respects language-specific [languageId] editor.tabSize and editor.insertSpaces', async () => {
        const { disposable, receivedOptions } = registerDeterministicFormatter({
            language: 'plaintext',
            scheme: 'file',
        });
        const editorCfg = vscode.workspace.getConfiguration('editor');
        const langCfg = vscode.workspace.getConfiguration('editor', { languageId: 'plaintext' });

        try {
            await editorCfg.update('tabSize', 4, vscode.ConfigurationTarget.Workspace);
            await editorCfg.update('insertSpaces', true, vscode.ConfigurationTarget.Workspace);
            await langCfg.update('tabSize', 2, vscode.ConfigurationTarget.Workspace, true);
            await langCfg.update('insertSpaces', false, vscode.ConfigurationTarget.Workspace, true);

            const fileUri = await writeWorkspaceFile(scenarioDir, 'notes.txt', '/*FORMAT*/\n');
            await updateExtensionConfig({
                showDialog: false,
                include: '*.txt',
                saveAfterEdit: true,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

            const opts = receivedOptions.get(fileUri.fsPath);
            assert.ok(opts, 'Expected plaintext formatter to be invoked');
            assert.strictEqual(opts.tabSize, 2, 'Expected [plaintext] editor.tabSize override (2)');
            assert.strictEqual(opts.insertSpaces, false, 'Expected [plaintext] editor.insertSpaces override (false)');

            const content = await readWorkspaceFile(scenarioDir, 'notes.txt');
            assert.ok(content.includes('/*FORMATTED:1:false*/'), `Unexpected formatted content: ${content}`);
        } finally {
            disposable.dispose();
            await langCfg.update('tabSize', undefined, vscode.ConfigurationTarget.Workspace, true);
            await langCfg.update('insertSpaces', undefined, vscode.ConfigurationTarget.Workspace, true);
            await editorCfg.update('tabSize', undefined, vscode.ConfigurationTarget.Workspace);
            await editorCfg.update('insertSpaces', undefined, vscode.ConfigurationTarget.Workspace);
        }
    });

    test('saveAfterEdit: false leaves modified background document dirty without overwriting disk', async () => {
        const { disposable } = registerDeterministicFormatter({
            language: 'plaintext',
            scheme: 'file',
        });
        try {
            const fileUri = await writeWorkspaceFile(scenarioDir, 'unsaved.txt', '/*FORMAT*/\n');
            await updateExtensionConfig({
                showDialog: false,
                include: '*.txt',
                saveAfterEdit: false,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

            const diskContent = await readWorkspaceFile(scenarioDir, 'unsaved.txt');
            assert.strictEqual(diskContent, '/*FORMAT*/\n', 'Disk content must stay untouched when saveAfterEdit is false');

            const memDoc = vscode.workspace.textDocuments.find(
                d => d.uri.fsPath.toLowerCase() === fileUri.fsPath.toLowerCase()
            );
            assert.ok(memDoc, 'Expected formatted document to be loaded in workspace.textDocuments');
            assert.strictEqual(memDoc.isDirty, true, 'Expected document to remain dirty in memory');
            assert.ok(memDoc.getText().includes('/*FORMATTED:'), 'Expected in-memory buffer to contain formatted text');
        } finally {
            disposable.dispose();
        }
    });

    test('include masks and exclude globs support zero-segment **/ (e.g. <dir>/src/**/*.txt and **/dist/**)', async () => {
        const { disposable } = registerDeterministicFormatter({
            language: 'plaintext',
            scheme: 'file',
        });
        try {
            await writeWorkspaceFile(scenarioDir, 'src/root.txt', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'src/deep/child.txt', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'src/skip.md', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'src/dist/excluded.txt', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'other/outside.txt', '/*FORMAT*/\n');

            const relScenario = path.basename(scenarioDir);
            await updateExtensionConfig({
                showDialog: false,
                include: `${relScenario}/src/**/*.txt`,
                exclude: ['**/dist/**'],
                saveAfterEdit: true,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, vscode.Uri.file(scenarioDir));

            assert.ok((await readWorkspaceFile(scenarioDir, 'src/root.txt')).includes('/*FORMATTED:'));
            assert.ok((await readWorkspaceFile(scenarioDir, 'src/deep/child.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'src/skip.md'), '/*FORMAT*/\n');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'src/dist/excluded.txt'), '/*FORMAT*/\n');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'other/outside.txt'), '/*FORMAT*/\n');
        } finally {
            disposable.dispose();
        }
    });

    test('explicit non-file URI (untitled:) does not fall back to activeTextEditor or edit wrong file', async () => {
        const { disposable } = registerDeterministicFormatter({
            language: 'plaintext',
            scheme: 'file',
        });
        try {
            const activeUri = await writeWorkspaceFile(scenarioDir, 'active.txt', '/*FORMAT*/\n');
            const activeDoc = await vscode.workspace.openTextDocument(activeUri);
            await vscode.window.showTextDocument(activeDoc);

            const untitledDoc = await vscode.workspace.openTextDocument({
                language: 'plaintext',
                content: '/*FORMAT*/\n',
            });

            const warnSpy = sandbox.spy(vscode.window, 'showWarningMessage');
            await updateExtensionConfig({ showDialog: false, include: '*.txt', saveAfterEdit: true });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, untitledDoc.uri);

            assert.strictEqual(
                await readWorkspaceFile(scenarioDir, 'active.txt'),
                '/*FORMAT*/\n',
                'Active file must NOT be modified when a non-file URI was explicitly passed'
            );
            assert.ok(warnSpy.calledOnce, 'Expected a warning message for non-file target');
        } finally {
            disposable.dispose();
        }
    });

    test('background Organize Imports preserves pre-existing inactive user tabs and leaks no extra tabs', async () => {
        await writeTsConfig(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'dep.ts', 'export const used = 1;\nexport const unused = 2;\n');
        const userTabUri = await writeWorkspaceFile(
            scenarioDir,
            'user-tab.ts',
            "import { unused, used } from './dep';\nexport const v = used;\n"
        );
        const otherActiveUri = await writeWorkspaceFile(scenarioDir, 'other.ts', 'export const o = 1;\n');

        // Open user-tab.ts as a real (non-preview) tab, then switch focus to other.ts so user-tab.ts is inactive.
        const userDoc = await vscode.workspace.openTextDocument(userTabUri);
        await vscode.window.showTextDocument(userDoc, { preview: false });
        const otherDoc = await vscode.workspace.openTextDocument(otherActiveUri);
        await vscode.window.showTextDocument(otherDoc, { preview: false });

        const tabsBefore = vscode.window.tabGroups.all.flatMap(g => g.tabs).length;
        await updateExtensionConfig({ saveAfterEdit: true, organizeImportsTimeout: 20000 });

        await vscode.commands.executeCommand(COMMANDS.organizeImports, userTabUri);

        const openUrisAfter = vscode.window.tabGroups.all
            .flatMap(g => g.tabs)
            .map(t => (t.input instanceof vscode.TabInputText ? t.input.uri.fsPath.toLowerCase() : ''))
            .filter(Boolean);

        assert.ok(
            openUrisAfter.includes(userTabUri.fsPath.toLowerCase()),
            'Pre-existing inactive user tab must NOT be closed'
        );
        assert.strictEqual(
            openUrisAfter.length,
            tabsBefore,
            `Expected no leaked preview tabs (before=${tabsBefore}, after=${openUrisAfter.length})`
        );
        const updated = await readWorkspaceFile(scenarioDir, 'user-tab.ts');
        assert.ok(!updated.includes('unused'), 'Expected imports to be organized');
    });

    test('runSourceAction executes command-backed CodeAction from CodeActionProvider', async () => {
        const customCmdId = 'reformatAndOrganize.e2eTestCustomOrganize';
        const executedUris: vscode.Uri[] = [];

        const cmdDisp = vscode.commands.registerCommand(customCmdId, (uri: vscode.Uri) => {
            executedUris.push(uri);
        });
        const providerDisp = vscode.languages.registerCodeActionsProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                provideCodeActions(document: vscode.TextDocument): vscode.CodeAction[] {
                    const action = new vscode.CodeAction(
                        'Test Organize Command',
                        vscode.CodeActionKind.SourceOrganizeImports
                    );
                    action.command = {
                        title: 'Test Organize Command',
                        command: customCmdId,
                        arguments: [document.uri],
                    };
                    return [action];
                },
            },
            { providedCodeActionKinds: [vscode.CodeActionKind.SourceOrganizeImports] }
        );

        try {
            const fileUri = await writeWorkspaceFile(scenarioDir, 'cmd-action.txt', 'hello\n');
            await updateExtensionConfig({ showDialog: false, include: '*.txt', organizeImportsTimeout: 5000 });

            await vscode.commands.executeCommand(COMMANDS.organizeImports, fileUri);

            assert.strictEqual(executedUris.length, 1, 'Expected command-backed CodeAction to be executed');
            assert.strictEqual(executedUris[0].fsPath.toLowerCase(), fileUri.fsPath.toLowerCase());
        } finally {
            providerDisp.dispose();
            cmdDisp.dispose();
        }
    });
});
