package engine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeRunner 模拟引擎:阻塞到 ctx 取消,便于测状态机。
type fakeRunner struct {
	started chan struct{}
	err     error
	mu      sync.Mutex
}

func (f *fakeRunner) Run(ctx context.Context) error {
	if f.started != nil {
		close(f.started)
	}
	<-ctx.Done()
	return f.err
}

func withFake(t *testing.T, r *fakeRunner) *Manager {
	t.Helper()
	m := New(nil)
	m.newRunner = func(cfg Config, emit func(Event)) runner {
		// 模拟引擎上线事件
		go func() {
			time.Sleep(10 * time.Millisecond)
			emit(Event{Kind: "state", State: "online"})
		}()
		return r
	}
	return m
}

func TestStartStopLifecycle(t *testing.T) {
	r := &fakeRunner{started: make(chan struct{})}
	m := withFake(t, r)
	st, err := m.Start(Config{Cloud: "127.0.0.1:8445", L1: "CODE"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if !st.Running || st.Cloud != "127.0.0.1:8445" {
		t.Fatalf("启动状态不对: %+v", st)
	}
	<-r.started
	time.Sleep(30 * time.Millisecond)
	if got := m.Status().State; got != "online" {
		t.Fatalf("状态应推进到 online,得到 %q", got)
	}
	m.Stop()
	if m.Status().Running {
		t.Fatal("Stop 之后仍是 running")
	}
	m.Stop() // 幂等:不应 panic
}

func TestStartTwiceRejected(t *testing.T) {
	m := withFake(t, &fakeRunner{})
	if _, err := m.Start(Config{Cloud: "c:1", L1: "X"}); err != nil {
		t.Fatalf("首次启动应成功: %v", err)
	}
	defer m.Stop()
	if _, err := m.Start(Config{Cloud: "c:1", L1: "X"}); err == nil {
		t.Fatal("重复启动应被拒(否则旧映射端口会悬空)")
	}
}

func TestMissingParams(t *testing.T) {
	m := New(nil)
	if _, err := m.Start(Config{}); err == nil {
		t.Fatal("缺云端地址应报错")
	}
	if _, err := m.Start(Config{Cloud: "c:1"}); err == nil {
		t.Fatal("既没口令也没设备号应报错")
	}
}

// immediateErrRunner:启动即失败(模拟云端不可达/TLS 校验失败)。
type immediateErrRunner struct{ err error }

func (f immediateErrRunner) Run(context.Context) error { return f.err }

func TestRunErrorRecorded(t *testing.T) {
	m := New(nil)
	m.newRunner = func(cfg Config, emit func(Event)) runner {
		return immediateErrRunner{err: errors.New("隧道断了")}
	}
	if _, err := m.Start(Config{Cloud: "c:1", L1: "X"}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if m.Status().LastErr != "" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("引擎退出错误没有记到状态里")
}

// fakeMapper 同时实现 runner 与 mapper:验证"运行期按需映射"的状态维护。
type fakeMapper struct {
	fakeRunner
	mu     sync.Mutex
	mapped map[string]string
	failOn string
}

func (f *fakeMapper) Map(serviceID string, port int) (string, error) {
	return f.MapBind(serviceID, port, "127.0.0.1")
}

func (f *fakeMapper) MapBind(serviceID string, port int, host string) (string, error) {
	if serviceID == f.failOn {
		return "", errors.New("listen tcp 127.0.0.1:port: bind: address already in use")
	}
	addr := host + ":" + strconv.Itoa(port)
	if port == 0 {
		addr = host + ":41000"
	}
	f.mu.Lock()
	if f.mapped == nil {
		f.mapped = map[string]string{}
	}
	f.mapped[serviceID] = addr
	f.mu.Unlock()
	return addr, nil
}

func (f *fakeMapper) Unmap(serviceID string) error {
	f.mu.Lock()
	delete(f.mapped, serviceID)
	f.mu.Unlock()
	return nil
}

func TestMapOnDemandAndUnmap(t *testing.T) {
	m := New(nil)
	fm := &fakeMapper{}
	m.newRunner = func(cfg Config, emit func(Event)) runner { return fm }

	if _, err := m.Map("node:webdav", 0); err == nil {
		t.Fatal("引擎未运行时映射应当报错")
	}
	if _, err := m.Start(Config{Cloud: "127.0.0.1:8444", L1: "code"}); err != nil {
		t.Fatalf("start: %v", err)
	}

	addr, err := m.Map("node:webdav", 18080)
	if err != nil || addr != "127.0.0.1:18080" {
		t.Fatalf("map: addr=%q err=%v", addr, err)
	}
	if got := m.Status().Addrs["node:webdav"]; got != addr {
		t.Fatalf("状态里没有映射地址: %q", got)
	}

	if err := m.Unmap("node:webdav"); err != nil {
		t.Fatalf("unmap: %v", err)
	}
	if _, ok := m.Status().Addrs["node:webdav"]; ok {
		t.Fatal("解映射后状态里仍留有地址")
	}
}

func TestMapLAN(t *testing.T) {
	m := New(nil)
	fm := &fakeMapper{}
	m.newRunner = func(cfg Config, emit func(Event)) runner { return fm }
	if _, err := m.Start(Config{Cloud: "127.0.0.1:8444", L1: "code"}); err != nil {
		t.Fatalf("start: %v", err)
	}
	addr, err := m.MapLAN("node:webdav", 0)
	if err != nil {
		t.Fatalf("MapLAN: %v", err)
	}
	if !strings.HasPrefix(addr, "0.0.0.0:") {
		t.Fatalf("MapLAN 应回 0.0.0.0:<port>,实际 %q", addr)
	}
	if got := m.Status().Addrs["node:webdav"]; got != addr {
		t.Fatalf("状态里没有 LAN 地址: %q", got)
	}
}

func TestMapPortConflictKeepsExisting(t *testing.T) {
	m := New(nil)
	fm := &fakeMapper{failOn: "node:busy"}
	m.newRunner = func(cfg Config, emit func(Event)) runner { return fm }
	if _, err := m.Start(Config{Cloud: "127.0.0.1:8444", L1: "code"}); err != nil {
		t.Fatalf("start: %v", err)
	}
	if _, err := m.Map("node:busy", 18080); err == nil {
		t.Fatal("端口冲突应当返回错误")
	}
	if _, ok := m.Status().Addrs["node:busy"]; ok {
		t.Fatal("失败时不应写状态")
	}
}

func TestStatusDeepCopyRace(t *testing.T) {
	m := New(nil)
	fm := &fakeMapper{}
	m.newRunner = func(cfg Config, emit func(Event)) runner { return fm }
	inMap := map[string]string{"node:init": "0"}
	st, err := m.Start(Config{Cloud: "127.0.0.1:8444", L1: "code", Mappings: inMap})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	inMap["mutated"] = "9999"
	st.Addrs["mutated"] = "bad"

	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			snap := m.Status()
			snap.Addrs["caller"] = strconv.Itoa(i)
			if snap.Mappings != nil {
				snap.Mappings["caller"] = "1"
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			_, _ = m.Map("node:s"+strconv.Itoa(i%5), 0)
			_ = m.Unmap("node:s" + strconv.Itoa(i%5))
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			m.emit(Event{Kind: "mapping", ServiceID: "node:ev", LocalAddr: "127.0.0.1:1000"})
		}
	}()
	wg.Wait()
	if _, ok := m.Status().Mappings["mutated"]; ok {
		t.Fatal("输入 Mappings 外部修改不应污染内部状态")
	}
	m.Stop()
}

func TestStartWithPersistedStateWithoutL1(t *testing.T) {
	dir := t.TempDir()
	statePath := filepath.Join(dir, "engine.json")
	raw, _ := json.Marshal(map[string]string{
		"device_id":     "eng-abcd",
		"refresh_token": "ref-1234",
	})
	if err := os.WriteFile(statePath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	m := withFake(t, &fakeRunner{started: make(chan struct{})})
	st, err := m.Start(Config{Cloud: "127.0.0.1:8444", StatePath: statePath})
	if err != nil {
		t.Fatalf("有持久化 engine.json 时不应强求 L1: %v", err)
	}
	if !st.Running {
		t.Fatal("期望引擎已进入 Running")
	}
	m.Stop()
}
