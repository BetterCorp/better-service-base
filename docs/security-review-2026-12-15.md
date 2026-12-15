# Security review — 15 December 2026

Baseline: local snapshot `84f9f070e002c50cc7ee5cd313c35f8c6ffbd61b`
(`security(deps): patch Go and serde_json advisories (#226)`), on the existing
`dot/BSB-better-service-base-c23f465ad069` branch. This is a shallow checkout
with no local master ref; remote master freshness and older commit diffs could
not be verified. No GitHub actions or publication were performed.

## Finding and fixes

**Medium — native publishers can disclose files outside the project.**
Plugin documentation metadata flowed into filesystem reads and then public
Registry upload bodies without project containment:

| Runtime | Evidence / fixed code | Regression coverage |
| --- | --- | --- |
| Python | `python/src/bsb/registry_client.py:228`, previously joined metadata paths directly to the project root and eagerly read README; `python/src/bsb/publication_files.py:7` now validates and bounds reads. | `python/tests/test_publication_files.py`; `python/tests/test_registry_client.py` |
| Go | `go/tooling/registry.go:255`, previously accepted absolute documentation paths and used `os.ReadFile`; `readDocumentation` now uses `os.OpenRoot` to confine resolution. | `go/tooling/registry_test.go:13` |
| .NET | `dotnet/BSB/Tooling/BsbCli.cs:103`, previously used `Path.GetFullPath` without containment; now delegates to the opened-handle reader in `dotnet/BSB/Tooling/PublicationFiles.cs`. | `dotnet/tests/RuntimeTests/Program.cs:362` |
| Rust | `rust/cli/src/tooling.rs:301`, previously passed `cwd.join(path)` directly to the bounded reader; now reads the validated handle from `rust/cli/src/publication_files.rs`. | Inline `publication_tests` in `rust/cli/src/tooling.rs` and helper tests |

Absolute paths, traversal, and symlink escapes could unintentionally publish a
readable external file when the owner publishes a plugin. This requires an
authorized publish operation; it is not an unauthenticated remote file reader.
Tests use harmless fixture text. Python and Go also bound documentation reads
before accumulating the full file; Python limits the file count to 20 and skips
all documentation reads for Vault publication. .NET now enforces a 1,000,000-byte
UTF-8 limit while reading, before decoding. Ordinary project-relative files
remain supported. All four native publishers reject documentation links,
including links whose targets stay inside the project.
The subsequent opened-handle hardening and its platform limits are detailed
below; pathname checks alone are not treated as concurrent containment.

## Comparison and review coverage

Compared with `docs/security-review-2026-11.md`,
`docs/dependency-review.md`, and the available baseline commit subject:

- The November Node publication-path fix was not applied to these four native
  publishers. This change extends that boundary to their documentation reads.
- Source checks of Vault session/CSRF handling, password verification and runtime
  binding, Registry authorization/publication validation and image visibility,
  Node plugin loading/bootstrap, native HTTP origin/redirect handling, encrypted
  Vault caches, container users, and pinned CI actions found no additional
  source-backed fix justified in this pass. This is source review, not live
  authentication, broker, container, or end-to-end testing.
- November's unknown-runtime audit-capacity issue has since changed:
  `vault.ts:1337` shares unknown-key throttling and `vault.ts:1862` aggregates audit
  failures by five-minute bucket. The file Registry now has a persistent compact
  index (`db/file.ts:621`), although metadata filtering still traverses index
  records. Neither older issue should be repeated as if its original
  implementation were unchanged.
- Dependency versions have advanced since the November report. No downgrade,
  speculative dependency override, or audit suppression was added. Current
  advisories could not be queried, so this review cannot declare dependencies
  vulnerability-free. Existing mutable base-image tags and image-scanning/SBOM
  follow-ups still require a coordinated release change.

## Verification and blockers

Passed:

- `python3 python/tests/test_publication_files.py`: **5 tests**, covering valid
  files, optional missing entries, parent/absolute/file-link/directory-link
  escapes, internal/dangling links, oversize files and directories.
- `python3 -m compileall -q python/src python/tests`.
- `npm run ws:check-lockfiles`.
- `node --check nodejs/entrypoint.js`, `sh -n nodejs/entrypoint.sh`,
  `bash -n scripts/test-container-permissions.sh`.
- Go edits formatted with `gofmt`; scoped `git diff --check` passes.

Unavailable or blocked:

- Full Python suite/integration regression: neither pytest nor pip is installed.
- Node build/base tests: dependencies absent (`tsc`, `cross-env` missing).
  The dependency-free runner regression also fails because sandboxed Node
  subprocess creation returns `spawnSync node EPERM`.
- npm advisory audit: registry DNS fails with `EAI_AGAIN`. Other live dependency
  audits cannot run without their tools/dependencies/network.
- Go tests/vet/govulncheck: installed Go binary cannot find GOROOT.
- Rust tests/clippy/audit: cargo toolchain unavailable.
- .NET build/runtime tests/NuGet audit: dotnet toolchain unavailable.
- Container builds/permission tests: Docker daemon socket access denied.
- Older history/master freshness: shallow checkout, no local master ref.
- Staging/commit: `git add` fails creating `.git/index.lock` because `.git` is
  read-only. Git also has no configured author identity or signing key. No commit
  was created; changes remain unstaged. An unsigned commit or invented identity
  would violate the supplied account policy.

Implementation, regression, and dependency files are listed in the finding and
follow-up sections. Pre-existing
`.claude` and `plugins/nodejs/demo-todo-app/.env.axiom.example` changes were left
untouched. The latter is denied by the filesystem policy; diff checks were
scoped to this review's files.

## PR #227 follow-up — optional documentation compatibility

Verified the review concern against local baseline source: Python skipped missing
configured documentation entries before containment was introduced. A missing
entry in a later plugin must not introduce a new exception after an earlier
plugin has uploaded. Python now opts into `missing_ok=True` only for optional
documentation reads and README fallback. Missing files and missing parent
directories return no content; traversal is rejected before checking existence,
and links (including dangling links and linked parent directories), directories,
and oversized files still raise. Empty existing configured files remain present
entries, preserving Python's prior behavior.

The baseline Go, .NET and Rust publishers already required configured files and
the default README. Those missing-file errors are preserved instead of silently
weakening their documentation requirements. Their regression cases now cover
missing files/parents as well as symlinks, directories and size limits. Go and
Rust now reject internal and dangling documentation links too; .NET already
rejected existing internal links. Go/.NET also explicitly reject parent traversal
components even when normalization would land inside the project.

Follow-up validation: the five dependency-free Python filesystem tests pass.
All six parameter combinations of the new multi-plugin publisher regression
pass when running the actual publisher function body with build/network/metadata
stubbed and without importing the unavailable SDK dependencies. Cases cover a
missing entry on the second plugin, a missing parent mixed with an existing file,
and no configured entries, each with and without README fallback. This isolated
check supplements the checked-in pytest integration test; it is not a full SDK
integration run. Targeted pytest, Go, Rust and .NET commands were attempted and
remain unavailable for the toolchain reasons above. Python compilation and
scoped whitespace checks also pass. No GitHub operation or publication was made.

## PR #227 follow-up — opened-file races and .NET byte limits

Confirmed against the current code: Python, Rust and .NET previously checked
pathnames and then reopened them for reading. A concurrent replacement could
therefore invalidate the earlier checks. .NET also used unbounded
`ReadAllTextAsync` with a character limit that admitted more than 1,000,000 UTF-8
bytes. These are medium-severity publication confidentiality/resource findings,
requiring concurrent local tree modification or oversized publication inputs.

- Python `python/src/bsb/publication_files.py` now opens the root and every parent
  relative to its already-opened directory descriptor, with `O_NOFOLLOW` and
  `O_DIRECTORY` where supported. The final descriptor uses no-follow/nonblocking
  flags; `fstat` checks regular-file type, and at most 1,000,001 bytes are read
  from that same open file. Descriptor cleanup covers failures and optional
  missing entries. `missing_ok=True` still skips genuine missing files/parents;
  symlink and non-directory failures are not swallowed.
- Rust `rust/cli/src/publication_files.rs` similarly uses descriptor-relative
  no-follow `openat` on Unix and checks the resulting `File` metadata. The bounded
  async reader in `rust/cli/src/tooling.rs` consumes that File without reopening
  a path. `rust/cli/src/lib.rs` registers the helper; `rust/cli/Cargo.toml` and
  `Cargo.lock` add a direct reference to the already-locked `libc` crate for
  platform-correct open flags. No package version was refreshed.
- .NET `dotnet/BSB/Tooling/PublicationFiles.cs` uses directory-handle-relative
  no-follow opens on Linux x86/x64, and validates attributes on the final handle.
  Windows uses `FILE_FLAG_OPEN_REPARSE_POINT`, read-only sharing, and checks the
  actual final handle path before reading. Other Linux architectures validate
  the opened handle's `/proc/self/fd` target and recheck path components. The
  helper reads directly with `RandomAccess.ReadAsync`: at most 1,000,001 bytes
  total, independent of stat-reported size or later file growth. Oversize is
  rejected before strict UTF-8 decoding. `BsbCli.cs` delegates to this helper.

Limits: these changes do not claim portable, complete filesystem sandboxing.
Python platforms without descriptor-relative no-follow support use pre/post
component checks plus opened-file identity checks. Non-Unix Rust uses final-link
no-follow on Windows and compares handle/path size and modification metadata;
those comparisons are weaker than inode identity and cannot prove containment.
.NET on platforms without native handle-path support uses component revalidation
and a pinned handle only. These fallback paths retain concurrent ancestor/ABA
replacement risks. Windows native-handle checks and Unix paths outside this
Linux environment have not been executed here. Descriptor walking pins opened
directories/files, but does not stop mutation of an already-opened inode, hard
links, mount changes, or relocation of opened directories. The project root and
its ancestors during the initial root open remain trusted. Deployments needing
a filesystem sandbox must isolate the publisher from concurrent untrusted tree
writers; these protections alone do not provide that isolation.

Latest checks:

- **Passed:** nine dependency-free Python tests, including deterministic final
  symlink replacement before open, parent replacement after its directory opens,
  file replacement after open, UTF-8 byte boundaries, and missing-entry behavior.
- **Passed:** all six isolated multi-plugin regression cases, executing the
  publisher body with build/network/metadata stubbed; Python compilation; scoped
  whitespace checks. TOML parsing verifies the new libc reference resolves to
  the single existing lockfile entry; this does not replace Cargo validation.
- Added Rust opened-file replacement coverage and .NET exact/multibyte byte-limit,
  replacement-after-open and growth-after-open checks in the existing runtime
  tests. These **could not run**: cargo and dotnet are absent. Targeted pytest is
  also unavailable because pytest is not installed. No claim is made that the
  Rust/.NET code compiled or their tests passed in this environment.

Files touched in this follow-up: the Python reader and its filesystem tests;
the .NET reader helper, `BsbCli.cs` and `RuntimeTests/Program.cs`; the Rust reader
helper, `tooling.rs`, `lib.rs`, CLI manifest and root lockfile; and this report.
Earlier unrelated workspace changes were preserved. Nothing was published.
