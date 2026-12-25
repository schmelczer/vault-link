# VaultLink Obsidian plugin

Syncs an Obsidian vault with the VaultLink server, including open editor text,
selections, remote cursors, history and connection status.
The vault configuration directory, Git metadata and trash are ignored by default.

Download the [latest plugin ZIP](https://git.schmelczer.dev/andras/vault-link/releases/download/latest/vault-link.zip) and extract it into `.obsidian/plugins/vault-link/` in each vault.
[Connect Obsidian to the server](../../docs/guide/obsidian-plugin.md)

## Development

Run `npm run test -w vault-link-obsidian-plugin` from `frontend` to test the plugin.

Run `npm run dev` from `frontend` to watch the client and plugin.
Set `VAULTLINK_OBSIDIAN_PLUGIN_DIRS` to one or more plugin directories to copy
successful development builds there and create a `.hotreload` marker. Separate
directories with `:` on macOS and Linux or `;` on Windows. By default, builds
stay in `dist`.

```sh
VAULTLINK_OBSIDIAN_PLUGIN_DIRS="$HOME/Notes/.obsidian/plugins/vault-link" npm run dev
```

Desktop Obsidian shares the CLI's Node filesystem and atomic metadata adapters.
The plugin's `data.json` stores settings, document versions, the server snapshot
checkpoint and pending upload receipts.
Mobile uses Obsidian's storage and plugin data APIs, writing files
directly and updating text through `DataAdapter.process`.

Raw create/modify/delete events wake a fresh scan, including events caused by
sync and editor replacements. Rename events report both paths. The sync client
recognizes a move when a missing file and a new file have a unique, matching
nonempty content hash.

Open notes, including background tabs, are saved through Obsidian before sync
acknowledges an edit. Obsidian moves open notes with their editors so typing
continues at the new path. Closed files use the platform storage adapter.
Both clients exclude VaultLink metadata from sync, including temporary copies.

Adapter tests cover unsaved text, cursor restoration, direct updates and
storage failures on desktop and mobile adapters.
