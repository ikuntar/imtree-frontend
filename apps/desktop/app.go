package main

import (
	"context"
	_ "embed"
	"errors"
	"os"
	"path/filepath"
	"strconv"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"imtreefrontend/desktop/internal/engine"
)

// 公网证书路线(ECS + Let's Encrypt IP 证书)的根:ISRG Root X1(公开根,不是秘密)。
// 自签路线由用户在配对时选一个 root_ca.crt(走 PickCAFile)。
//
//go:embed ca/isrg-root-x1.pem
var isrgRootPEM []byte

// App 是暴露给界面的壳层 API(`window.go.main.App.*`)。
//
// 只做"配对/起停引擎/开放映射",转发全在 pkg/imtreeclient(经 internal/engine 封装)。
type App struct {
	ctx context.Context
	mgr *engine.Manager
}

// EngineStatus 是给界面看的状态快照(不含凭据)。字段名与 internal/engine.Status 一致。
type EngineStatus = engine.Status

func NewApp() *App {
	a := &App{}
	a.mgr = engine.New(func(ev engine.Event) {
		if a.ctx == nil {
			return
		}
		runtime.EventsEmit(a.ctx, "engine:event", ev)
		if ev.Kind == "status" || ev.Kind == "state" {
			runtime.EventsEmit(a.ctx, "engine:status", a.mgr.Status())
		}
	})
	return a
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	runtime.EventsEmit(ctx, "engine:status", a.mgr.Status())
}

func (a *App) shutdown(_ context.Context) {
	a.mgr.Stop()
}

// EngineStatus 返回当前引擎状态。
func (a *App) EngineStatus() EngineStatus { return a.mgr.Status() }

// StartEngine 用一次性配对口令(L1)拉起引擎。
//
// cloud:   云端节点隧道口 host:port(默认 8445);
// caMode:  "public"(内置 ISRG Root X1)| "self"(用 caPath 指定的 root_ca.crt);
// caPath:  自签路线时用户选的 PEM 路径;
// code:    网页"发配对口令"拿到的明文(一次性);
// mappings: service_id → 本地端口("0" 或空 = 自动分配)。
func (a *App) StartEngine(cloud, caMode, caPath, code string, mappings map[string]string) (EngineStatus, error) {
	var caPEM []byte
	switch caMode {
	case "", "public":
		caPEM = isrgRootPEM
	case "self":
		b, err := os.ReadFile(caPath)
		if err != nil {
			return a.mgr.Status(), errors.New("读不到根 CA 文件: " + err.Error())
		}
		caPEM = b
	default:
		return a.mgr.Status(), errors.New("未知的证书模式: " + caMode)
	}
	return a.mgr.Start(engine.Config{
		Cloud:      cloud,
		CAPEM:      caPEM,
		L1:         code,
		DeviceName: "Windows 桌面端",
		Mappings:   mappings,
		StatePath:  statePath(),
	})
}

// StopEngine 停止引擎(幂等)。
func (a *App) StopEngine() { a.mgr.Stop() }

// PickCAFile 让用户挑一个 root_ca.crt(自签路线用)。
func (a *App) PickCAFile() (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "选择云端根 CA(root_ca.crt)",
		Filters: []runtime.FileFilter{
			{DisplayName: "证书 (*.crt;*.pem)", Pattern: "*.crt;*.pem"},
		},
	})
}

// OpenLocalMapping 用系统默认浏览器打开本地映射(浏览器页面里点 localhost 会被混合内容拦)。
func (a *App) OpenLocalMapping(port int) error {
	if port <= 0 || port > 65535 {
		return errors.New("端口不合法")
	}
	runtime.BrowserOpenURL(a.ctx, "http://127.0.0.1:"+strconv.Itoa(port)+"/")
	return nil
}

// DefaultCloud 给界面的默认云端地址:**云端帧地址 8444**(与网页用的 8443 同主机)。
// 注意不是 8445 —— 8445 是节点 mTLS 隧道,只收持客户端证书的节点;引擎在这儿会被
// "tls: certificate required" 拒掉(自动化测试踩到过)。
func (a *App) DefaultCloud(httpsHost string) string {
	return httpsHost + ":8444"
}

// statePath 引擎状态文件位置(%APPDATA%\imtree\engine.json):
// 存设备号/私钥/refresh,跨重启稳定。TODO(M6):换成 Windows 凭据库(DPAPI)。
func statePath() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = "."
	}
	base := filepath.Join(dir, "imtree")
	_ = os.MkdirAll(base, 0o700)
	return filepath.Join(base, "engine.json")
}
