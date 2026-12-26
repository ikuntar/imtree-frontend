//go:build windows

package main

import (
	"fmt"
	"os"

	"golang.org/x/sys/windows/registry"
)

const (
	autostartRegPath = `Software\Microsoft\Windows\CurrentVersion\Run`
	autostartRegName = "imtree"
)

func getAutoStartEnabled() bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, autostartRegPath, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer k.Close()
	val, _, err := k.GetStringValue(autostartRegName)
	return err == nil && val != ""
}

func setAutoStartEnabled(enable bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, autostartRegPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if !enable {
		err := k.DeleteValue(autostartRegName)
		if err == registry.ErrNotExist {
			return nil
		}
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := fmt.Sprintf("\"%s\" --minimized", exe)
	return k.SetStringValue(autostartRegName, cmd)
}
