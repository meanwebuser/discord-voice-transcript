# Craig customization layer

`craig-selfhost/` tracks the public `CraigChat/craig` source. Project-specific
changes are kept here so upstream updates remain reviewable:

- `source-overlay/` adds new source files without modifying upstream files;
- `patches/` contains small patches against upstream-owned source;
- runtime-generated Craig replacements remain under
  `craig-selfhost/apps/bot/runtime-overrides/` and are restored after `tsc`.

Update procedure:

```bash
./scripts/update-craig-upstream.sh
cd craig-selfhost
yarn install --immutable
yarn workspace craig-bot lint
yarn workspace craig-bot test
yarn workspace craig-bot build
```

If an upstream change overlaps a patch, the updater exits non-zero. Resolve the
source change explicitly and regenerate the affected patch instead of silently
keeping an outdated implementation.
