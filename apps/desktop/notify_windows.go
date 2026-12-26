//go:build windows

package main

import (
	"os"
	"path/filepath"

	toast "git.sr.ht/~jackmordaunt/go-toast/v2"
)

func sendDesktopToast(title, body, convID string) error {
	args := ""
	if convID != "" {
		args = "imtree:conv=" + convID
	}
	iconPath := filepath.Join(os.TempDir(), "imtree-tray-icon.ico")
	if _, err := os.Stat(iconPath); err != nil {
		iconPath = ""
	}
	n := toast.Notification{
		AppID:               "imtree",
		Title:               title,
		Body:                body,
		Icon:                iconPath,
		ActivationArguments: args,
	}
	return n.Push()
}
