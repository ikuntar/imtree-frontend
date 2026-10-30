package main

import (
	"context"
	"fmt"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"imtree/pkg/imtreeclient"
)

// App 是暴露给界面的壳层 API(`window.go.main.App.*`)。
//
// 这里只做"起/停引擎 + 回报状态",转发本身全在 pkg/imtreeclient 里。
// 引擎用**独立 device_id 与独立 L1 会话**(D6/§1):与聊天会话共用 refresh 会触发
// 服务端"同 device_id 顶号 + refresh 重用"→ 全端吊销,把用户聊天端也踢掉。
type App struct {
	ctx context.Context

	mu     sync.Mutex
	engine *imtreeclient.Client
	cancel context.CancelFunc
	last   EngineStatus
}

// EngineStatus 是给界面看的引擎快照(不含任何凭据)。
type EngineStatus struct {
	Running  bool              `json:"running"`
	Cloud    string            `json:"cloud"`
	Mappings map[string]string `json:"mappings"` // service_id → 本地端口
	LastErr  string            `json:"lastErr"`
}

func NewApp() *App {
	return &App{}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.emit(EngineStatus{})
}

func (a *App) shutdown(_ context.Context) {
	a.StopEngine()
}

// EngineStatus 返回当前引擎状态(界面首屏 / 轮询都调它)。
func (a *App) EngineStatus() EngineStatus {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.last
}

// StartEngine 用一次性配对口令(L1)拉起引擎。
//
// cloud: 云端 host:port(节点隧道口);
// caPEM: 云端根 CA 的 PEM(base64 或原文由界面决定,这里收原文);
// code:  网页"发配对口令"拿到的 L1 明文(一次性);
// mappings: service_id → 本地端口(界面从 /v1/services 里挑)。
func (a *App) StartEngine(cloud, caPEM, code string, mappings map[string]string) (EngineStatus, error) {
	a.mu.Lock()
	if a.engine != nil {
		a.mu.Unlock()
		return a.EngineStatus(), fmt.Errorf("引擎已在运行:先停再起")
	}
	ctx, cancel := context.WithCancel(a.ctx)
	eng := &imtreeclient.Client{
		CloudAddr:  cloud,
		CAPEM:      []byte(caPEM),
		L1Code:     code,
		DeviceID:   "desktop-shell", // TODO(M6): 用平台 SecretStore 持久化,跨重启稳定
		DeviceName: "Windows 桌面端",
		Mappings:   mappings,
		OnEvent: func(ev imtreeclient.Event) {
			// 事件转发给界面:只发结构化字段,不带凭据
			runtime.EventsEmit(a.ctx, "engine:event", map[string]any{
				"kind":      ev.Kind,
				"state":     ev.State,
				"serviceId": ev.ServiceID,
				"localAddr": ev.LocalAddr,
				"reason":    ev.Reason,
				"ts":        ev.TS,
			})
			if ev.State != "" {
				a.mu.Lock()
				a.last.Running = ev.State != "closed"
				a.mu.Unlock()
				a.emit(a.EngineStatus())
			}
		},
	}
	a.engine = eng
	a.cancel = cancel
	st := EngineStatus{Running: true, Cloud: cloud, Mappings: mappings}
	a.last = st
	a.mu.Unlock()

	go func() {
		err := eng.Run(ctx)
		a.mu.Lock()
		a.engine = nil
		a.cancel = nil
		a.last = EngineStatus{}
		a.mu.Unlock()
		if err != nil {
			runtime.EventsEmit(a.ctx, "engine:error", err.Error())
		}
		a.emit(EngineStatus{})
	}()
	a.emit(st)
	return st, nil
}

// StopEngine 停止引擎(幂等)。
func (a *App) StopEngine() {
	a.mu.Lock()
	cancel := a.cancel
	a.cancel = nil
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// OpenLocalMapping 用系统默认浏览器打开一个本地映射(界面"打开"按钮)。
//
// 这一步只有原生端能做:浏览器页面里点 localhost 链接会受混合内容/权限限制。
func (a *App) OpenLocalMapping(port int) error {
	if port <= 0 || port > 65535 {
		return fmt.Errorf("端口不合法: %d", port)
	}
	runtime.BrowserOpenURL(a.ctx, fmt.Sprintf("http://127.0.0.1:%d/", port))
	return nil
}

func (a *App) emit(st EngineStatus) {
	if a.ctx == nil {
		return
	}
	runtime.EventsEmit(a.ctx, "engine:status", st)
}
