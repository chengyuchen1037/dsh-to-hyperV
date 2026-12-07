# Contributing to `dsh-to-hyperv`

Thank you for contributing to `dsh-to-hyperv`. Focused bug fixes, security hardening, guest/host compatibility improvements, accessibility enhancements, and bilingual documentation updates are welcome.

## Before you start

- Search existing issues and pull requests first.
- For protocol changes (`vsock:5001–5005`), capability-gateway semantics, or UI layout changes, open an issue first describing the motivation and boundary impact.
- Never include machine-local paths, drive letters, usernames, hostnames, private LAN IP addresses, credentials, or unredacted screenshots in code, tests, commit messages, or pull requests (see [AGENT.md](AGENT.md)).
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup

Requires Node.js `>= 24.9.0` and npm. Building the native Windows helper, `9p2000.L` file server, and Linux guest agent from source requires Go `>= 1.24`.

```sh
git clone https://github.com/chengyuchen1037/dsh-to-hyperV.git
cd dsh-to-hyperV
git config core.hooksPath .githooks
npm ci
npm run check
```

Useful commands:

| Command | Purpose |
| :--- | :--- |
| `npm run check` | TypeScript check + Node test suite + host/client esbuild + Prettier check + privacy scan |
| `npm test` | Run all unit and integration tests (`test/**/*.test.ts`) |
| `npm run build` | Build `dist/index.js` (host) and `dist/client.js` (browser module) |
| `npm run assets` | Regenerate bilingual SVG banners and architecture diagrams in `docs/assets/` |
| `npm run format` | Format TypeScript, scripts, locale JSON, and `package.json` with Prettier |
| `npm run privacy` | Scan tracked and non-ignored files for local paths, private IPs, secrets, or binary artifacts |
| `node scripts/build-runtime.mjs` | Cross-compile `DshToHypervHelper.exe`, `hv-fsd.exe`, and `hv-guest-agent` into `runtime/bin/` |

`dist/`, `runtime/bin/`, and `.hyperv-data/` are git-ignored. `dist/index.js` and `dist/client.js` are built automatically via `prepare` / `prepublishOnly`.

## Architecture & module boundaries

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [SECURITY.md](SECURITY.md) before modifying runtime boundaries:

- `src/shared/` must remain pure ESM with zero external runtime dependencies and no DOM or Node-only APIs.
- `src/host/` integrates with DSH services via `ctx.inject` / `ctx.get`, never calls `setEncoding()` on `EnvironmentChannel.input` (binary v8 framing!), and keeps all `/hyperv/api/*` HTTP routes gated behind fail-closed `ctx.connection.requestRejection(req)`.
- `src/client/` imports only `react` from the host module table at runtime, scopes CSS classes under `hv_`, inherits `--dsw-alias-*` Light/Dark tokens, and respects `prefers-reduced-motion`.
- `runtime/win32-helper/` and `runtime/linux-guest/` are pure Go (`CGO_ENABLED=0`) compiled with `-trimpath -ldflags="-s -w"`.

## Pull request checklist

- [ ] Change is focused and includes regression test coverage in `test/` or `runtime/win32-helper/**/*_test.go`.
- [ ] `npm run check` passes completely.
- [ ] Go tests pass (`cd runtime/win32-helper && go test ./...`) if Go files were touched.
- [ ] Bilingual documentation (`README.md`, `README.en.md`, `docs/DETAIL.zh.md`, `docs/DETAIL.md`) is updated in sync.
- [ ] `docs/DETAIL*.md` uses pure Markdown (no raw HTML tags or `#` anchor links) and `assets/...` relative image paths.
- [ ] Any updated screenshots have all local drive letters, storage paths, local/private IP addresses, and host hardware specs irreversibly mosaic-redacted.
