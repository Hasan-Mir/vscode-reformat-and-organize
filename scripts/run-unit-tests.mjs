import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(rootDir, 'out', 'test');

function collectTestFiles(dir) {
    const results = [];
    if (!fs.existsSync(dir)) {
        return results;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectTestFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
            results.push(fullPath);
        }
    }
    return results.sort();
}

const files = collectTestFiles(testDir);
if (files.length === 0) {
    console.error(`No compiled *.test.js files found under ${testDir}`);
    process.exit(1);
}

const result = cp.spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status ?? 1);
