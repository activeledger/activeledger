# Shrinkwraps in engine and agent releases

Status: proposal for the publish workflow; the script and the check are in the tree, the workflow is not changed yet.

## Why

The updater (`packages/updater`) installs `@activeledger/activeledger` and `@activeledger/activeagent` only from the `npm-shrinkwrap.json` inside the release tarball. Its sha256 must equal the signed catalog entry's `shrinkwrap`, and every dependency in it must resolve to the updater's `registry` over https with a sha512 integrity, so `npm ci --ignore-scripts` checks every byte it installs. No release so far ships one, so the updater cannot install any of them.

## What is in the tree

- `scripts/make-shrinkwrap.mjs --package <dir> --packed <npm pack folder> [--registry <url>]` writes `<dir>/npm-shrinkwrap.json` and prints `<sha256>  <file>`. Third-party packages come from the workspace `package-lock.json` (their `resolved` and `integrity`); each workspace sibling is pinned to its registry tarball URL with the sha512 of the tarball `npm pack` made for it. npm pack is reproducible (same files, same npm: same bytes), so `npm publish` uploads the same bytes; `--verify <file>` checks that against the registry after publishing. The package's devDependencies are written too, marked `"dev": true`: `npm ci` checks the lockfile against everything `package.json` lists and asks the registry for what is missing, even with `--omit=dev`. They are never installed.
- `scripts/check-package-contents.mjs --require-shrinkwrap` fails when an updater-managed package has no shrinkwrap. Without the flag it only lists them, so ordinary CI is unchanged. A shrinkwrap that exists is always checked: shipped by npm, for the package's own name and version, every dependency https with sha512.
- `npm-shrinkwrap.json` is in the `files` list of both packages, and ignored by git (`packages/.gitignore`): it is made per release, never committed.

## Proposed steps for `.github/workflows/publish.yml`

`release.yml` only bumps, tags and calls `publish.yml`; building and publishing happen there, so the steps go there. After "Build all packages", replacing the "Check every package ships its entry points" step:

```yaml
      # The updater installs the engine and the agent only from the
      # npm-shrinkwrap.json inside their tarballs (see
      # docs/design/2026-12-21-release-shrinkwrap.md). The agent's is made
      # first: the engine depends on the agent, so the engine's shrinkwrap
      # must pin the agent tarball that already holds the agent's shrinkwrap.
      - name: Make the engine and agent shrinkwraps
        run: |
          set -eu
          packed="$RUNNER_TEMP/packed"
          rm -rf "$packed" && mkdir -p "$packed"
          npm pack --workspaces --pack-destination "$packed" > /dev/null
          node scripts/make-shrinkwrap.mjs --package packages/agent --packed "$packed" | tee "$RUNNER_TEMP/shrinkwrap.txt"
          (cd packages/agent && npm pack --pack-destination "$packed" > /dev/null)
          node scripts/make-shrinkwrap.mjs --package packages/activeledger --packed "$packed" | tee -a "$RUNNER_TEMP/shrinkwrap.txt"
          { echo '### npm-shrinkwrap.json sha256 (for the catalog)'; echo '```'; cat "$RUNNER_TEMP/shrinkwrap.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"

      - name: Check every package ships its entry points
        run: node scripts/check-package-contents.mjs --require-shrinkwrap
```

And after "Verify every package reached npmjs":

```yaml
      - name: Check the shrinkwraps against what npmjs serves
        if: ${{ env.NPM_TOKEN_SET == 'true' }}
        run: |
          node scripts/make-shrinkwrap.mjs --verify packages/agent/npm-shrinkwrap.json
          node scripts/make-shrinkwrap.mjs --verify packages/activeledger/npm-shrinkwrap.json
```

A mismatch there means a sibling was published with other bytes than the ones pinned: that engine or agent release cannot be installed by the updater and must not be put in a catalog.

## Blocker: uWebSockets.js is a git dependency

`@activeledger/httpd` and `@activeledger/activenetwork` depend on `github:uNetworking/uWebSockets.js#9ec36de...`. The lockfile resolves it to `git+ssh://git@github.com/...` with no integrity, so the engine's shrinkwrap cannot meet the updater's rule and the script refuses it:

```
uWebSockets.js@20.71.0 resolves to git+ssh://git@github.com/uNetworking/uWebSockets.js.git#9ec36de..., not the registry; ...
```

Until this is settled the first step above fails for the engine (the agent is not affected). Options, for a decision:

1. Publish the exact uWebSockets.js tree to the registry under our scope (for example `@activeledger/uws`, version tied to the commit) and depend on that. The shrinkwrap then pins it like any package. Licence: Apache-2.0, redistribution allowed with the notice.
2. `bundleDependencies: ["uWebSockets.js"]` in httpd and network: the tarballs carry it (about 90 MB unpacked, binaries for every platform) and the lockfile marks it `inBundle`, which the updater allows. The updater's download cap (`maxDownloadBytes`, 64 MiB) applies to the engine tarball only, not to the dependencies npm ci fetches.
3. Give the script's `--packed` folder an `npm pack` of the git checkout (`uWebSockets.js-20.71.0.tgz`) and publish that tarball to the registry as `uWebSockets.js@20.71.0`. The script then pins it by version and rewrites the dependants' spec in the shrinkwrap. This is what the local end-to-end test does with its own registry; on the public registry the name is not ours, so option 1 is the clean form of it.

## Also open

- The shrinkwrap names `https://registry.npmjs.org/`. The same tarball is published to GitHub Packages, and an updater whose `registry` is a private mirror refuses it (every `resolved` must start with the updater's own `registry`, although npm ci is run with `--replace-registry-host=always`). Either the updater accepts the npmjs URLs when it fetches through its mirror (the sha512 still pins every byte), or mirror operators need releases made with `--registry <mirror>`.
