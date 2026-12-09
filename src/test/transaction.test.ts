import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { CrashJournal, FileTxState, TxDocument, runFileTransaction } from '../core/transaction';

class MockTxDocument implements TxDocument {
    public isDirty: boolean;
    public version: number;
    public text: string;
    public diskText: string;
    public saveCalls = 0;
    public revertCalls = 0;
    public saveResult = true;
    public revertResult = true;

    constructor(
        public readonly fsPath: string,
        initialText: string,
        opts?: { isDirty?: boolean; diskText?: string; version?: number }
    ) {
        this.text = initialText;
        this.diskText = opts?.diskText ?? initialText;
        this.isDirty = opts?.isDirty ?? false;
        this.version = opts?.version ?? 1;
    }

    getText(): string {
        return this.text;
    }

    mutateOwn(newText: string, tx: FileTxState): void {
        this.text = newText;
        this.version++;
        this.isDirty = true;
        tx.ownMutationOccurred = true;
        tx.expectedVersion = this.version;
    }

    mutateExternal(newText: string): void {
        this.text = newText;
        this.version++;
        this.isDirty = true;
    }

    async applySnapshot(snapshot: string): Promise<boolean> {
        this.text = snapshot;
        this.version++;
        return true;
    }

    async revertToDisk(): Promise<boolean> {
        this.revertCalls++;
        if (!this.revertResult) return false;
        this.text = this.diskText;
        this.version++;
        this.isDirty = false;
        return true;
    }

    async save(): Promise<boolean> {
        this.saveCalls++;
        if (!this.saveResult) return false;
        this.diskText = this.text;
        this.isDirty = false;
        return true;
    }
}

test('runFileTransaction: commits clean file after organize + format + save', async () => {
    const doc = new MockTxDocument('/tmp/a.ts', 'import unused;\nconst x=1;\n');
    const outcome = await runFileTransaction(doc, {
        organize: true,
        format: true,
        saveAfterEdit: true,
        isCancelled: () => false,
        runOrganize: async tx => {
            doc.mutateOwn('const x=1;\n', tx);
            return undefined;
        },
        runFormat: async tx => {
            doc.mutateOwn('const x = 1;\n', tx);
        },
    });

    assert.equal(outcome, 'committed');
    assert.equal(doc.text, 'const x = 1;\n');
    assert.equal(doc.diskText, 'const x = 1;\n');
    assert.equal(doc.isDirty, false);
    assert.equal(doc.saveCalls, 1);
});

test('runFileTransaction: rolls back clean file when format throws after organize succeeded', async () => {
    const original = 'import unused;\nconst x=1;\n';
    const doc = new MockTxDocument('/tmp/b.ts', original);
    let cleanupCalled = false;

    await assert.rejects(
        () =>
            runFileTransaction(doc, {
                organize: true,
                format: true,
                saveAfterEdit: true,
                isCancelled: () => false,
                runOrganize: async tx => {
                    doc.mutateOwn('const x=1;\n', tx);
                    return async () => {
                        cleanupCalled = true;
                    };
                },
                runFormat: async () => {
                    throw new Error('Formatter crashed');
                },
            }),
        /Formatter crashed/
    );

    assert.equal(doc.text, original);
    assert.equal(doc.diskText, original);
    assert.equal(doc.isDirty, false);
    assert.equal(doc.saveCalls, 0);
    assert.equal(doc.revertCalls, 1);
    assert.equal(cleanupCalled, true);
});

test('runFileTransaction: mid-file cancellation rolls back organize edits and never saves', async () => {
    const original = 'import unused;\nconst x=1;\n';
    const doc = new MockTxDocument('/tmp/c.ts', original);
    let cancelled = false;
    let formatCalled = false;

    const outcome = await runFileTransaction(doc, {
        organize: true,
        format: true,
        saveAfterEdit: true,
        isCancelled: () => cancelled,
        runOrganize: async tx => {
            doc.mutateOwn('const x=1;\n', tx);
            cancelled = true;
            return undefined;
        },
        runFormat: async () => {
            formatCalled = true;
        },
    });

    assert.equal(outcome, 'cancelled');
    assert.equal(formatCalled, false);
    assert.equal(doc.text, original);
    assert.equal(doc.diskText, original);
    assert.equal(doc.isDirty, false);
    assert.equal(doc.saveCalls, 0);
});

test('runFileTransaction: pre-existing dirty doc is never auto-saved and rolls back to exact WIP text on failure', async () => {
    const diskOriginal = 'export const old = 1;\n';
    const userWip = 'export const wip=2; // unsaved user edit\n';
    const doc = new MockTxDocument('/tmp/dirty.ts', userWip, {
        isDirty: true,
        diskText: diskOriginal,
    });

    // 1. Successful format on pre-existing dirty doc: updates in memory, does NOT save to disk.
    const outcome = await runFileTransaction(doc, {
        organize: false,
        format: true,
        saveAfterEdit: true,
        isCancelled: () => false,
        runOrganize: async () => undefined,
        runFormat: async tx => {
            doc.mutateOwn('export const wip = 2; // unsaved user edit\n', tx);
        },
    });

    assert.equal(outcome, 'committed');
    assert.equal(doc.saveCalls, 0, 'Pre-existing dirty doc must never be auto-saved');
    assert.equal(doc.diskText, diskOriginal);
    assert.equal(doc.isDirty, true);

    // 2. Failure mid-transaction on pre-existing dirty doc: restores exact WIP text, never reverts to disk.
    const doc2 = new MockTxDocument('/tmp/dirty2.ts', userWip, {
        isDirty: true,
        diskText: diskOriginal,
    });

    await assert.rejects(
        () =>
            runFileTransaction(doc2, {
                organize: true,
                format: true,
                saveAfterEdit: true,
                isCancelled: () => false,
                runOrganize: async tx => {
                    doc2.mutateOwn('export const wip=2;\n', tx);
                    return undefined;
                },
                runFormat: async () => {
                    throw new Error('Formatter failed');
                },
            }),
        /Formatter failed/
    );

    assert.equal(doc2.text, userWip, 'User WIP edits must be restored verbatim');
    assert.equal(doc2.revertCalls, 0, 'Must never call revertToDisk on pre-existing dirty doc');
    assert.equal(doc2.isDirty, true);
    assert.equal(doc2.saveCalls, 0);
});

test('runFileTransaction: concurrent external edit aborts without saving or clobbering user keystrokes', async () => {
    const doc = new MockTxDocument('/tmp/race.ts', 'const a=1;\n');
    const userTyped = 'const a=1;\nconst userNewLine = 99;\n';

    await assert.rejects(
        () =>
            runFileTransaction(doc, {
                organize: true,
                format: false,
                saveAfterEdit: true,
                isCancelled: () => false,
                runOrganize: async tx => {
                    doc.mutateOwn('const a = 1;\n', tx);
                    // User types concurrently right after organize finishes.
                    doc.mutateExternal(userTyped);
                    return undefined;
                },
                runFormat: async () => {},
            }),
        /modified concurrently/
    );

    assert.equal(doc.text, userTyped, 'User concurrent keystrokes must NOT be overwritten by rollback');
    assert.equal(doc.saveCalls, 0);
});

test('runFileTransaction: rolls back when doc.save() returns false', async () => {
    const original = 'const x=1;\n';
    const doc = new MockTxDocument('/tmp/ro.ts', original);
    doc.saveResult = false;

    await assert.rejects(
        () =>
            runFileTransaction(doc, {
                organize: false,
                format: true,
                saveAfterEdit: true,
                isCancelled: () => false,
                runOrganize: async () => undefined,
                runFormat: async tx => {
                    doc.mutateOwn('const x = 1;\n', tx);
                },
            }),
        /Failed to save document/
    );

    assert.equal(doc.text, original);
    assert.equal(doc.isDirty, false);
    assert.equal(doc.revertCalls, 1);
});

test('CrashJournal: durable backup survives simulated mid-save truncation and restores exact raw bytes (incl. UTF-8 BOM)', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-test-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const targetFile = path.join(tmpRoot, 'important.ts');
        // Include UTF-8 BOM + CRLF to prove byte-for-byte preservation.
        const originalBytes = Buffer.from('\uFEFFexport const important = 123;\r\n', 'utf8');
        await fs.writeFile(targetFile, originalBytes);

        const journal = new CrashJournal(storageDir);
        const entry = await journal.beginBackup(targetFile);

        // Simulate power loss / crash right after VS Code truncates the file to 0 bytes!
        await fs.writeFile(targetFile, Buffer.alloc(0));
        assert.equal((await fs.stat(targetFile)).size, 0);

        // On next startup, CrashJournal detects the pending backup and restores exact bytes.
        const pending = await journal.listPendingBackups();
        assert.equal(pending.length, 1);
        assert.equal(pending[0].targetPath, targetFile);
        assert.equal(pending[0].id, entry.id);

        await journal.restoreBackup(pending[0]);

        const restoredBytes = await fs.readFile(targetFile);
        assert.deepEqual(restoredBytes, originalBytes);
        assert.equal((await journal.listPendingBackups()).length, 0);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('CrashJournal: successful save removes pending backup cleanly', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-ok-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const targetFile = path.join(tmpRoot, 'ok.ts');
        await fs.writeFile(targetFile, 'const x=1;\n', 'utf8');

        const journal = new CrashJournal(storageDir);
        const doc = new MockTxDocument(targetFile, 'const x=1;\n');

        const outcome = await runFileTransaction(doc, {
            organize: false,
            format: true,
            saveAfterEdit: true,
            journal,
            isCancelled: () => false,
            runOrganize: async () => undefined,
            runFormat: async tx => {
                doc.mutateOwn('const x = 1;\n', tx);
            },
        });

        assert.equal(outcome, 'committed');
        assert.equal((await journal.listPendingBackups()).length, 0);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('runFileTransaction + CrashJournal: restores disk via SHA-256 when save corrupts file with same byte size', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-corrupt-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const targetFile = path.join(tmpRoot, 'same-size.ts');
        const original = 'export const a = 1;\n';
        const corruptedSameSize = 'CORRUPTED_PARTIAL!!\n';
        assert.equal(Buffer.byteLength(original), Buffer.byteLength(corruptedSameSize));
        await fs.writeFile(targetFile, original, 'utf8');
        if (process.platform !== 'win32') {
            await fs.chmod(targetFile, 0o755);
        }

        const journal = new CrashJournal(storageDir);
        const doc = new MockTxDocument(targetFile, original);
        doc.save = async () => {
            doc.saveCalls++;
            // Simulate partial/corrupted disk write of identical length before save fails!
            await fs.writeFile(targetFile, corruptedSameSize, 'utf8');
            return false;
        };

        await assert.rejects(
            () =>
                runFileTransaction(doc, {
                    organize: false,
                    format: true,
                    saveAfterEdit: true,
                    journal,
                    isCancelled: () => false,
                    runOrganize: async () => undefined,
                    runFormat: async tx => {
                        doc.mutateOwn('export const a = 1; // formatted\n', tx);
                    },
                }),
            /Failed to save document/
        );

        assert.equal(await fs.readFile(targetFile, 'utf8'), original);
        if (process.platform !== 'win32') {
            const st = await fs.stat(targetFile);
            assert.equal(st.mode & 0o777, 0o755, 'POSIX executable mode must be preserved on restore');
        }
        assert.equal((await journal.listPendingBackups()).length, 0);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('rollbackTxDocument: does not overwrite concurrent edit that arrives during revertToDisk()', async () => {
    const doc = new MockTxDocument('/tmp/toctou.ts', 'const x=1;\n');
    const userTypedDuringRevert = 'const x=1;\nconst userTyped = true;\n';
    doc.revertToDisk = async () => {
        doc.revertCalls++;
        doc.mutateExternal(userTypedDuringRevert);
        return false;
    };

    await assert.rejects(
        () =>
            runFileTransaction(doc, {
                organize: true,
                format: true,
                saveAfterEdit: true,
                isCancelled: () => false,
                runOrganize: async tx => {
                    doc.mutateOwn('const x = 1;\n', tx);
                    return undefined;
                },
                runFormat: async () => {
                    throw new Error('Formatter error');
                },
            }),
        /rollback failed: Document was modified concurrently/
    );

    assert.equal(doc.text, userTypedDuringRevert, 'Concurrent keystrokes during revert must be preserved');
});

test('runFileTransaction: post-beginBackup concurrent edit or cancel skips save and cleans up backup', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-toctou-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const targetFile = path.join(tmpRoot, 'race.ts');
        await fs.writeFile(targetFile, 'const x=1;\n', 'utf8');

        // Case 1: concurrent edit during beginBackup
        const journal1 = new CrashJournal(storageDir);
        const doc1 = new MockTxDocument(targetFile, 'const x=1;\n');
        const origBegin1 = journal1.beginBackup.bind(journal1);
        journal1.beginBackup = async tp => {
            const entry = await origBegin1(tp);
            doc1.mutateExternal('const x=1;\nconst concurrent = 1;\n');
            return entry;
        };

        await assert.rejects(
            () =>
                runFileTransaction(doc1, {
                    organize: false,
                    format: true,
                    saveAfterEdit: true,
                    journal: journal1,
                    isCancelled: () => false,
                    runOrganize: async () => undefined,
                    runFormat: async tx => {
                        doc1.mutateOwn('const x = 1;\n', tx);
                    },
                }),
            /modified concurrently/
        );
        assert.equal(doc1.saveCalls, 0);
        assert.equal((await journal1.listPendingBackups()).length, 0);

        // Case 2: cancel during beginBackup
        const journal2 = new CrashJournal(storageDir);
        const doc2 = new MockTxDocument(targetFile, 'const x=1;\n');
        let cancelled = false;
        const origBegin2 = journal2.beginBackup.bind(journal2);
        journal2.beginBackup = async tp => {
            const entry = await origBegin2(tp);
            cancelled = true;
            return entry;
        };

        const outcome = await runFileTransaction(doc2, {
            organize: false,
            format: true,
            saveAfterEdit: true,
            journal: journal2,
            isCancelled: () => cancelled,
            runOrganize: async () => undefined,
            runFormat: async tx => {
                doc2.mutateOwn('const x = 1;\n', tx);
            },
        });
        assert.equal(outcome, 'cancelled');
        assert.equal(doc2.saveCalls, 0);
        assert.equal(doc2.text, 'const x=1;\n');
        assert.equal((await journal2.listPendingBackups()).length, 0);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('CrashJournal: listPendingBackups rejects metadata pointing outside backupDir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-contain-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const outsideFile = path.join(tmpRoot, 'outside.bak');
        await fs.writeFile(outsideFile, 'secret', 'utf8');

        const backupDir = path.join(storageDir, 'pending-backups');
        await fs.mkdir(backupDir, { recursive: true });
        await fs.writeFile(
            path.join(backupDir, 'evil.json'),
            JSON.stringify({
                id: 'evil',
                targetPath: path.join(tmpRoot, 'target.ts'),
                backupPath: outsideFile,
                metaPath: path.join(backupDir, 'evil.json'),
                originalSize: 6,
                createdAt: Date.now(),
            }),
            'utf8'
        );

        const journal = new CrashJournal(storageDir);
        assert.deepEqual(await journal.listPendingBackups(), []);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('runFileTransaction: if restoreBackup fails after disk corruption, keeps backup and avoids revertToDisk', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reformat-wal-diskfail-'));
    try {
        const storageDir = path.join(tmpRoot, 'storage');
        const targetFile = path.join(tmpRoot, 'fail-restore.ts');
        const original = 'const ok = 1;\n';
        await fs.writeFile(targetFile, original, 'utf8');

        const journal = new CrashJournal(storageDir);
        const doc = new MockTxDocument(targetFile, original);
        doc.save = async () => {
            await fs.writeFile(targetFile, '', 'utf8'); // 0-byte truncation
            return false;
        };
        journal.restoreBackup = async () => {
            throw new Error('Disk read-only');
        };

        await assert.rejects(
            () =>
                runFileTransaction(doc, {
                    organize: false,
                    format: true,
                    saveAfterEdit: true,
                    journal,
                    isCancelled: () => false,
                    runOrganize: async () => undefined,
                    runFormat: async tx => {
                        doc.mutateOwn('const ok = 2;\n', tx);
                    },
                }),
            /Failed to save document/
        );

        assert.equal(doc.revertCalls, 0, 'Must NOT revertToDisk when disk is known corrupted');
        assert.equal(doc.text, original, 'In-memory snapshot must be restored via applySnapshot');
        assert.equal(doc.isDirty, true);
        assert.equal((await journal.listPendingBackups()).length, 1, 'Pending backup must remain on disk');
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});
