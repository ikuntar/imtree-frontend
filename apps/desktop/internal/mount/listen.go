package mount

import "net"

// listenLoopback 只绑回环:聚合根是本地挂载入口,不能暴露到局域网。
func listenLoopback() (net.Listener, error) {
	return net.Listen("tcp", "127.0.0.1:0")
}
