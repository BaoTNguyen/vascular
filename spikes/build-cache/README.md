# Spike: Rust build cache for sandboxes

Throwaway. This is the harness for comparing build caches. The decision so far
is to try Cargo's shared `build-dir` first, mounted into each sandbox with
overlayfs. That setup has not been tested yet.

## Run

Install the tools into a private directory, not globally:

```bash
cargo install --root /some/dir sccache kache
cargo install --root /some/dir zccache --features zccache-bin,daemon-bin
```

Then replay 20 commits of a repo and summarize the results:

```bash
T=/some/dir/bin SRC=/path/to/rust-repo setsid -w ./replay.sh kache false
python3 -I analyze.py out/replay/
```

`replay.sh` takes a tool (`none`, `kache`, `sccache`, `zccache` or `builddir`),
a debug-info level (`2`, `line-tables-only` or `false`) and an optional size
cap such as `400MiB`. Each commit gets a fresh clone at a fixed path, then
`cargo build` and `cargo test --no-run`. Results and caches go to `out/`,
which is gitignored.

Two traps:

- Run the script under `setsid -w`. Kache's daemon shutdown signals the
  caller's process group, which kills the shell that started it.
- Compare speed across tools, not hit rates. Each tool counts hits in its
  own unit, so their percentages don't line up.

## Results (2026-12-06, pulse-rust, 20 commits, 12 CPUs, single run)

| Tool | Warm median (no debug info) | Warm p95 (no debug info) | 20-commit total (no debug info) | Cache size, no debug info | Cache size, full debug info | Size cap held? |
|---|---|---|---|---|---|---|
| None | 6.94 s | 7.12 s | 132 s | — | — | — |
| Kache 2.4.0 | 0.51 s | 4.16 s | 28 s | 0.8 GB | 5.6 GB | No |
| Cargo `build-dir` | 1.26 s | 3.69 s | 35 s | 584 MB | 3.4 GB | No cap exists |
| sccache 0.20.1 | 1.87 s | 4.74 s | 51 s | 91 MB | 129 MB | Yes |
| zccache 1.15.25 | 2.00 s | 4.90 s | 53 s | 530 MB | 1.2 GB | No |

## Overlay test (2026-12-06)

`overlay.sh fill <commit>` runs the trusted build, writing to the shared
build-dir. `overlay.sh sandbox <commit>` runs a sandbox build over a read-only
overlay of it. Both builds run in `heart-agent:vascular` at the same paths.

**Result: it works.** After two trusted fill passes:

- Sandbox builds of the same commit and of the next commit reused all 145
  dependency crates. They recompiled only `pulse` itself (its library and its
  test target), which is expected because a fresh clone gives every source
  file a new timestamp.
- Each sandbox build took 5.2 s, against 44 s for the cold fill. Builds inside
  this container are several times slower than on the host, so compare
  ratios, not seconds.
- The read-only layer was byte-for-byte unchanged afterwards, checked by size
  and mtime of every file.
- Each run wrote 84 MB to its upper layer.
- Earlier, two sandboxes built concurrently over the same read-only layer
  without blocking each other.

**Why the fill runs twice:**

- Cargo stamped `serde_core`'s dep-info file with a whole-second mtime
  (`.000000000`).
- The build script wrote `out/private.rs` 0.4 s later in that same second, so
  the output looked newer than the build.
- As a result, every sandbox rebuilt `serde_core` and the 7 crates that depend
  on it.
- A second fill pass rebuilds them once, and after that they stay fresh.

This race comes from Cargo and the timing of the build, not from the overlay.
The mtimes read the same on the host and through the overlay. A writable
build-dir can hit the same race.

To diagnose: `cargo build -v` prints a "Dirty" line with the reason for every
rebuild.

**Not settled yet:**

- **The uid mapping.** Docker shows the host's uid-1000 files as root inside
  the container, so the test runs as container root. Production needs the
  agent's uid to own the lower layer.
- **Overlay mounts.** Unprivileged user namespaces are disabled on this host
  (`kernel.apparmor_restrict_unprivileged_userns=1`). A Docker `local` volume
  of type `overlay` failed with "no such file". heartd will have to do the
  mount itself, as root.

## Next

1. Fix the uid mapping, then let heartd mount the overlay per sandbox.
2. Rerun the replay table against the overlay setup, inside the sandbox
   image, for all the tools.
