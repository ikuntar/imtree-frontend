package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type desktopPrefs struct {
	CloseToTray bool `json:"close_to_tray"`
}

func prefsPath() string {
	return filepath.Join(filepath.Dir(statePath()), "prefs.json")
}

func loadPrefs() desktopPrefs {
	p := desktopPrefs{CloseToTray: true}
	b, err := os.ReadFile(prefsPath())
	if err != nil {
		return p
	}
	_ = json.Unmarshal(b, &p)
	return p
}

func savePrefs(p desktopPrefs) error {
	path := prefsPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
