# Shrinkwraps in engine and agent releases

Status: the script, the check and the publish workflow steps below are in the tree; the first release made with them is 5.15.1 or later. `scripts/set-version.mjs` also sets the workspace versions in `package-lock.json`, which the script reads.

## Why

The updater (`packages/updater`) installs `@activeledger/activeledger` and `@activeledger/activeagent` only from the `npm-shrinkwrap.json` inside the release tarball. Its sha256 must equal the signed catalog entry's `shrinkwrap`, and every dependency in it must resolve to the updater's `registry` (or to an allowed archive on a host in the root-owned `registryExtraHosts`) over https with a sha512 integrity, so `npm ci --ignore-scripts` checks every byte it installs. No release so far ships one, so the updater cannot install any of them.

## What is in the tree

- `scripts/make-shrinkwrap.mjs --package <dir> --packed <npm pack folder> [--registry <url>]` writes `<dir>/npm-shrinkwrap.json` and prints `<sha256>  <file>`. Third-party packages come from the workspace `package-lock.json` (their `resolved` and `integrity`); each workspace sibling is pinned to its registry tarball URL with the sha512 of the tarball `npm pack` made for it. npm pack is reproducible (same files, same npm: same bytes), so `npm publish` uploads the same bytes; `--verify <file>` checks that against the registry after publishing. The package's devDependencies are written too, marked `"dev": true`: `npm ci` checks the lockfile against everything `package.json` lists and asks the registry for what is missing, even with `--omit=dev`. They are never installed.
- A git dependency pinned to a full 40-hex commit on github.com is written as GitHub's archive of that commit, `https://codeload.github.com/<owner>/<repo>/tar.gz/<commit>`, with the sha512 of the archive. The script downloads it twice and refuses it unless both downloads are the same bytes and its `package.json` has the lockfile's name and version. `--git-tarball [<owner>/<repo>#<commit>=]<file>` reads a prepared archive instead (offline, tests). Dependants name it by that URL in the shrinkwrap. Each pin (owner, repo, commit, URL, integrity) is printed on stderr, and written as JSON with `--report <file>`. Nothing is published.
- `scripts/check-package-contents.mjs --require-shrinkwrap` fails when an updater-managed package has no shrinkwrap. Without the flag it only lists them, so ordinary CI is unchanged. A shrinkwrap that exists is always checked: shipped by npm, for the package's own name and version, every dependency https with sha512.
- `npm-shrinkwrap.json` is in the `files` list of both packages, and ignored by git (`packages/.gitignore`): it is made per release, never committed.

## Steps in `.github/workflows/publish.yml`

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
          node scripts/make-shrinkwrap.mjs --package packages/activeledger --packed "$packed" --report "$RUNNER_TEMP/git-pins.json" | tee -a "$RUNNER_TEMP/shrinkwrap.txt"
          { echo '### npm-shrinkwrap.json sha256 (for the catalog)'; echo '```'; cat "$RUNNER_TEMP/shrinkwrap.txt"; echo '```'; echo '### GitHub archives pinned by sha512 (not published)'; echo '```json'; cat "$RUNNER_TEMP/git-pins.json"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"

      - name: Check every package ships its entry points
        run: node scripts/check-package-contents.mjs --require-shrinkwrap
```

And at the end of the job, after "Create GitHub Release" (the packages are published by then, so a failure here does not hold back the GitHub Release):

```yaml
      - name: Check the shrinkwraps against what npmjs serves
        if: ${{ env.NPM_TOKEN_SET == 'true' }}
        run: |
          node scripts/make-shrinkwrap.mjs --verify packages/agent/npm-shrinkwrap.json
          node scripts/make-shrinkwrap.mjs --verify packages/activeledger/npm-shrinkwrap.json
```

A mismatch there means a sibling was published with other bytes than the ones pinned: that engine or agent release cannot be installed by the updater and must not be put in a catalog.

## uWebSockets.js: GitHub's archive, pinned by sha512 (decided 2026-12-21)

`@activeledger/httpd` and `@activeledger/activenetwork` depend on `github:uNetworking/uWebSockets.js#9ec36de7709996c58dce03d63796216c90a17136`. The lockfile resolves it to `git+ssh://git@github.com/...` with no integrity, which the updater's rule cannot accept as it is.

Decision: the engine's shrinkwrap names GitHub's archive of that commit, `https://codeload.github.com/uNetworking/uWebSockets.js/tar.gz/9ec36de7709996c58dce03d63796216c90a17136`, with the sha512 the script computes when the release is made. We publish nothing under a name that is not ours and nothing under our own scope for it. The updater accepts it only when its root-owned config has `"registryExtraHosts": ["codeload.github.com"]` (default empty), and on that host only the archive of a full 40-hex commit, still with a sha512. `npm ci` runs with `--replace-registry-host=never`: with `always`, checked with npm 11.17, npm moved the archive URL onto the registry host, where it does not exist.

Checked on 2026-12-21: two downloads of that archive gave the same bytes (`sha512-tuVmOn7woNsBj1YB8JzKFImaghp+xcQJO/ER35yp5iHyksDdpDiq757hih58I6YGNFBhPBjcEculpxdvp7PIEg==`, about 30 MB), and its `package.json` is `uWebSockets.js@20.71.0`.

Caveat: GitHub does not promise that an archive's bytes stay the same forever (a change in how it compresses archives has changed them before). If they change, the updater's `npm ci` fails on the sha512 and the node keeps running what it ran: it fails closed. The release holder then makes the shrinkwrap again (new sha512, new catalog entry `shrinkwrap`); the release itself need not change.

Fallback, if GitHub's archive turns out not to be stable enough: attach the archive the script pinned to our own GitHub release of the engine (a release asset, `uWebSockets.js-<commit>.tar.gz`) and name that asset's URL in the shrinkwrap instead, with the same sha512; the updater would then list that download host in `registryExtraHosts` (GitHub answers a release asset with a redirect to another host; npm follows it, and the sha512 still pins the bytes). Options considered and not taken: publishing the tree to the registry under our scope (we would be republishing someone else's package), and bundling it into httpd and network (about 90 MB unpacked per tarball).

## Also open

- The shrinkwrap names `https://registry.npmjs.org/`. The same tarball is published to GitHub Packages, and an updater whose `registry` is a private mirror refuses it (every `resolved` must start with the updater's own `registry`, and npm ci now fetches each URL as named, `--replace-registry-host=never`). Either the updater accepts the npmjs URLs when it fetches through its mirror (the sha512 still pins every byte), or mirror operators need releases made with `--registry <mirror>`.
