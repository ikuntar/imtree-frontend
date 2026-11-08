// engine-smoke:不启动 GUI,直接把桌面壳的引擎路径跑起来(自动化测试/排障用)。
//
// 用法:
//   engine-smoke -cloud 127.0.0.1:8445 -ca root_ca.crt -code XXXX \
//                -map node-dev:webdav=0 -state /tmp/engine.json
//
// 输出:每行一个 JSON(引擎事件),便于脚本断言;收到 SIGINT/SIGTERM 退出。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"imtreefrontend/desktop/internal/engine"
)

type kvFlag map[string]string

func (m kvFlag) String() string { return fmt.Sprint(map[string]string(m)) }

func (m kvFlag) Set(v string) error {
	for _, part := range strings.Split(v, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, val, ok := strings.Cut(part, "=")
		if !ok {
			return fmt.Errorf("映射格式应为 service_id=port: %q", part)
		}
		m[k] = val
	}
	return nil
}

func main() {
	cloud := flag.String("cloud", "", "云端隧道地址 host:port")
	caPath := flag.String("ca", "", "根 CA PEM 路径")
	code := flag.String("code", "", "一次性配对口令(L1)")
	statePath := flag.String("state", "", "引擎状态文件(空=仅内存)")
	seconds := flag.Int("seconds", 30, "最长运行秒数")
	mappings := kvFlag{}
	flag.Var(mappings, "map", "服务映射 service_id=port,可重复/逗号分隔(0=自动)")
	flag.Parse()

	enc := json.NewEncoder(os.Stdout)
	emit := func(ev engine.Event) {
		_ = enc.Encode(ev) // 事件里有中文/地址;一行一个 JSON 便于宿主脚本逐行断言
	}

	caPEM, err := os.ReadFile(*caPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读 CA 失败: %v\n", err)
		os.Exit(2)
	}

	m := engine.New(emit)
	if _, err := m.Start(engine.Config{
		Cloud:      *cloud,
		CAPEM:      caPEM,
		L1:         *code,
		DeviceName: "engine-smoke",
		Mappings:   mappings,
		StatePath:  *statePath,
	}); err != nil {
		fmt.Fprintf(os.Stderr, "启动失败: %v\n", err)
		os.Exit(2)
	}
	defer m.Stop()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-sig:
	case <-time.After(time.Duration(*seconds) * time.Second):
	}
}
