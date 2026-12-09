import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface TxDocument {
    readonly fsPath: string;
    readonly isDirty: boolean;
    readonly version: number;
    getText(): string;
    applySnapshot(text: string): Promise<boolean>;
    revertToDisk(): Promise<boolean>;
    save(): Promise<boolean>;
}

export interface FileTxState {
    expectedVersion: number;
    ownMutationOccurred: boolean;
    externalMutationDetected: boolean;
}

export interface FileTxOptions {
    organize: boolean;
    format: boolean;
    saveAfterEdit: boolean;
    isCancelled: () => boolean;
    runOrganize: (tx: FileTxState) => Promise<(() => Promise<void>) | undefined>;
    runFormat: (tx: FileTxState) => Promise<void>;
    journal?: CrashJournal;
}

export type FileTxOutcome = 'committed' | 'cancelled';

export interface PendingBackupEntry {
    id: string;
    targetPath: string;
    backupPath: string;
    metaPath: string;
    originalSize: number;
    originalSha256?: string;
    originalMode?: number;
    createdAt: number;
}

/**
 * Durable write-ahead backup journal for crash / power-loss recovery.
 *
 * VS Code's `TextDocument.save()` truncates workspace files in place without
 * atomic rename or `fsync` (microsoft/vscode#98063). Before calling `doc.save()`,
 * this journal durably persists the exact raw original bytes of the target file
 * using temp-file + `fsync` + atomic `rename`, and removes the backup only after
 * `doc.save()` succeeds. If VS Code crashes or power fails mid-save, the original
 * bytes remain intact on disk and can be recovered on next activation.
 */
export class CrashJournal {
    private readonly backupDir: string;

    constructor(storageDir: string) {
        this.backupDir = path.join(storageDir, 'pending-backups');
    }

    /** Atomically write `data` to `destPath` using temp file + fsync + rename. */
    private async writeFileDurable(
        destPath: string,
        data: Buffer | string,
        mode = 0o600
    ): Promise<void> {
        const dir = path.dirname(destPath);
        await fs.mkdir(dir, { recursive: true });
        const tmpPath = `${destPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const handle = await fs.open(tmpPath, 'w', mode);
        try {
            await handle.writeFile(data);
            await handle.sync();
        } catch (err) {
            await handle.close().catch(() => {});
            await fs.unlink(tmpPath).catch(() => {});
            throw err;
        }
        await handle.close();
        try {
            // Explicitly apply mode in case process umask masked bits on POSIX.
            if (process.platform !== 'win32') {
                await fs.chmod(tmpPath, mode).catch(() => {});
            }
            await fs.rename(tmpPath, destPath);
        } catch (err) {
            await fs.unlink(tmpPath).catch(() => {});
            throw err;
        }
    }

    /** Capture raw original bytes of `targetPath` durably before saving. */
    async beginBackup(targetPath: string): Promise<PendingBackupEntry> {
        const [rawBytes, st] = await Promise.all([fs.readFile(targetPath), fs.stat(targetPath)]);
        const id = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
        const backupPath = path.join(this.backupDir, `${id}.bak`);
        const metaPath = path.join(this.backupDir, `${id}.json`);
        const originalSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');

        await this.writeFileDurable(backupPath, rawBytes, 0o600);
        const entry: PendingBackupEntry = {
            id,
            targetPath,
            backupPath,
            metaPath,
            originalSize: rawBytes.byteLength,
            originalSha256,
            originalMode: st.mode & 0o777,
            createdAt: Date.now(),
        };
        try {
            await this.writeFileDurable(metaPath, JSON.stringify(entry, null, 2), 0o600);
        } catch (err) {
            await fs.unlink(backupPath).catch(() => {});
            throw err;
        }
        return entry;
    }

    /** Remove a journal entry after `doc.save()` has succeeded cleanly. */
    async commitBackup(entry: PendingBackupEntry): Promise<void> {
        await fs.unlink(entry.metaPath).catch(() => {});
        await fs.unlink(entry.backupPath).catch(() => {});
    }

    /** Verify whether `targetPath` on disk still matches the backed-up bytes exactly. */
    async matchesBackup(entry: PendingBackupEntry): Promise<boolean> {
        let currentBytes: Buffer;
        try {
            currentBytes = await fs.readFile(entry.targetPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return false;
            }
            throw err;
        }
        if (currentBytes.byteLength !== entry.originalSize) {
            return false;
        }
        if (entry.originalSha256) {
            const currentHash = crypto.createHash('sha256').update(currentBytes).digest('hex');
            return currentHash === entry.originalSha256;
        }
        const backupBytes = await fs.readFile(entry.backupPath);
        return currentBytes.equals(backupBytes);
    }

    /** List any uncommitted backup entries left behind by a crash or power loss. */
    async listPendingBackups(): Promise<PendingBackupEntry[]> {
        let names: string[];
        try {
            names = await fs.readdir(this.backupDir);
        } catch {
            return [];
        }

        const pending: PendingBackupEntry[] = [];
        for (const name of names) {
            if (!name.endsWith('.json')) continue;
            const metaPath = path.join(this.backupDir, name);
            try {
                const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8')) as PendingBackupEntry;
                if (
                    parsed &&
                    typeof parsed.targetPath === 'string' &&
                    typeof parsed.backupPath === 'string' &&
                    path.dirname(path.resolve(parsed.backupPath)) === path.resolve(this.backupDir)
                ) {
                    await fs.access(parsed.backupPath);
                    pending.push({ ...parsed, metaPath });
                }
            } catch {
                // Corrupt or orphaned metadata — skip safely.
            }
        }
        return pending.sort((a, b) => a.createdAt - b.createdAt);
    }

    /** Restore the exact raw original bytes and POSIX mode of a pending backup atomically. */
    async restoreBackup(entry: PendingBackupEntry): Promise<void> {
        const rawBytes = await fs.readFile(entry.backupPath);
        let resolvedTarget = entry.targetPath;
        let targetMode = entry.originalMode;
        try {
            resolvedTarget = await fs.realpath(entry.targetPath);
            if (targetMode === undefined) {
                targetMode = (await fs.stat(resolvedTarget)).mode & 0o777;
            }
        } catch {
            // Target may have been deleted; restore to original path.
        }
        await this.writeFileDurable(resolvedTarget, rawBytes, targetMode ?? 0o644);
        await this.commitBackup(entry);
    }
}

/**
 * Roll back `doc` to its pre-operation state after a failure or mid-file cancel.
 * Never overwrites concurrent user/external edits (`doc.version !== expectedVersion`).
 */
export async function rollbackTxDocument(
    doc: TxDocument,
    wasDirtyBefore: boolean,
    snapshotText: string,
    expectedVersion: number
): Promise<void> {
    if (doc.version !== expectedVersion) {
        throw new Error(
            'Document was modified concurrently; skipping rollback to preserve concurrent edits.'
        );
    }

    if (!wasDirtyBefore) {
        if (!doc.isDirty) {
            return;
        }
        const reverted = await doc.revertToDisk();
        if (reverted && !doc.isDirty) {
            return;
        }
        // Re-check version after async revertToDisk() so we never clobber edits
        // that arrived while revertToDisk() was awaiting.
        if (doc.version !== expectedVersion) {
            throw new Error(
                'Document was modified concurrently; skipping rollback to preserve concurrent edits.'
            );
        }
        // Fallback: restore exact snapshot bytes in memory if revert was unavailable.
    }

    if (doc.getText() === snapshotText) {
        return;
    }

    const restored = await doc.applySnapshot(snapshotText);
    if (!restored) {
        throw new Error('Failed to roll back document to pre-operation snapshot.');
    }
}

/**
 * Execute per-file organize + format + durable save as an all-or-nothing
 * transaction:
 * - Pre-existing dirty documents (`wasDirtyBefore === true`) are NEVER
 *   auto-saved to disk, and any failure/cancel restores their exact WIP text.
 * - Concurrent user/external edits (`doc.version` drift) abort immediately
 *   without applying stale edits or clobbering user keystrokes.
 * - Any error or mid-file cancellation rolls back partial mutations cleanly.
 * - When `journal` is provided, raw original bytes + SHA-256 + mode are durably
 *   backed up before `doc.save()`, verified/restored on save failure before
 *   reverting the editor buffer, and cleared only after verified success.
 */
export async function runFileTransaction(
    doc: TxDocument,
    opts: FileTxOptions
): Promise<FileTxOutcome> {
    if (opts.isCancelled()) {
        return 'cancelled';
    }

    const wasDirtyBefore = doc.isDirty;
    const snapshotText = doc.getText();
    const tx: FileTxState = {
        expectedVersion: doc.version,
        ownMutationOccurred: false,
        externalMutationDetected: false,
    };

    let cleanupPreviewTab: (() => Promise<void>) | undefined;
    let backupEntry: PendingBackupEntry | undefined;
    let cancelled = false;

    try {
        try {
            if (opts.organize) {
                cleanupPreviewTab = await opts.runOrganize(tx);
                if (opts.isCancelled()) {
                    cancelled = true;
                }
            }

            if (!cancelled && opts.format) {
                if (opts.isCancelled()) {
                    cancelled = true;
                } else {
                    await opts.runFormat(tx);
                    if (opts.isCancelled()) {
                        cancelled = true;
                    }
                }
            }

            if (!cancelled) {
                if (tx.externalMutationDetected || doc.version !== tx.expectedVersion) {
                    tx.externalMutationDetected = true;
                    throw new Error('Skipped saving because the document was modified concurrently.');
                }

                if (opts.saveAfterEdit && !wasDirtyBefore && tx.ownMutationOccurred && doc.isDirty) {
                    if (opts.journal) {
                        backupEntry = await opts.journal.beginBackup(doc.fsPath);
                    }
                    // Re-check concurrent edits and cancellation after async backup I/O.
                    if (tx.externalMutationDetected || doc.version !== tx.expectedVersion) {
                        if (opts.journal && backupEntry) {
                            await opts.journal.commitBackup(backupEntry);
                            backupEntry = undefined;
                        }
                        tx.externalMutationDetected = true;
                        throw new Error('Skipped saving because the document was modified concurrently.');
                    }
                    if (opts.isCancelled()) {
                        if (opts.journal && backupEntry) {
                            await opts.journal.commitBackup(backupEntry);
                            backupEntry = undefined;
                        }
                        cancelled = true;
                    } else {
                        const saved = await doc.save();
                        if (!saved) {
                            throw new Error('Failed to save document.');
                        }
                        if (opts.journal && backupEntry) {
                            await opts.journal.commitBackup(backupEntry);
                            backupEntry = undefined;
                        }
                    }
                }
            }
        } catch (stepErr) {
            let diskIntact = true;
            if (opts.journal && backupEntry) {
                try {
                    if (await opts.journal.matchesBackup(backupEntry)) {
                        await opts.journal.commitBackup(backupEntry);
                    } else {
                        await opts.journal.restoreBackup(backupEntry);
                    }
                    backupEntry = undefined;
                } catch {
                    // Keep backup on disk for recovery and avoid reverting editor to corrupted disk bytes.
                    diskIntact = false;
                }
            }
            if (tx.ownMutationOccurred && !tx.externalMutationDetected) {
                try {
                    await rollbackTxDocument(
                        doc,
                        diskIntact ? wasDirtyBefore : true,
                        snapshotText,
                        tx.expectedVersion
                    );
                } catch (rollbackErr) {
                    const stepMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);
                    const rbMsg =
                        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
                    throw new Error(`${stepMsg} (rollback failed: ${rbMsg})`);
                }
            }
            throw stepErr;
        }

        if (cancelled) {
            if (
                tx.ownMutationOccurred &&
                !tx.externalMutationDetected &&
                doc.version === tx.expectedVersion
            ) {
                await rollbackTxDocument(doc, wasDirtyBefore, snapshotText, tx.expectedVersion);
            }
            return 'cancelled';
        }

        return 'committed';
    } finally {
        await cleanupPreviewTab?.();
    }
}
