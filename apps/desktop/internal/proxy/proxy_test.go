package proxy

import (
	"bufio"
	"bytes"
	"crypto/x509"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// --- 日志捕获:logLine 支持注入 io.Writer,测试不碰真实 proxy.log ---------------

// safeBuffer 是并发安全的日志接收端:收尾日志由请求 goroutine 在响应之后才写。
type safeBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *safeBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *safeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// captureLog 把 logLine 出口改到内存;t.Cleanup 恢复 nil,避免污染后续用例。
func captureLog(t *testing.T) *safeBuffer {
	t.Helper()
	buf := &safeBuffer{}
	logWriter = buf
	t.Cleanup(func() { logWriter = nil })
	return buf
}

// waitLog 轮询等到某段日志出现(日志可能比响应晚一步落盘)。
func waitLog(t *testing.T, b *safeBuffer, substr string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		cur := b.String()
		if strings.Contains(cur, substr) {
			return cur
		}
		if time.Now().After(deadline) {
			t.Fatalf("等不到日志 %q,实际日志:\n%s", substr, cur)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// 把 httptest 的自签叶证书当根用(与既有用例一致)。
func testCACert(srv *httptest.Server) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
}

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

// 后端用 Host 生成对外链接(qr_url / 临时分享)：反代必须把 Host 换成真实后端地址，
// 否则桌面/Android 壳里生成的链接是 127.0.0.1:<本机随机端口>，手机打不开。
func TestProxyRewritesHostToBackend(t *testing.T) {
	gotHost := make(chan string, 1)
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost <- r.Host
		_, _ = io.WriteString(w, "ok")
	}))
	defer backend.Close()
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: backend.Certificate().Raw})
	p, err := Start(nil, backend.URL, caPEM)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	res, err := http.Get(p.URL + "/v1/me")
	if err != nil {
		t.Fatalf("通过反代请求失败: %v", err)
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)

	want := strings.TrimPrefix(backend.URL, "https://")
	select {
	case got := <-gotHost:
		if got != want {
			t.Fatalf("后端看到的 Host = %q，期望 %q", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("后端没收到请求")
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

// (a) 普通 HTTP:日志要有方法/路径,且绝不能漏出凭据。
func TestProxyLogsPlainHTTPWithoutSecrets(t *testing.T) {
	logs := captureLog(t)

	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	defer backend.Close()

	p, err := Start(nil, backend.URL, testCACert(backend))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	req, _ := http.NewRequest(http.MethodGet, p.URL+"/v1/me", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("Authorization", "Bearer super-secret-token")
	req.Header.Set("Cookie", "session=deadbeef")
	req.Header.Set("X-Imtree-Shell-Token", "shell-secret")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK || string(body) != "ok" {
		t.Fatalf("应 200+ok,实际 %d %q", res.StatusCode, body)
	}

	out := waitLog(t, logs, "-> 200")
	if !strings.Contains(out, "GET /v1/me") {
		t.Fatalf("日志缺方法/路径:\n%s", out)
	}
	// 红线:凭据与请求体绝不进日志
	for _, secret := range []string{"super-secret-token", "deadbeef", "shell-secret"} {
		if strings.Contains(out, secret) {
			t.Fatalf("日志泄漏了敏感字段 %q:\n%s", secret, out)
		}
	}
}

// (b) WS 升级成功:后端自己 Hijack 回 101,客户端手写升级请求,验证 101 + 双向透传 + 日志。
func TestProxyWebSocketUpgradeHijack(t *testing.T) {
	logs := captureLog(t)

	const (
		pingPayload = "ping!"
		pongPayload = "pong!"
	)
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "want websocket", http.StatusBadRequest)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Error("后端 ResponseWriter 不支持 Hijack")
			return
		}
		conn, brw, err := hj.Hijack()
		if err != nil {
			t.Errorf("后端 Hijack: %v", err)
			return
		}
		defer conn.Close()
		if _, err := brw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); err != nil {
			t.Errorf("后端写 101: %v", err)
			return
		}
		if err := brw.Flush(); err != nil {
			t.Errorf("后端 flush 101: %v", err)
			return
		}
		buf := make([]byte, len(pingPayload))
		if _, err := io.ReadFull(brw, buf); err != nil {
			t.Errorf("后端读 payload: %v", err)
			return
		}
		if string(buf) != pingPayload {
			t.Errorf("后端收到 %q,期望 %q", buf, pingPayload)
			return
		}
		if _, err := brw.WriteString(pongPayload); err != nil {
			t.Errorf("后端写 pong: %v", err)
			return
		}
		_ = brw.Flush()
	}))
	defer backend.Close()

	p, err := Start(nil, backend.URL, testCACert(backend))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	addr := strings.TrimPrefix(p.URL, "http://")
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("拨号反代失败: %v", err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatalf("设置超时: %v", err)
	}

	// 手写 WS 升级请求(不引 gorilla,这条路径要覆盖的就是裸 HTTP 升级)
	reqText := "GET /ws HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(reqText)); err != nil {
		t.Fatalf("写升级请求: %v", err)
	}

	br := bufio.NewReader(conn)
	res, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatalf("读升级响应: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("应 101 Switching Protocols,实际 %d", res.StatusCode)
	}
	if got := res.Header.Get("Upgrade"); !strings.EqualFold(got, "websocket") {
		t.Fatalf("101 响应缺 Upgrade: websocket,实际 %q", got)
	}

	// 双向固定字节:客户端 -> 后端 -> 客户端
	if _, err := conn.Write([]byte(pingPayload)); err != nil {
		t.Fatalf("写 payload: %v", err)
	}
	got := make([]byte, len(pongPayload))
	if _, err := io.ReadFull(br, got); err != nil {
		t.Fatalf("读 pong: %v", err)
	}
	if string(got) != pongPayload {
		t.Fatalf("透传内容不对: %q", got)
	}
	_ = conn.Close()

	out := waitLog(t, logs, "-> 101")
	for _, want := range []string{"WS HIJACK GET /ws", "hijacked=true", "status=101"} {
		if !strings.Contains(out, want) {
			t.Fatalf("日志缺 %q:\n%s", want, out)
		}
	}
}

// (c) 上游不可达:ErrorHandler 记 PROXY ERR 并回 502(不能 200 也不能挂死)。
func TestProxyUpstreamUnreachableLogsAnd502(t *testing.T) {
	logs := captureLog(t)

	p, err := Start(nil, "https://127.0.0.1:1", nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	req, _ := http.NewRequest(http.MethodGet, p.URL+"/v1/me", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("Authorization", "Bearer must-not-appear")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("上游不可达应 502,实际 %d", res.StatusCode)
	}

	out := waitLog(t, logs, "-> 502")
	if !strings.Contains(out, "PROXY ERR") || !strings.Contains(out, "GET /v1/me") {
		t.Fatalf("缺 PROXY ERR 或方法/路径:\n%s", out)
	}
	if strings.Contains(out, "must-not-appear") {
		t.Fatalf("日志泄漏了鉴权头内容:\n%s", out)
	}
}

func TestProxyHostGuardSecurityHeadersAndClearBackend(t *testing.T) {
	backend := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	}))
	defer backend.Close()

	p, err := Start(nil, backend.URL, testCACert(backend))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer p.Close()

	// 1) DNS Rebinding: 非回环 Host 头必须返回 403
	req, _ := http.NewRequest(http.MethodGet, p.URL+"/v1/me", nil)
	req.Host = "evil.example:47821"
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("非回环 Host 应 403, 实际 %d", res.StatusCode)
	}

	// 2) 非回环 http:// 后端被 ValidateBackendURL 拒绝
	if err := ValidateBackendURL("http://evil.example:8443"); err == nil {
		t.Fatal("非回环 http:// 应被拒绝")
	}
	if err := ValidateBackendURL("http://127.0.0.1:8443"); err != nil {
		t.Fatalf("回环 http:// 应允许: %v", err)
	}

	// 3) ClearBackend 后 /v1/me 应返回 502
	p.ClearBackend()
	res2, err := http.Get(p.URL + "/v1/me")
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode != http.StatusBadGateway {
		t.Fatalf("ClearBackend 后应 502, 实际 %d", res2.StatusCode)
	}

	// 4) DefaultCloudAddr 兼容 IPv6
	if got := DefaultCloudAddr("https://[::1]:8443", "8444"); got != "[::1]:8444" {
		t.Fatalf("IPv6 DefaultCloudAddr 不对: %q", got)
	}
	if got := DefaultCloudAddr("example.com:8443", "8444"); got != "example.com:8444" {
		t.Fatalf("域名 DefaultCloudAddr 不对: %q", got)
	}
}
