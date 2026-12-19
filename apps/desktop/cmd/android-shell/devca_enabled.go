//go:build devca

package main

import _ "embed"

// 开发期自签根 CA(仅 Debug 构建通过 -tags devca 嵌入;Release 构建绝不嵌入)。
//
//go:embed dev-root-ca.pem
var devRootCA []byte

const isDebugBuild = true
