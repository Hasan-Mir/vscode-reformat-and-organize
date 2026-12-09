import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    COMMANDS,
    closeAllEditors,
    createScenarioDir,
    ensureExtensionActivated,
    readWorkspaceFile,
    removeScenarioDir,
    resetExtensionConfig,
    updateExtensionConfig,
    writeWorkspaceFile,
} from './helpers';

suite('E2E: Transactional Safety, Rollback & Zero-Corruption Invariants', () => {
    let scenarioDir: string;
    let sandbox: sinon.SinonSandbox;

    suiteSetup(async () => {
        await ensureExtensionActivated();
    });

    setup(async () => {
        sandbox = sinon.createSandbox();
        await closeAllEditors();
        await resetExtensionConfig();
        scenarioDir = await createScenarioDir('e2e-tx');
    });

    teardown(async () => {
        sandbox.restore();
        await resetExtensionConfig();
        await removeScenarioDir(scenarioDir);
    });

    test('partial-step failure (organize succeeds, formatting applyEdit fails) rolls back file completely', async () => {
        const original = '/*ORGANIZE*/\n/*FORMAT*/\n';
        const fileUri = await writeWorkspaceFile(scenarioDir, 'partial-fail.txt', original);

        const codeActionDisp = vscode.languages.registerCodeActionsProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                provideCodeActions(document: vscode.TextDocument): vscode.CodeAction[] {
                    const action = new vscode.CodeAction(
                        'Organize Test',
                        vscode.CodeActionKind.SourceOrganizeImports
                    );
                    const edit = new vscode.WorkspaceEdit();
                    edit.replace(
                        document.uri,
                        new vscode.Range(0, 0, 0, '/*ORGANIZE*/'.length),
                        '/*ORGANIZED*/'
                    );
                    action.edit = edit;
                    return [action];
                },
            },
            { providedCodeActionKinds: [vscode.CodeActionKind.SourceOrganizeImports] }
        );

        const formatterDisp = vscode.languages.registerDocumentFormattingEditProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                provideDocumentFormattingEdits(): vscode.TextEdit[] {
                    return [
                        vscode.TextEdit.replace(
                            new vscode.Range(1, 0, 1, '/*FORMAT*/'.length),
                            '/*FORMATTED*/'
                        ),
                    ];
                },
            }
        );

        // Allow organizeImports's applyEdit to succeed, then fail formatDocument's applyEdit.
        const origApplyEdit = vscode.workspace.applyEdit.bind(vscode.workspace);
        let applyCall = 0;
        sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit, metadata) => {
            applyCall++;
            if (applyCall === 2) {
                return false;
            }
            return origApplyEdit(edit, metadata);
        });

        try {
            await updateExtensionConfig({
                showDialog: false,
                include: '*.txt',
                organizeImportsDuringFormat: true,
                saveAfterEdit: true,
                organizeImportsTimeout: 5000,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

            assert.ok(applyCall >= 2, `Expected organize + failed format applyEdit calls, got ${applyCall}`);

            // Disk content must remain 100% untouched.
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'partial-fail.txt'), original);

            // In-memory document must also be rolled back cleanly (no half-processed state).
            const doc = await vscode.workspace.openTextDocument(fileUri);
            assert.strictEqual(doc.getText(), original, 'In-memory text must be rolled back');
            assert.strictEqual(doc.isDirty, false, 'Clean file must not remain dirty after rollback');
        } finally {
            formatterDisp.dispose();
            codeActionDisp.dispose();
        }
    });

    test('pre-existing dirty document is never silently saved and preserves exact WIP edits on failure', async () => {
        const diskOriginal = 'disk-version\n';
        const userWip = '/*ORGANIZE*/\nuser-unsaved-wip-line\n';
        const fileUri = await writeWorkspaceFile(scenarioDir, 'dirty-wip.txt', diskOriginal);

        // Open the file and inject unsaved user edits without saving.
        const doc = await vscode.workspace.openTextDocument(fileUri);
        await vscode.window.showTextDocument(doc, { preview: false });
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
            fileUri,
            new vscode.Range(0, 0, doc.lineCount, 0),
            userWip
        );
        await vscode.workspace.applyEdit(edit);
        assert.strictEqual(doc.isDirty, true);

        const codeActionDisp = vscode.languages.registerCodeActionsProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                provideCodeActions(document: vscode.TextDocument): vscode.CodeAction[] {
                    const action = new vscode.CodeAction(
                        'Organize Test',
                        vscode.CodeActionKind.SourceOrganizeImports
                    );
                    const we = new vscode.WorkspaceEdit();
                    we.replace(
                        document.uri,
                        new vscode.Range(0, 0, 0, '/*ORGANIZE*/'.length),
                        '/*ORGANIZED*/'
                    );
                    action.edit = we;
                    return [action];
                },
            },
            { providedCodeActionKinds: [vscode.CodeActionKind.SourceOrganizeImports] }
        );

        const formatterDisp = vscode.languages.registerDocumentFormattingEditProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                provideDocumentFormattingEdits(): vscode.TextEdit[] {
                    return [
                        vscode.TextEdit.replace(
                            new vscode.Range(1, 0, 1, 'user-unsaved-wip-line'.length),
                            'formatted-line'
                        ),
                    ];
                },
            }
        );

        // Allow organizeImports's applyEdit to succeed, then fail formatDocument's applyEdit.
        const origApplyEdit = vscode.workspace.applyEdit.bind(vscode.workspace);
        let applyCall = 0;
        sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit, metadata) => {
            applyCall++;
            if (applyCall === 2) {
                return false;
            }
            return origApplyEdit(edit, metadata);
        });

        try {
            await updateExtensionConfig({
                showDialog: false,
                include: '*.txt',
                organizeImportsDuringFormat: true,
                saveAfterEdit: true,
                organizeImportsTimeout: 5000,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

            assert.strictEqual(
                applyCall,
                3,
                `Expected organize, failed format, and snapshot rollback applyEdit calls, got ${applyCall}`
            );

            // Disk must NOT be overwritten with user's WIP edits.
            assert.strictEqual(
                await readWorkspaceFile(scenarioDir, 'dirty-wip.txt'),
                diskOriginal,
                'Pre-existing dirty document must never be auto-saved to disk'
            );
            // User's exact WIP text must be restored in memory (never lost or reverted to disk).
            assert.strictEqual(
                doc.getText(),
                userWip,
                'User pre-existing unsaved WIP edits must be restored verbatim after rollback'
            );
            assert.strictEqual(doc.isDirty, true);
        } finally {
            formatterDisp.dispose();
            codeActionDisp.dispose();
        }
    });

    test('read-only file on disk is skipped cleanly without mutating or leaving dirty buffer', async function () {
        const original = '/*FORMAT*/\n';
        const fileUri = await writeWorkspaceFile(scenarioDir, 'readonly.txt', original);
        await fs.chmod(fileUri.fsPath, 0o444);

        try {
            // Skip if running as root/privileged user where chmod 0o444 is still writable.
            let isWritable = false;
            try {
                await fs.access(fileUri.fsPath, fs.constants.W_OK);
                isWritable = true;
            } catch {
                isWritable = false;
            }
            if (isWritable) {
                this.skip();
                return;
            }

            const formatterDisp = vscode.languages.registerDocumentFormattingEditProvider(
                { language: 'plaintext', scheme: 'file' },
                {
                    provideDocumentFormattingEdits(document: vscode.TextDocument): vscode.TextEdit[] {
                        const last = document.lineAt(Math.max(0, document.lineCount - 1));
                        return [
                            vscode.TextEdit.replace(
                                new vscode.Range(0, 0, last.range.end.line, last.range.end.character),
                                '/*FORMATTED*/\n'
                            ),
                        ];
                    },
                }
            );

            try {
                await updateExtensionConfig({
                    showDialog: false,
                    include: '*.txt',
                    saveAfterEdit: true,
                });

                await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

                assert.strictEqual(await readWorkspaceFile(scenarioDir, 'readonly.txt'), original);
                const loaded = vscode.workspace.textDocuments.find(
                    d => d.uri.fsPath.toLowerCase() === fileUri.fsPath.toLowerCase()
                );
                assert.ok(!loaded?.isDirty, 'Read-only file must not leave a dirty buffer in memory');
            } finally {
                formatterDisp.dispose();
            }
        } finally {
            await fs.chmod(fileUri.fsPath, 0o644).catch(() => {});
        }
    });

    test('concurrent overlapping command invocation is rejected cleanly by single-flight guard', async () => {
        const fileUri = await writeWorkspaceFile(scenarioDir, 'lock.txt', 'hello\n');
        let releaseFormatter!: () => void;
        let formatterEntered!: () => void;
        const enteredPromise = new Promise<void>(r => {
            formatterEntered = r;
        });
        const gatePromise = new Promise<void>(r => {
            releaseFormatter = r;
        });

        const formatterDisp = vscode.languages.registerDocumentFormattingEditProvider(
            { language: 'plaintext', scheme: 'file' },
            {
                async provideDocumentFormattingEdits(
                    document: vscode.TextDocument
                ): Promise<vscode.TextEdit[]> {
                    formatterEntered();
                    await gatePromise;
                    const last = document.lineAt(Math.max(0, document.lineCount - 1));
                    return [
                        vscode.TextEdit.replace(
                            new vscode.Range(0, 0, last.range.end.line, last.range.end.character),
                            'formatted-once\n'
                        ),
                    ];
                },
            }
        );

        const infoSpy = sandbox.spy(vscode.window, 'showInformationMessage');

        let firstRun: Promise<unknown> | undefined;
        try {
            await updateExtensionConfig({ showDialog: false, include: '*.txt', saveAfterEdit: true });

            firstRun = Promise.resolve(
                vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri)
            );
            await enteredPromise;

            // Trigger a second overlapping run while the first is still active.
            await vscode.commands.executeCommand(COMMANDS.reformatCode, fileUri);

            assert.ok(
                infoSpy.getCalls().some(c => String(c.args[0]).includes('already running')),
                'Expected single-flight lock notice for overlapping invocation'
            );

            releaseFormatter();
            await firstRun;
            firstRun = undefined;

            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'lock.txt'), 'formatted-once\n');
        } finally {
            releaseFormatter();
            await firstRun?.catch(() => {});
            formatterDisp.dispose();
        }
    });
});
