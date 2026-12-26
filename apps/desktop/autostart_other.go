//go:build !windows

package main

func getAutoStartEnabled() bool { return false }

func setAutoStartEnabled(_ bool) error { return nil }
