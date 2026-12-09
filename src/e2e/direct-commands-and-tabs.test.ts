import * as assert from 'node:assert/strict';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    COMMANDS,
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
    writeTsConfig,
    writeWorkspaceFile,
} from './helpers';

suite('E2E: Direct Commands, Multi-Selected Tabs & showMaskPrompt', () => {
    let scenarioDir: string;
    let sandbox: sinon.SinonSandbox;

    suiteSetup(async () => {
        await ensureExtensionActivated();
    });

    setup(async () => {
        sandbox = sinon.createSandbox();
        await closeAllEditors();
        await resetExtensionConfig();
        scenarioDir = await createScenarioDir('e2e-direct');
    });

    teardown(async () => {
        sandbox.restore();
        await resetExtensionConfig();
        await removeScenarioDir(scenarioDir);
    });

    test('multi-selected tabs: reformatAndOrganizeSelectedTabs processes ALL selected tabs and skips unselected tabs', async () => {
        await writeTsConfig(scenarioDir);
        await writeWorkspaceFile(scenarioDir, 'dep.ts', 'export const used = 1;\nexport const unused = 2;\n');
        const tab1 = await writeWorkspaceFile(
            scenarioDir,
            'tab1.ts',
            "import { unused, used } from './dep';\nexport   const   a=used;\n"
        );
        const tab2 = await writeWorkspaceFile(
            scenarioDir,
            'tab2.ts',
            "import { unused, used } from './dep';\nexport   const   b=used;\n"
        );
        const unselectedTab = await writeWorkspaceFile(
            scenarioDir,
            'tab3.ts',
            "import { unused, used } from './dep';\nexport   const   c=used;\n"
        );

        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tab1), { preview: false });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tab2), { preview: false });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(unselectedTab), { preview: false });

        // Simulate VS Code's `copyFilePath` writing multiple Ctrl+clicked tab paths to the clipboard.
        const origExecuteCommand = vscode.commands.executeCommand.bind(vscode.commands);
        sandbox.stub(vscode.commands, 'executeCommand').callsFake(async (cmd: string, ...args: unknown[]) => {
            if (cmd === 'copyFilePath') {
                await vscode.env.clipboard.writeText(`${tab1.fsPath}\n${tab2.fsPath}`);
                return undefined;
            }
            return origExecuteCommand(cmd, ...args);
        });

        const quickPickSpy = sandbox.spy(vscode.window, 'showQuickPick');
        const inputBoxSpy = sandbox.spy(vscode.window, 'showInputBox');

        const priorClipboard = await vscode.env.clipboard.readText();
        const originalClipboard = `user-clipboard-${Date.now()}`;
        try {
            await vscode.env.clipboard.writeText(originalClipboard);

            await updateExtensionConfig({
                showMaskPrompt: false,
                include: '*.ts',
                saveAfterEdit: true,
                organizeImportsTimeout: 20000,
            });

            await vscode.commands.executeCommand(COMMANDS.reformatAndOrganizeSelectedTabs, tab1);

            assert.strictEqual(quickPickSpy.callCount, 0, 'Direct Selected Tabs command must skip checkbox QuickPick');
            assert.strictEqual(inputBoxSpy.callCount, 0, 'showMaskPrompt: false must skip file mask prompt');

            const out1 = await readWorkspaceFile(scenarioDir, 'tab1.ts');
            const out2 = await readWorkspaceFile(scenarioDir, 'tab2.ts');
            const out3 = await readWorkspaceFile(scenarioDir, 'tab3.ts');

            assert.ok(!out1.includes('unused') && out1.includes('export const a = used;'), `tab1 not processed:\n${out1}`);
            assert.ok(!out2.includes('unused') && out2.includes('export const b = used;'), `tab2 not processed:\n${out2}`);
            assert.ok(out3.includes('unused') && out3.includes('export   const   c=used;'), `unselected tab3 was modified:\n${out3}`);
            assert.strictEqual(await vscode.env.clipboard.readText(), originalClipboard, 'Clipboard must be restored');
        } finally {
            try {
                await vscode.env.clipboard.writeText(priorClipboard);
            } catch {
                // Best-effort OS clipboard restoration.
            }
        }
    });

    test('multi-selected tabs: reformatCodeFromTab formats all Ctrl+clicked tabs and leaves unselected tab untouched', async () => {
        const { disposable } = registerDeterministicFormatter({ language: 'plaintext', scheme: 'file' });
        try {
            const tabA = await writeWorkspaceFile(scenarioDir, 'tabA.txt', '/*FORMAT*/\n');
            const tabB = await writeWorkspaceFile(scenarioDir, 'tabB.txt', '/*FORMAT*/\n');
            const tabC = await writeWorkspaceFile(scenarioDir, 'tabC.txt', '/*FORMAT*/\n');

            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tabA), { preview: false });
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tabB), { preview: false });
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tabC), { preview: false });

            const origExecuteCommand = vscode.commands.executeCommand.bind(vscode.commands);
            sandbox.stub(vscode.commands, 'executeCommand').callsFake(async (cmd: string, ...args: unknown[]) => {
                if (cmd === 'copyFilePath') {
                    await vscode.env.clipboard.writeText(`${tabA.fsPath}\n${tabB.fsPath}`);
                    return undefined;
                }
                return origExecuteCommand(cmd, ...args);
            });

            await updateExtensionConfig({ showDialog: false, include: '*.txt', saveAfterEdit: true });
            await vscode.commands.executeCommand(COMMANDS.reformatCodeFromTab, tabA);

            assert.ok((await readWorkspaceFile(scenarioDir, 'tabA.txt')).includes('/*FORMATTED:'));
            assert.ok((await readWorkspaceFile(scenarioDir, 'tabB.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'tabC.txt'), '/*FORMAT*/\n');
        } finally {
            disposable.dispose();
        }
    });

    test('direct Open Files commands skip QuickPick, honor showMaskPrompt (including Esc cancel), and process only open tabs', async () => {
        const { disposable } = registerDeterministicFormatter([
            { language: 'plaintext', scheme: 'file' },
            { language: 'log', scheme: 'file' },
        ]);
        try {
            const openTxt = await writeWorkspaceFile(scenarioDir, 'open.txt', '/*FORMAT*/\n');
            const openLog = await writeWorkspaceFile(scenarioDir, 'open.log', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'closed.txt', '/*FORMAT*/\n');

            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(openTxt), { preview: false });
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(openLog), { preview: false });

            const quickPickSpy = sandbox.spy(vscode.window, 'showQuickPick');
            const inputStub = sandbox.stub(vscode.window, 'showInputBox');

            // 1. showMaskPrompt: true + user presses Esc (undefined) -> aborts without touching files
            inputStub.resolves(undefined);
            await updateExtensionConfig({ showMaskPrompt: true, saveAfterEdit: true });
            await vscode.commands.executeCommand(COMMANDS.reformatOpenFiles);

            assert.strictEqual(quickPickSpy.callCount, 0, 'Direct Open Files must never show QuickPick');
            assert.strictEqual(inputStub.callCount, 1, 'showMaskPrompt: true must prompt for file mask');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'open.txt'), '/*FORMAT*/\n');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'open.log'), '/*FORMAT*/\n');

            // 2. showMaskPrompt: true + user enters '*.txt' -> formats only open.txt
            inputStub.resetHistory();
            inputStub.resolves('*.txt');
            await vscode.commands.executeCommand(COMMANDS.reformatOpenFiles);

            assert.strictEqual(quickPickSpy.callCount, 0);
            assert.strictEqual(inputStub.callCount, 1);
            assert.ok((await readWorkspaceFile(scenarioDir, 'open.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'open.log'), '/*FORMAT*/\n');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'closed.txt'), '/*FORMAT*/\n');

            // 3. showMaskPrompt: false -> skips BOTH QuickPick and InputBox and uses include setting
            inputStub.resetHistory();
            await updateExtensionConfig({ showMaskPrompt: false, include: '*.log', saveAfterEdit: true });

            await vscode.commands.executeCommand(COMMANDS.reformatOpenFiles);

            assert.strictEqual(quickPickSpy.callCount, 0);
            assert.strictEqual(inputStub.callCount, 0, 'showMaskPrompt: false must skip InputBox');
            assert.ok((await readWorkspaceFile(scenarioDir, 'open.log')).includes('/*FORMATTED:'));
        } finally {
            disposable.dispose();
        }
    });

    test('direct Git commands (Changed / Staged / Non-Staged) run immediately without QuickPick', async () => {
        const { disposable } = registerDeterministicFormatter({ language: 'plaintext', scheme: 'file' });
        try {
            await initGitRepo(scenarioDir);
            const repoUri = vscode.Uri.file(scenarioDir);
            await writeWorkspaceFile(scenarioDir, 'clean.txt', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/\n');
            await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/\n');
            execGitSync(scenarioDir, ['add', '.']);
            execGitSync(scenarioDir, ['commit', '-m', 'init']);

            await writeWorkspaceFile(scenarioDir, 'staged.txt', '/*FORMAT*/ // staged\n');
            execGitSync(scenarioDir, ['add', 'staged.txt']);
            await writeWorkspaceFile(scenarioDir, 'unstaged.txt', '/*FORMAT*/ // unstaged\n');

            const quickPickSpy = sandbox.spy(vscode.window, 'showQuickPick');
            const inputBoxSpy = sandbox.spy(vscode.window, 'showInputBox');
            await updateExtensionConfig({
                showMaskPrompt: false,
                include: '*.txt',
                saveAfterEdit: true,
            });

            // 1. Direct Staged Files -> only staged.txt is formatted
            await vscode.commands.executeCommand(COMMANDS.reformatStagedFiles, repoUri);
            assert.strictEqual(quickPickSpy.callCount, 0);
            assert.strictEqual(inputBoxSpy.callCount, 0);
            assert.ok((await readWorkspaceFile(scenarioDir, 'staged.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'unstaged.txt'), '/*FORMAT*/ // unstaged\n');
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean.txt'), '/*FORMAT*/\n');

            // 2. Direct Non-Staged Files -> unstaged.txt is formatted, clean.txt untouched
            await vscode.commands.executeCommand(COMMANDS.reformatNonStagedFiles, repoUri);
            assert.strictEqual(quickPickSpy.callCount, 0);
            assert.ok((await readWorkspaceFile(scenarioDir, 'unstaged.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean.txt'), '/*FORMAT*/\n');

            // 3. Direct Changed Files -> untracked.txt is formatted, clean.txt untouched
            await writeWorkspaceFile(scenarioDir, 'untracked.txt', '/*FORMAT*/ // untracked\n');
            await vscode.commands.executeCommand(COMMANDS.reformatChangedFiles, repoUri);
            assert.strictEqual(quickPickSpy.callCount, 0);
            assert.ok((await readWorkspaceFile(scenarioDir, 'untracked.txt')).includes('/*FORMATTED:'));
            assert.strictEqual(await readWorkspaceFile(scenarioDir, 'clean.txt'), '/*FORMAT*/\n');
        } finally {
            disposable.dispose();
        }
    });
});
