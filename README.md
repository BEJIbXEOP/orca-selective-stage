# Selective Stage

Review local Git changes side by side, stage individual lines and resolve conflicts in a three-way editor.

Requires Orca 1.4.309 or later. In **Settings → Plugins**, search the Community catalog for **Selective Stage** by **bejibxeop**. Review the requested access before enabling it.

## Prepare a commit

Open a **local** Git workspace. In the right sidebar, select **Selective Stage**
and click a changed file. The diff opens over your terminals in Orca's floating
workspace by default. Its file tree starts collapsed. Use **☰** to show it.
The interface is in Russian.

![Preparing a change](images/review.png)

- **Unstaged** compares the draft index on the left with the working copy on the right.
- **Staged** starts collapsed and compares HEAD on the left with the draft index on the right.
- Green and red counts show lines added and removed in each file. Group totals
  follow the current filter and hide in narrow panels. Untracked files up to
  8 MiB are counted locally. **Бин.** marks binary files and **—** means
  line counts are unavailable.
- Use the arrow between columns to take a block, or select lines and click
  **Взять строки**. You can edit the draft directly. Ctrl/Cmd+Enter writes it
  to the Git index. F7 and Shift+F7 cycle through unfinished blocks only.
  Change either shortcut in **⚙** or Orca's plugin settings. Clear the
  field in the plugin and press Enter to restore its default.
  Handled source lines turn gray. The footer tracks remaining blocks in the
  current file next to the apply button. A conflict counts once until both
  sides have a decision or you mark it resolved.
- **+**, **−** and Space apply whole-file operations immediately.
  Group buttons act on the files visible after filtering. The operation stops
  if a file-to-directory replacement would change other index entries.
- For blocks with mixed line endings, take a whole side or keep the line count
  when editing manually.
- Drafts stay in memory per workspace and repository while the tab is open.
  Apply or discard them before closing the tab or reloading the plugin.
  An external change keeps a stale draft available to copy and blocks applying
  it until you reset the draft. Text diffs require UTF-8.
  The list shows up to 1,500 entries. Large and binary files support whole-file staging.

## Search and replace

Focus a column and press Ctrl/Cmd+F. Use **Aa** for case sensitivity, **ab**
for whole words and `.*` (Alt+R) for regular expressions. For example,
`ticket(Query|Queue)` matches both names. Enter or F3 moves forward, Shift
reverses direction and Escape closes the bar. The counter stops at 10,000+
without limiting navigation. Select all supports up to 1,000 matches.

**Замена** opens replacement controls in the editable draft or merge result.
Use `$1` for the first capture group. Apply the draft separately to save it.

## Floating workspace

Open **⚙** next to refresh in the sidebar or diff. **Открывать diff** switches
between the floating workspace and a project tab. Floating mode uses the local
Orca CLI and expects the default home directory. If the editor does not respond,
the plugin tries a project tab. An empty floating workspace in Orca 1.4.311 may
briefly show a temporary about:blank tab.

Successful staging refreshes the sidebar and minimizes the focused floating
diff. Unstaging leaves it open. Uncheck **Свернуть после добавления в Staged**
to disable this behavior. **Сочетание для сворачивания** defaults to Ctrl+Alt+A.
Set it to your actual Orca minimize or toggle shortcut. This sends the specified
chord via local `orca-ide computer hotkey` and does not change Orca keybindings.
A different binding can trigger a different action. The plugin checks for one
visible Orca window and editor focus. While the floating diff has focus, it
refreshes the window check every 12 seconds. The check expires after 15 seconds
or on blur. The plugin verifies focus again before sending the shortcut.
If keyboard control is unavailable,
minimize manually.

## Fonts

Diff and merge views follow the Orca editor's font, size, zoom and weight,
including when using Darcula Solid. Open **Settings → Plugins → Selective Stage**
to override these defaults. The plugin uses `settings:own` for its preferences.

Enter an installed font name under **Шрифт кода** or leave it blank to follow
Orca. Choose **Размер шрифта** (8–32 px) and **Насыщенность шрифта** (100–900)
independently. **Как в Orca** restores inheritance. Enable **Использовать шрифт
кода в дереве файлов** to use the same font in both file trees. Changes apply
to open views without reloading the plugin.

## Resolve a conflict

Open a file in **Conflicts**. The local and incoming versions surround the
editable result. Accept or reject each side. Diagonal arrows append lines
below the current text in the block, in click order. After manual edits, mark the
block resolved. **Решено** writes the result to the working copy and stages it.

![Resolving a merge conflict](images/merge.png)

## Access and platform details

This **trusted worker runs with your user account's permissions**. Review the
source before approval. It needs Git on PATH. It reads workspace metadata,
opens an editor tab and invokes local Git commands. The tab uses an identifier
in `.git/Review.selective-stage` or an ignored `.orca-selective-stage/` folder
for linked worktrees and nested workspace folders. Floating mode uses
`Floating.selective-stage` in the corresponding subdirectory of your home directory.

On Linux the sidebar follows the focused terminal. It uses ps and /proc to
match Orca terminal handles to local shell processes and read their working
directories. When directories differ, it queries the local Orca CLI for the
active pane. The 100 ms sidebar timer checks Git metadata and skips overlapping
polls. External commits and staging update the tree automatically. Visible views
also scan for worktree changes about every 1.5 seconds. Use **↻** to refresh
manually. Multiple repositories
can cause significant CPU usage. Check the repository path above the tree
before staging. Other platforms use the workspace path. Remote workspaces
are unsupported. The plugin does not push commits or send telemetry.

## Version history

### 2.5.0

- See added and removed lines per file and group. Stage and unstage buttons
  highlight independently from file names.
- Remap F7 and Shift+F7 to cycle through unfinished blocks. Track progress
  beside the apply button in the diff footer.
- Staged starts collapsed. Handled source lines turn gray. Compact arrows
  stay the same size on hover and point down when the next pick will append text.
- Adding a blank line between accepted versions preserves both picks.
  Repeated clicks no longer duplicate a pick, and a missing final newline
  no longer joins inserted text to the next block.
- Accepted deletions keep a revert button. The floating diff checks its
  window in advance and confirms the index write as soon as Git succeeds.

### Earlier versions

| Version | Highlights |
| --- | --- |
| 2.4.0 | Shared search and replace bar with regular expressions |
| 2.3.1 | Version in settings and larger diff and merge controls |
| 2.3.0 | Floating diff with automatic minimization after staging |
| 2.2.0 | Font preferences and Staged at the top of the tree |
| 2.1.1 | Automatic refresh after external Git and working tree changes |
| 2.1.0 | First public release with a sidebar tree and repository selection based on terminal focus |

## Development

The compiled editor is included. To rebuild from the repository root with Node.js 24 and npm, run `npm ci` and `npm run build`. Run `npm test` to exercise temporary Git repositories. Validate with `orca-ide plugin check .`. On systems where the Orca CLI is called `orca`, use that command instead.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt)
