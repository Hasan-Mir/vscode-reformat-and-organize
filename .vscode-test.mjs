import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@vscode/test-cli';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const vscodeTestDir = path.join(rootDir, '.vscode-test');
const e2eWorkspaceDir = path.join(vscodeTestDir, 'e2e-workspace');

function getExecutableCandidates() {
    if (process.platform === 'win32') {
        return ['Code.exe', 'Code - Insiders.exe'];
    }
    if (process.platform === 'darwin') {
        return [
            path.join('Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
            path.join('Visual Studio Code.app', 'Contents', 'MacOS', 'Electron'),
            path.join('Visual Studio Code - Insiders.app', 'Contents', 'MacOS', 'Code - Insiders'),
            path.join('Visual Studio Code - Insiders.app', 'Contents', 'MacOS', 'Electron'),
        ];
    }
    return [
        'code',
        'code-insiders',
        path.join('VSCode-linux-x64', 'code'),
        path.join('VSCode-linux-arm64', 'code'),
    ];
}

function findCachedVSCodeExecutable() {
    if (!fs.existsSync(vscodeTestDir)) {
        return undefined;
    }

    const entries = fs
        .readdirSync(vscodeTestDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.startsWith('vscode-'))
        .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));

    const executableCandidates = getExecutableCandidates();
    let fallbackExecPath;

    for (const entry of entries) {
        const dir = path.join(vscodeTestDir, entry.name);
        const hasCompleteMarker = fs.existsSync(path.join(dir, 'is-complete'));

        for (const relExec of executableCandidates) {
            const execPath = path.join(dir, relExec);
            if (!fs.existsSync(execPath)) {
                continue;
            }
            if (hasCompleteMarker) {
                return execPath;
            }
            fallbackExecPath ??= execPath;
        }
    }

    return fallbackExecPath;
}

// Prepare a clean scratch workspace inside .vscode-test/ before VS Code launches,
// skipping destructive cleanup on read-only CLI inspections.
const isReadOnlyCliInvocation = process.argv.some(
    arg =>
        arg === '--list-configuration' ||
        arg === '--help' ||
        arg === '-h' ||
        arg === '--version' ||
        arg === '-v'
);
if (!isReadOnlyCliInvocation) {
    try {
        fs.rmSync(e2eWorkspaceDir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
        });
    } catch {
        // Best-effort cleanup on Windows if a handle lingers; each test uses a unique scenario dir.
    }
}
fs.mkdirSync(e2eWorkspaceDir, { recursive: true });

const envExecutablePath = process.env.VSCODE_EXECUTABLE_PATH?.trim();
const envVersion = process.env.VSCODE_VERSION?.trim();
const cachedExecutablePath =
    !envExecutablePath && !envVersion ? findCachedVSCodeExecutable() : undefined;

const executablePath = envExecutablePath || cachedExecutablePath;
if (executablePath && !isReadOnlyCliInvocation) {
    console.log(`[vscode-test] Using local VS Code executable: ${executablePath}`);
}

export default defineConfig({
    files: 'out/e2e/**/*.test.js',
    workspaceFolder: e2eWorkspaceDir,
    mocha: {
        ui: 'tdd',
        timeout: 60000,
    },
    launchArgs: ['--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
    ...(envVersion ? { version: envVersion } : {}),
    ...(executablePath ? { useInstallation: { fromPath: executablePath } } : {}),
});
