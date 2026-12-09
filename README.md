# 🔄 Reformat & Organize

> **Organize Imports & Format Files** directly from the VS Code Explorer or editor tabs. ✨

Process a file, folder, editor tab, or any multi-selection in the background—without opening every file in an editor tab.

## ✨ Features

- 🧹 Separate **Reformat Code…**, **Organize Imports…**, and combined **Reformat & Organize…** commands
- ⚡ Direct one-shot commands (skipping the checkbox dialog) for **Open Files**, **Changed Files (Git)**, **Staged Files (Git)**, **Non-Staged Files (Git)**, and **Selected Tabs**
- ⚡ Run **Organize Imports** immediately for a single file
- 📂 Process folders and Explorer multi-selections
- 🗂️ Right-click **editor tabs** (single or multi-selected) and process them directly
- 🌿 Filter files using **Only changed files**
- 📌 Filter files using **Only staged files**
- 🌿 Filter files using **Only non-staged files**
- 📖 Filter files using **Only open files**
- 🔗 Optionally organize imports while running **Reformat Code**
- 🎯 Filter the scope with WebStorm-style file masks
- 🖥️ Process files quietly in the background without opening editor tabs (JS/TS files may briefly open in a background preview tab if `tsserver` needs an active editor to provide Organize Imports actions)

## 🖥️ Editor Tabs

All three context commands are available when you right-click a tab in the tab bar:

- **📐 Reformat Code…**
- **🧹 Organize Imports…**
- **✨ Reformat & Organize…**

Select one or more tabs (Ctrl/Cmd+click), right-click and pick a command—the selected files are processed directly, no need to find them in the Explorer.

> Tip: to process many open tabs at once, use the *Only open files* scope filter instead.

## 🔍 Scope Filters

When `showDialog` is enabled, **Reformat Code** displays the scope filters for any target (single files, folders, editor tabs, or multi-selections), and **Organize Imports** displays them for folders and any multi-selection (Explorer or editor tabs).

### 🌿 Only changed files

Processes only files reported as changed by Git, including:

- Staged files
- Unstaged files
- Renamed files
- Untracked files

Deleted files are automatically skipped.

### 📌 Only staged files

Processes only files that are currently staged in the Git index (staged modifications, additions, copies, and renames). Unstaged and untracked changes are ignored.

### 🌿 Only non-staged files

Processes only files that have changes in the working tree that are not staged in the Git index, including:

- Unstaged modifications
- Files with both staged and unstaged changes
- Untracked files

Excludes staged-only files (e.g. `M ` or `A `) and deleted files because the extension cannot format them.

### 📖 Only open files

Processes only documents currently open in the active VS Code window.

When **Only changed files**, **Only staged files**, **Only non-staged files**, and **Only open files** are enabled together, a document must match all active filters to be processed.

### 🎯 File masks

Use WebStorm-style masks to limit which files are processed:

```text
*.ts, *.tsx
src/**/*.js
*.vue; *.json
```

Supported patterns:

- `*` matches characters within one path segment
- `?` matches a single character
- `**` matches across path segments

## 🧹 Reformat Code

Right-click a file, folder, editor tab, or any selection (Explorer / tab bar) and choose **Reformat Code…**.

You can optionally:

- Optimize imports before formatting
- Process only Git-changed files
- Process only Git-staged files
- Process only non-staged files
- Process only open files
- Filter files using file masks

## 📦 Organize Imports

Right-click a file, folder, editor tab, or any selection (Explorer / tab bar) and choose **Organize Imports…**.

- A single selected file is processed immediately.
- Folders and multi-selections display the scope filters.
- Languages without an Organize Imports provider are skipped without stopping the remaining operation.

## ⚡ Direct One-Shot Commands

Run **Reformat**, **Organize Imports**, or **Reformat & Organize** directly from the Command Palette (or keybindings) without the intermediate checkbox dialog:

- **Open Files**: `Reformat Open Files`, `Organize Imports: Open Files`, `Reformat & Organize: Open Files`
- **Changed Files (Git)**: `Reformat Changed Files (Git)`, `Organize Imports: Changed Files (Git)`, `Reformat & Organize: Changed Files (Git)`
- **Staged Files (Git)**: `Reformat Staged Files (Git)`, `Organize Imports: Staged Files (Git)`, `Reformat & Organize: Staged Files (Git)`
- **Non-Staged Files (Git)**: `Reformat Non-Staged Files (Git)`, `Organize Imports: Non-Staged Files (Git)`, `Reformat & Organize: Non-Staged Files (Git)`
- **Selected Tabs**: `Reformat Selected Tabs`, `Organize Imports: Selected Tabs`, `Reformat & Organize: Selected Tabs`

By default, direct commands still prompt for the **File mask(s)** input box (`reformatAndOrganize.showMaskPrompt: true`). Set `reformatAndOrganize.showMaskPrompt` to `false` to run immediately using your configured `reformatAndOrganize.include` masks without any prompt.

## ⚙️ Requirements

- **VS Code 1.85.0 or newer** — the extension only relies on long-stable APIs (`window.tabGroups` requires VS Code 1.67+), so it works on the current release as well as many older versions.

## 🔧 Configuration

All settings live under the `reformatAndOrganize.` prefix:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `include` | string | `*.ts, *.tsx, *.js, *.jsx, *.mjs, *.cjs, *.vue, *.json, *.jsonc, *.css, *.scss, *.less, *.html` | Default file mask(s) used by the scope dialog (comma-separated, WebStorm style). Supports `*`, `?` and `**`. |
| `exclude` | array | `**/node_modules/**`, `**/.git/**`, `**/dist/**`, `**/out/**`, `**/build/**`, `**/coverage/**`, `**/.next/**`, `**/*.min.*` | Glob patterns that are always skipped, even when a folder is right-clicked directly. |
| `showDialog` | boolean | `true` | Show the WebStorm-like scope dialog (options + file mask) before running. |
| `showMaskPrompt` | boolean | `true` | Prompt for file mask(s) before running. Applies to both the scope dialog and direct one-shot commands; disable to use `reformatAndOrganize.include` immediately. |
| `organizeImportsDuringFormat` | boolean | `false` | Default state of the **Optimize imports** checkbox in the dialog. |
| `saveAfterEdit` | boolean | `true` | Save each file after it has been processed in the background. When disabled, changed files are left dirty so you can review them. |
| `organizeImportsTimeout` | number | `0` | Maximum time in **milliseconds** to wait for the language server to load & analyze a background-opened file before running **Organize Imports**. By default (`0`) the extension waits **as long as it takes**; the progress notification's cancel button always aborts. |
