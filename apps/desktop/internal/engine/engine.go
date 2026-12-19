// Package engine 是桌面壳对转发引擎的封装(不依赖 Wails,可在 Linux 上跑单测)。
//
// 为什么要单独一层:Wails 的 runtime 只在 GUI 进程里可用,而"起/停引擎、状态机、
// 并发保护"这些逻辑跟 UI 无关 —— 抽出来就能用 `go test` 覆盖,不必等 Windows 真机。
//
// 边界(DESIGN-FRONTEND §1):引擎使用**独立 device_id 与独立 L1 会话**,与聊天会话分开;
// 共用 refresh 会触发服务端"同 device_id 顶号 + refresh 重用"→ 全端吊销。
package engine

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"imtree/pkg/imtreeclient"
)

// Status 是对外状态快照(不含任何凭据)。
type Status struct {
	Running  bool              `json:"running"`
	Cloud    string            `json:"cloud"`
	Mappings map[string]string `json:"mappings"` // service_id → 本地端口("0"=自动分配)
	State    string            `json:"state"`    // 引擎最近一次上报的 state(connecting/online/offline/auth_failed)
	LastErr  string            `json:"lastErr"`
	/** service_id → 实际监听地址(来自 mapping 事件);界面轮询状态即可拿到,不依赖事件通道 */
	Addrs map[string]string `json:"addrs"`
}

// cloneStatus 深拷贝状态快照里的两张 map:状态交给宿主(或并发调用方)之后,
// 引擎内部仍会继续写 Addrs/Mappings —— 共享同一张 map 就是数据竞态。
func cloneStatus(st Status) Status {
	out := st
	if st.Mappings != nil {
		out.Mappings = make(map[string]string, len(st.Mappings))
		for k, v := range st.Mappings {
			out.Mappings[k] = v
		}
	}
	if st.Addrs != nil {
		out.Addrs = make(map[string]string, len(st.Addrs))
		for k, v := range st.Addrs {
			out.Addrs[k] = v
		}
	}
	return out
}

// Config 是启动参数。
type Config struct {
	Cloud          string            // 云端 host:port(节点隧道口,默认 8445)
	CAPEM          []byte            // 根 CA PEM(公网证书路线可用 UseSystemRoots)
	L1             string            // 网页"发配对口令"拿到的一次性码
	AgentToken     string            // 临时转发 agent 凭证（forward-only；不落盘不续期）
	OnlyService    string            // forward-only：只允许映射该 service_id
	UseSystemRoots bool              // true=系统根证书（公网证书路线）
	DeviceID       string            // 稳定设备号(宿主持久化)
	DeviceName     string            // 可读设备名
	Mappings       map[string]string       // service_id → 本地端口
	StatePath      string                  // 引擎状态文件(FileStore);空=仅内存
	Store          imtreeclient.StateStore // 优先使用的加密状态存储(DPAPI/Keystore);空时回退 StatePath
}

// Event 是转发给宿主的结构化事件(字段与 imtreeclient.Event 同名,便于直接映射)。
type Event struct {
	Kind      string `json:"kind"`
	State     string `json:"state"`
	ServiceID string `json:"serviceId"`
	LocalAddr string `json:"localAddr"`
	Reason    string `json:"reason"`
	TS        int64  `json:"ts"`
}

// mapper 是"运行期按需映射"的能力(真实实现是 *imtreeclient.Client)。
// 引擎跑起来之后才允许加/减映射:端口按需占用,不预先给每个服务都开一个。
type mapper interface {
	Map(serviceID string, port int) (string, error)
	Unmap(serviceID string) error
}

// runner 是引擎的可替换内核:真实实现跑 imtreeclient.Client.Run,测试用假实现。
// 之所以抽象出来,是为了在没有 Windows/网络的机器上也能单测状态机。
type runner interface {
	Run(ctx context.Context) error
}

// Manager 管理"最多一个"引擎实例。
type Manager struct {
	mu      sync.Mutex
	current runner
	cancel  context.CancelFunc
	status  Status
	onEvent func(Event)
	// newRunner 可在测试里替换;返回的 runner 必须阻塞到 ctx 取消。
	newRunner func(cfg Config, emit func(Event)) runner
}

// New 创建 Manager;onEvent 可为 nil(无宿主订阅)。
func New(onEvent func(Event)) *Manager {
	m := &Manager{onEvent: onEvent}
	m.newRunner = func(cfg Config, emit func(Event)) runner {
		c := &imtreeclient.Client{
			CloudAddr:      cfg.Cloud,
			CAPEM:          cfg.CAPEM,
			L1Code:         cfg.L1,
			AgentToken:     cfg.AgentToken,
			OnlyService:    cfg.OnlyService,
			UseSystemRoots: cfg.UseSystemRoots,
			DeviceID:       cfg.DeviceID,
			DeviceName:     cfg.DeviceName,
			Mappings:       cfg.Mappings,
			OnEvent: func(ev imtreeclient.Event) {
				emit(Event{
					Kind:      ev.Kind,
					State:     ev.State,
					ServiceID: ev.ServiceID,
					LocalAddr: ev.LocalAddr,
					Reason:    ev.Reason,
					TS:        ev.TS,
				})
			},
		}
		if cfg.AgentToken == "" {
			if cfg.Store != nil {
				c.Store = cfg.Store
			} else if cfg.StatePath != "" {
				c.Store = imtreeclient.FileStore{Path: cfg.StatePath}
			}
		}
		return c
	}
	return m
}

// Start 启动引擎。已在运行 → 返回错误(不静默替换:替换会让旧映射端口悬空)。
func (m *Manager) Start(cfg Config) (Status, error) {
	if cfg.Cloud == "" {
		return Status{}, errors.New("云端地址不能为空")
	}
	if cfg.AgentToken == "" && cfg.L1 == "" && cfg.DeviceID == "" {
		// 重启不需要新 L1:状态文件里有 refresh/access_token/device_id 时
		// 引擎自己会续期(见 imtreeclient.session 的恢复路径)。
		persisted := false
		if cfg.Store != nil {
			if st, err := cfg.Store.Load(); err == nil && st != nil {
				persisted = st.Refresh != "" || st.AccessToken != "" || st.DeviceID != ""
			}
		} else if cfg.StatePath != "" {
			if st, err := (imtreeclient.FileStore{Path: cfg.StatePath}).Load(); err == nil && st != nil {
				persisted = st.Refresh != "" || st.AccessToken != "" || st.DeviceID != ""
			}
		}
		if !persisted {
			return Status{}, errors.New("缺少配对口令")
		}
	}
	m.mu.Lock()
	if m.current != nil {
		m.mu.Unlock()
		return m.Status(), errors.New("引擎已在运行:先停再起")
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	// 状态先置为运行中:界面可能立刻查询,不能等第一个事件。
	// cloneStatus 保证 cfg.Mappings 与引擎内部状态不共享同一张 map。
	m.status = cloneStatus(Status{Running: true, Cloud: cfg.Cloud, Mappings: cfg.Mappings, State: "connecting", Addrs: map[string]string{}})
	st := cloneStatus(m.status)
	r := m.newRunner(cfg, m.emit)
	m.current = r
	m.mu.Unlock()

	go func() {
		err := r.Run(ctx)
		m.mu.Lock()
		if m.current == r {
			m.current = nil
			m.cancel = nil
			m.status = Status{}
		}
		lastChanged := m.status
		m.mu.Unlock()
		if err != nil {
			m.emit(Event{Kind: "error", Reason: err.Error(), TS: time.Now().UnixMilli()})
		}
		m.safeEmitStatus(lastChanged)
	}()
	return st, nil
}

// Stop 停止引擎;幂等。
func (m *Manager) Stop() {
	m.mu.Lock()
	cancel := m.cancel
	m.cancel = nil
	m.current = nil
	m.status = Status{}
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.safeEmitStatus(Status{})
}

// Map 在运行中的引擎上临时开一个本地端口(port=0 由系统分配)。
// 返回实际监听地址(127.0.0.1:<port>)。端口冲突等错误原样返回,不改已有映射。
func (m *Manager) Map(serviceID string, port int) (string, error) {
	return m.mapWith(serviceID, port, "")
}

// MapLAN 是 Map 的显式局域网版本:监听 0.0.0.0,同网段设备可访问。
// 只应在用户明确打开「允许局域网访问」后调用;默认路径仍是回环。
func (m *Manager) MapLAN(serviceID string, port int) (string, error) {
	return m.mapWith(serviceID, port, imtreeclient.BindLAN)
}

type bindMapper interface {
	MapBind(serviceID string, port int, host string) (string, error)
}

func (m *Manager) mapWith(serviceID string, port int, bind string) (string, error) {
	if serviceID == "" {
		return "", errors.New("缺 service_id")
	}
	m.mu.Lock()
	cur := m.current
	m.mu.Unlock()
	if cur == nil {
		return "", errors.New("引擎未运行:先配对启动")
	}
	mp, ok := cur.(mapper)
	if !ok {
		return "", errors.New("当前引擎不支持运行期映射")
	}
	var (
		addr string
		err  error
	)
	if bind == "" {
		addr, err = mp.Map(serviceID, port)
	} else {
		bm, ok := cur.(bindMapper)
		if !ok {
			return "", errors.New("当前引擎不支持局域网监听")
		}
		addr, err = bm.MapBind(serviceID, port, bind)
	}
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	if m.status.Addrs == nil {
		m.status.Addrs = map[string]string{}
	}
	m.status.Addrs[serviceID] = addr
	if m.status.Mappings == nil {
		m.status.Mappings = map[string]string{}
	}
	m.status.Mappings[serviceID] = fmt.Sprintf("%d", port)
	m.mu.Unlock()
	return addr, nil
}

// Unmap 关掉某服务的本地端口;幂等(没映射过也算成功)。
func (m *Manager) Unmap(serviceID string) error {
	m.mu.Lock()
	cur := m.current
	m.mu.Unlock()
	if cur == nil {
		return errors.New("引擎未运行")
	}
	mp, ok := cur.(mapper)
	if !ok {
		return errors.New("当前引擎不支持运行期映射")
	}
	if err := mp.Unmap(serviceID); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.status.Addrs, serviceID)
	delete(m.status.Mappings, serviceID)
	m.mu.Unlock()
	return nil
}

// Status 返回当前状态。
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return cloneStatus(m.status)
}

// emit 处理引擎事件:更新状态里的 state,再转给宿主。
func (m *Manager) emit(ev Event) {
	m.mu.Lock()
	if ev.Kind == "state" && ev.State != "" {
		m.status.State = ev.State
		if ev.State == "auth_failed" || ev.State == "offline" {
			m.status.LastErr = ev.Reason
		}
	}
	if ev.Kind == "mapping" && ev.ServiceID != "" && ev.LocalAddr != "" {
		if m.status.Addrs == nil {
			m.status.Addrs = map[string]string{}
		}
		m.status.Addrs[ev.ServiceID] = ev.LocalAddr
	}
	if ev.Kind == "error" {
		m.status.LastErr = ev.Reason
	}
	m.mu.Unlock()
	if m.onEvent != nil {
		m.onEvent(ev)
	}
}

// safeEmitStatus 通知宿主"状态变了"(宿主自己再调 Status() 取快照;宿主 panic 不能弄死引擎)。
func (m *Manager) safeEmitStatus(st Status) {
	if m.onEvent == nil {
		return
	}
	defer func() { _ = recover() }()
	m.onEvent(Event{Kind: "status", State: st.State, TS: time.Now().UnixMilli()})
}
