package engine

import (
	"context"
	"errors"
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
