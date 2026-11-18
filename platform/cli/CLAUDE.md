# CLI Instructions

## Overview

User-facing CLI (`opentabs`), installed via `npm install -g @opentabs-dev/cli`. Runs on Node.js 22+. Commands: `start`, `status`, `audit`, `doctor`, `logs`, `plugin create/search`, `config show/set/path`. The `opentabs start` command auto-initializes config and the Chrome extension on first run, then launches the MCP server (via `node`). The `opentabs logs --plugin <name>` flag filters output to only show logs from a specific plugin. The `opentabs audit` command shows recent tool invocation history from the server's audit log. The `opentabs plugin search [query]` command searches the npm registry for available plugins.

## Key Files

```
platform/cli/src/
├── cli.ts         # Entry point — `opentabs` binary
└── commands/      # start, status, doctor, logs, plugin, config
```

## Plugin Settings Commands

**`opentabs plugin configure <name>`**: Interactive CLI command that prompts the user for each field defined in the plugin's `configSchema`. Shows the current value as a default (press Enter to keep). Validates URL fields as http(s) URLs, select fields by allowed options, boolean fields (yes/no), and number fields, with the parsers in `setting-values.ts`. Saves to `config.json` under `settings.<pluginShortName>` and notifies the server via `POST /reload`.

**`opentabs config set setting.<plugin>.<key> <value>`**: Non-interactive counterpart. Sets a single setting value, typed by the plugin's `configSchema` (read from its `dist/tools.json` via `findPluginDir`) because the server ignores a value whose shape does not match the field type: `boolean` from yes/no words, `number`, `select` options, `string` as given. A `url` setting is a name → URL map: a bare URL replaces it with one instance named after the URL's host, and `setting.<plugin>.<key>.<instance> <url>` adds or replaces one instance. Text parsing is shared with the interactive prompt in `setting-values.ts`. An unknown plugin or setting, or a value that does not fit, exits 1 without writing. Pass an empty string to remove the key (or the instance); removal needs no installed plugin. Updated `config show` output includes a `settings` section; `config show --json` includes settings in the JSON output.

**`opentabs plugin list`**: Shows a `⚙ needs setup` indicator (yellow) for plugins with a `configSchema` that has required fields not yet configured, as reported by the `/health` endpoint's `pluginDetails[].needsSetup` field.

## Publishing Platform Packages

The platform packages `@opentabs-dev/shared`, `@opentabs-dev/browser-extension`, `@opentabs-dev/mcp-server`, `@opentabs-dev/plugin-sdk`, `@opentabs-dev/plugin-tools`, `@opentabs-dev/cli`, and `@opentabs-dev/create-plugin` are published as public packages to the npm registry under the `@opentabs-dev` org. Publish order follows the dependency graph: shared → browser-extension → mcp-server → plugin-sdk → plugin-tools → cli → create-plugin. The CLI depends on browser-extension (the Chrome extension is distributed via npm as part of the CLI package).

**Publishing** is automated via the "Publish Platform Packages" GitHub Actions workflow (`.github/workflows/publish-platform.yml`). Go to Actions → "Publish Platform Packages" → Run workflow → enter the version number. The workflow bumps versions, builds, runs quality checks, publishes to npm in dependency order, updates plugin deps, and commits + tags.
