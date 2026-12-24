# Selective Stage

Review local Git changes side by side, stage individual lines and resolve conflicts in a three-way editor.

Requires Orca 1.4.309 or later. In **Settings → Plugins**, search the Community catalog for **Selective Stage** by **bejibxeop**. Review the requested access before enabling it.

## Stage part of a file

Open **Selective Stage** in the right sidebar of a local Git workspace.
Check the repository path above the tree, then click a filename. By default
the diff opens in a floating workspace over your terminals. Click **☰** to
show its file tree. The interface is in Russian.

![The draft contains the Rose line, three blocks remain, and the tree shows green and red line counts](images/review.png)

1. Select a file in **Unstaged**. The editable index draft is on the left,
   the working copy on the right. Click the arrow next to the line number
   on the right to take a block. For deletions, the arrow sits beside the
   empty space. To take just a few lines, select them on the side where they exist
   and click **Взять строки**.
   Click **×** to skip the rest of the block. Your picks and manual edits
   stay in the draft. Skipped blocks appear gray on the progress bar and
   are excluded from F7 navigation. Click the amber arrow to undo a skip.
2. Check the footer. In the example, the new Rose entry has a gray background
   on the right. **Осталось 3 из 4** means three of four blocks still need
   review. **F7** and **Shift+F7** jump between those blocks.
3. Click **В staged** or press **Ctrl/Cmd+Enter** to write the draft to
   the index. You can apply a partial draft at any point. The remaining
   changes stay in the working copy.

## Open the working file

Press **F4** or click **В редактор** to open the working file in Orca at
the cursor or the block selected with F7. Ctrl/Cmd+click a line to jump
directly to it, or Ctrl/Cmd+click a filename in the tree to bypass the diff.
Your draft stays open. This action uses the local Orca CLI.

Right-click a filename in either tree and choose **Открыть в редакторе**.
**Ctrl + right-click** opens the file immediately. Left-click opens the diff.

- **⚙ → Редактор для файлов из дерева** defaults to **Solid Syntax**.
  You can choose **Orca · Source**. If Solid Syntax is unavailable or the file type
  is unsupported, the file opens in Source. Line jumps from a diff always
  use Source.
- **⚙ → Быстрое открытие из дерева** lets you change the right-click
  modifiers or choose **Только меню** to always show the menu.

For staged changes and merge conflicts the plugin matches the text and
surrounding lines. The position is approximate when the line no longer
exists. Deleted files and symbolic links are skipped.

## Read the tree

| Group | Line counts compare | Button at the right edge |
| --- | --- | --- |
| **Staged** | HEAD with the index | **−** unstages the file |
| **Unstaged** | Index with the working copy | **+** stages the file |
| **Untracked** | Empty file with the new file | **+** stages the new file |
| **Conflicts** | Open the three-way editor | Resolve the conflict in the editor |

Green **+** numbers count added lines and red **−** numbers count removed
lines. These numbers reflect Git and the files on disk. A dot marks a draft
you have yet to apply. A partially staged file can appear in both **Staged**
and **Unstaged** with different counts. Expand **Staged** to compare HEAD
on the left with the editable index on the right.

The separate **+** and **−** buttons, or Space on a filename, change the index
immediately. A group button acts on all files shown by the current filter.
Group totals follow the filter and hide in narrow panels. **Бин.** marks
binary files. **—** means counts are unavailable. The plugin counts new
regular files up to 8 MiB locally and caches the result until the file changes.

## Resolve a conflict

Open a file in **Conflicts**. Your local version is on the left, the editable
result in the center and the incoming version on the right.

![One conflict resolved, Iris accepted in the center and a diagonal arrow ready to append Rose](images/merge.png)

- Click a double arrow to accept a side or **×** to reject it. The source
  turns gray once handled. Each conflict counts once.
- A diagonal arrow appends lines below the current result. In the example,
  clicking it adds Rose below Iris. Accept the sides in the order you want.
  You can insert a blank line between picks without losing the first one.
- After editing the result manually, click **Отметить решённым**. For a
  modify/delete conflict, accepting either side is enough.
- Once all conflicts in the file are resolved, **Решено** writes the result
  to both the working copy and the index.

## Search and replace

Focus a column and press **Ctrl/Cmd+F**. The search bar names the active
column. Use **Aa** for case sensitivity, **ab** for whole words and `.*`
(**Alt+R**) for regular expressions.

![Two regex matches in the index draft with the replacement field open](images/search.png)

To try the example, search for `color[.](name|hex)` and enter `swatch.$1`
in **Замена**. The first capture group preserves the property name, so
`color.name` becomes `swatch.name`. Replacement is available in the index
draft and merge result. Apply the draft separately to save it.

Enter or F3 moves forward, Shift reverses direction and Escape closes the bar.
The counter stops at 10,000+ without limiting navigation. **Выделить все**
selects up to 1,000 matches.

## Settings and shortcuts

Click **⚙** next to refresh in the sidebar or diff. The dialog header shows
the installed version. The same preferences are available in **Settings →
Plugins → Selective Stage**. They take effect in open views.

![Settings for the diff target, block button position, navigation and fonts](images/settings.png)

**Кнопка переноса блока** places the arrow after the line number in the
right pane by default. Choose **Между колонками** to put it between panes
or **Справа от изменения** to move it to the far right. In a three-way
merge, the controls stay between the versions.

Change **Следующий необработанный блок** and **Предыдущий необработанный
блок** to remap the navigation keys. Try `Alt+Down` and `Alt+Up`. Clear
a field in the plugin dialog and press Enter to restore its default.

### Floating workspace

**Открывать diff** switches
between the floating workspace and a project tab. Floating mode uses the local
Orca CLI and expects the default home directory. If the editor does not respond,
the plugin tries a project tab. An empty floating workspace in Orca 1.4.311 may
briefly show a temporary about:blank tab.

**В staged** starts minimizing the focused floating diff while Git checks
the draft. The sidebar refreshes after a successful write. On failure, the
plugin keeps your draft, reports the error in the sidebar and tries to
restore the same diff if the workspace and selection are still current.
Resolving a conflict minimizes after the write. Unstaging leaves the diff
open. Uncheck **Свернуть после добавления в Staged**
to disable this behavior. **Сочетание для сворачивания** defaults to Ctrl+Alt+A.
Set it to your actual Orca minimize or toggle shortcut. On Linux/X11 the plugin
uses `xdotool` to send Ctrl+Alt+A directly to the focused Orca window after
checking its process ID. If the worker lacks `DISPLAY`, the plugin uses
`loginctl` to locate the current user's active local X11 session.
Other bindings and platforms use the local
`orca-ide computer hotkey` command, as does Linux when xdotool is unavailable.
A different binding can trigger a different action. The plugin checks for one
visible Orca window and editor focus. While the floating diff has focus, it
refreshes the Orca process ID every 12 seconds. The check expires after 15 seconds
or on blur. The plugin verifies focus again before sending the shortcut.
If keyboard control is unavailable, minimize manually.

### Fonts

Diff and merge views follow the Orca editor's font, size, zoom and weight,
including when using Darcula Solid. The plugin uses `settings:own` for its preferences.

Enter an installed font name under **Шрифт кода** or leave it blank to follow
Orca. Choose **Размер шрифта** (8–32 px) and **Насыщенность шрифта** (100–900)
independently. **Как в Orca** restores inheritance. Enable **Использовать шрифт
кода в дереве файлов** to use the same font in both file trees. Changes apply
to open views without reloading the plugin.

## Drafts and limits

Drafts stay in memory per workspace and repository while the tab is open.
Apply or discard them before closing the tab or reloading the plugin.
If the file changes externally, copy any edits you want to keep before
resetting the stale draft.

Text diffs require UTF-8. For blocks with mixed line endings, take a whole
side or preserve the line count when editing. The list shows up to 1,500
entries. Large and binary files support whole-file staging. An operation
stops if replacing a file with a directory would change unselected entries.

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
manually. Multiple repositories can cause significant CPU usage. Check the repository path above the tree
before staging. Other platforms use the workspace path. Remote workspaces
are unsupported. The plugin does not push commits or send telemetry.

## Version history

### 2.8.0

- Skip a block or its remaining lines with **×** in two-way diffs.
- Block buttons now have a colored background and border. Blue takes a
  change into the draft and amber reverts it. In conflicts, green accepts
  a change and red rejects it. Disabled buttons are gray.

### 2.7.2

- Find the active local X11 session when Orca starts the worker without
  `DISPLAY`, so the default shortcut can still use the fast path.

### 2.7.1

- Minimize the floating diff while Git stages the draft. Send compact block
  selections for large files and keep manual edits intact.

### 2.7.0

- Open the working file from the tree or jump to a line from a diff or merge.
- Choose the tree editor and customize the Ctrl + right-click shortcut.

### 2.6.0

- Move the block button next to line numbers, between panes or to the
  far right without losing your draft.
- Updated the guide and gallery with a partial draft, a three-way merge,
  a regex replacement and the settings dialog.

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
