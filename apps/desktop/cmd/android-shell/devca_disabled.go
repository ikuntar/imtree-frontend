//go:build !devca

package main

// Release/默认构建不含开发根 CA，且禁止仅转发模式连接回环/私网地址。
var devRootCA []byte

const isDebugBuild = false
