//go:build !windows

package main

func sendDesktopToast(_, _, _ string) error {
	return nil
}
