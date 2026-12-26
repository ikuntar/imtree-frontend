//go:build !windows

package main

type trayController struct{}

func startTray(_, _ func()) *trayController { return &trayController{} }

func (tc *trayController) stop() {}

func bringWindowToFront() {}
