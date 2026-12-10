package proxy

import (
	"crypto/x509"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 自签 TLS 后端:证明反代能用 pin 的根 CA 连上"OS 不信任"的服务器。
func TestProxyForwardsWithPinnedCA(t *testing.T) {
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Origin"); got != "" {
			t.Errorf("Origin 应被剥掉,得到 %q", got)
		}
		w.Header().Set("Retry-After", "3")
		_, _ = io.WriteString(w, "hello-from-backend")
	}))
	defer backend.Close()

	// 取后端证书自签的根(httptest 用的是它自己的自签叶,当根用)
	leaf := backend.Certificate()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})
	if _, err := x509.ParseCertificate(leaf.Raw); err != nil {
		t.Fatalf("证书解析失败: %v", err)
	}

	p, err := Start(nil, backend.URL, caPEM)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	req, _ := http.NewRequest(http.MethodGet, p.URL+"/v1/me", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("Authorization", "Bearer test-token")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("通过反代请求失败: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if string(body) != "hello-from-backend" {
		t.Fatalf("内容不对: %q", body)
	}
	if got := res.Header.Get("Access-Control-Allow-Origin"); got != "http://wails.localhost" {
		t.Fatalf("CORS 头没回显 Origin: %q", got)
	}
	if got := res.Header.Get("Access-Control-Expose-Headers"); !strings.Contains(got, "Retry-After") {
		t.Fatalf("Expose-Headers 缺 Retry-After: %q", got)
	}
}

func TestPreflightHandledLocally(t *testing.T) {
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("预检不该打到后端")
	}))
	defer backend.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: backend.Certificate().Raw})
	p, err := Start(nil, backend.URL, caPEM)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	req, _ := http.NewRequest(http.MethodOptions, p.URL+"/v1/convs", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("Access-Control-Request-Method", "GET")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("预检失败: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("预检应 204,得到 %d", res.StatusCode)
	}
	if got := res.Header.Get("Access-Control-Allow-Headers"); !strings.Contains(got, "Authorization") {
		t.Fatalf("预检没放行 Authorization: %q", got)
	}
}

func TestRejectsBadBackend(t *testing.T) {
	if _, err := Start(nil, "ftp://x", nil); err == nil {
		t.Fatal("非 http(s) 后端应被拒")
	}
	if _, err := Start(nil, "https://127.0.0.1:1", []byte("not a pem")); err == nil {
		t.Fatal("非法 CA 应被拒")
	}
}

func TestProxyRejectsUnknownOriginAndStripsInternalHeaders(t *testing.T) {
	var sawExtraOrigin bool
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Imtree-Origin") != "" {
			sawExtraOrigin = true
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer backend.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: backend.Certificate().Raw})
	p, err := Start(nil, backend.URL, caPEM)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	// 1) 恶意 Origin 的预检、GET、WS 升级全部 403 且无 ACAO 头
	for _, tc := range []struct {
		method string
		path   string
		ws     bool
	}{
		{http.MethodOptions, "/v1/me", false},
		{http.MethodGet, "/v1/me", false},
		{http.MethodGet, "/ws", true},
	} {
		req, _ := http.NewRequest(tc.method, p.URL+tc.path, nil)
		req.Header.Set("Origin", "https://evil.example")
		if tc.ws {
			req.Header.Set("Upgrade", "websocket")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s 未知 Origin 应 403,实际 %d", tc.method, tc.path, res.StatusCode)
		}
		if got := res.Header.Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("拒绝时不得返回 ACAO 头,实际 %q", got)
		}
	}

	// 2) 白名单 Origin 放行且后端收不到 X-Imtree-Origin
	req, _ := http.NewRequest(http.MethodGet, p.URL+"/v1/me", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Access-Control-Allow-Origin") != "http://wails.localhost" {
		t.Fatalf("白名单 Origin 应 200 并回显,实际 %d ACAO=%q", res.StatusCode, res.Header.Get("Access-Control-Allow-Origin"))
	}
	if sawExtraOrigin {
		t.Fatal("后端不应收到内部头 X-Imtree-Origin")
	}
}

// 固定端口:Android WebView 的 origin 必须稳定,否则每次启动都换 origin → 登录态全丢。
func TestStartWithAddrBindsFixedLoopbackPort(t *testing.T) {
	// 先占一个随机端口再释放,拿到一个大概率仍空闲的固定端口
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("探测端口失败: %v", err)
	}
	addr := probe.Addr().String()
	if err := probe.Close(); err != nil {
		t.Fatalf("释放探测端口失败: %v", err)
	}

	p, err := StartWithAddr(addr, nil, "", nil, nil)
	if err != nil {
		t.Fatalf("StartWithAddr(%q): %v", addr, err)
	}
	defer p.Close()

	if want := "http://" + addr; p.URL != want {
		t.Fatalf("应监听固定端口 %s,实际 %s", want, p.URL)
	}
	res, err := http.Get(p.URL + "/")
	if err != nil {
		t.Fatalf("固定端口上的服务不可用: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("未配置静态资源时应 404,实际 %d", res.StatusCode)
	}
}

// 固定端口被占用(旧进程残留)时必须退回随机端口,不能起不来。
func TestStartWithAddrFallsBackWhenPortBusy(t *testing.T) {
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("占位监听失败: %v", err)
	}
	defer busy.Close()
	addr := busy.Addr().String()

	p, err := StartWithAddr(addr, nil, "", nil, nil)
	if err != nil {
		t.Fatalf("端口被占用时应回退而不是失败: %v", err)
	}
	defer p.Close()

	if p.URL == "http://"+addr {
		t.Fatalf("端口被占用却报告监听同一地址: %s", p.URL)
	}
	res, err := http.Get(p.URL + "/")
	if err != nil {
		t.Fatalf("回退后的服务不可用: %v", err)
	}
	res.Body.Close()
}

// 这个反代握着后端信任并回 CORS:只能听回环,绝不能暴露到局域网。
func TestStartWithAddrRejectsNonLoopback(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:47821", "[::]:47821", "192.168.1.10:47821", "example.com:47821", "不是地址"} {
		if _, err := StartWithAddr(addr, nil, "", nil, nil); err == nil {
			t.Fatalf("%q 不是回环监听,应被拒绝", addr)
		}
	}
}
