# Wails v2.17.0 (imtree vendored patch)

Vendored because Go forbids `-overlay` replacement of files under `GOMODCACHE` and the upstream fix
(PR wailsapp/wails#6748 for issue #6745) is not in a release. The module content is
`github.com/wailsapp/wails/v2@v2.17.0` with one Windows-only patch:

- `internal/frontend/desktop/windows/focus.go` (new) + `frontend.go`, `window.go`,
  `winc/w32/user32.go`: defer/retry WebView focus while the host window is disabled by a native
  dialog and route `MoveFocus` through the controller so a refused move is logged instead of
  calling `os.Exit(1)` from go-webview2. Without this, closing a native file picker on Windows
  exits the app (issue #6745).

Re-apply the same changes when upgrading Wails (`wails.json`/go.mod): copy the new v2 release,
apply the upstream PR #6748 diff, and remove unused `pkg/templates`, `cmd`, `test`, `tools`.
