// Package proxy 是壳的**本地回环反代**:
// 界面只连 http://127.0.0.1:<端口>(桌面壳随机;Android 固定 47821,保证 WebView origin 稳定),
// 由这里用 Go 的 TLS(信任 pin 的根 CA)去连真正的后端。
//
// 为什么需要它(2026-11 实测):
//   - 后端自签证书是 Ed25519,Windows 的证书库不接受,WebView2 也无法信任 → 直连必失败;
//   - 让用户"装一张根证书"不可接受(面向他人分发时更不可行);
//   - 壳里本来就持有根 CA 的 pin(和引擎同一套信任),把 TLS 交给 Go 是唯一零操作的路径。
//
// 顺带解决:桌面壳里页面来自 http://wails.localhost,直连后端是跨域 → 这里统一回 CORS;
// Android 端页面就由本服务提供(同源),CORS 头在那边无害但也不必要。
// WS 升级时把 Origin 去掉(后端对"带 Origin 但不在白名单"的升级会拒,原生客户端本来就不带)。
package proxy

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

const staticCSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https: wss: http://127.0.0.1:* ws://127.0.0.1:*; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"

// ValidateBackendURL 校验后端地址:仅允许 https://，或本机回环 http://。
func ValidateBackendURL(raw string) error {
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(raw), "/"))
	if err != nil || u.Host == "" {
		return fmt.Errorf("后端地址不合法: %q", raw)
	}
	if u.Scheme == "https" {
		return nil
	}
	if u.Scheme == "http" {
		h := u.Hostname()
		if h == "127.0.0.1" || h == "localhost" || h == "::1" {
			return nil
		}
		if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
			return nil
		}
		return errors.New("非回环后端地址必须使用 https://")
	}
	return errors.New("后端地址必须以 https:// 或 http://(仅本机回环) 开头")
}

// DefaultCloudAddr 从服务器地址推导默认帧端口地址(支持 URL、IPv4、域名与 IPv6 字面量)。
func DefaultCloudAddr(raw, defaultPort string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	var host string
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil {
			host = u.Hostname()
		}
	}
	if host == "" {
		if h, _, err := net.SplitHostPort(s); err == nil {
			host = h
		} else {
			host = strings.Trim(s, "[]")
		}
	}
	if host == "" {
		return ""
	}
	return net.JoinHostPort(host, defaultPort)
}

func isAllowedLoopbackHost(reqHost, boundPort string) bool {
	if reqHost == "" {
		return false
	}
	h, p, err := net.SplitHostPort(reqHost)
	if err != nil || p != boundPort {
		return false
	}
	switch strings.ToLower(h) {
	case "127.0.0.1", "localhost", "::1":
		return true
	}
	return false
}

func hostGuard(boundPort string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isAllowedLoopbackHost(r.Host, boundPort) {
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("X-Frame-Options", "DENY")
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func setSecurityHeaders(w http.ResponseWriter, withCSP bool) {
	h := w.Header()
	h.Set("X-Frame-Options", "DENY")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	if withCSP {
		h.Set("Content-Security-Policy", staticCSP)
	}
}

type ctxOriginKey struct{}

func isAllowedOrigin(origin, selfURL string) bool {
	if origin == "" {
		return false
	}
	if selfURL != "" && origin == selfURL {
		return true
	}
	switch origin {
	case "http://wails.localhost", "https://wails.localhost", "wails://wails":
		return true
	}
	return false
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	// method/path 只用于日志:WriteHeader 本身拿不到请求信息,
	// 而 Hijack 之后这条连接彻底脱离 HTTP 栈,只能靠这里补上下文。
	method   string
	path     string
	hijacked bool
}

func (s *statusRecorder) WriteHeader(code int) {
	if s.hijacked {
		return // 连接已被接管,再往 ResponseWriter 写会把 HTTP 头混进 WS 数据流
	}
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// Hijack 让 WebSocket 升级能拿到底层连接(ReverseProxy 靠它接管 101)。
// 升级成功后代理侧再也观测不到这条连接,所以在这一刻记一行日志;
// 失败也要留下 err,否则客户端只会看到“连接被重置”而日志全空。
func (s *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := s.ResponseWriter.(http.Hijacker)
	if !ok {
		err := errors.New("底层 ResponseWriter 不支持 Hijack")
		logLine("WS HIJACK ERR %s %s: %v", s.method, s.path, err)
		return nil, nil, err
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		logLine("WS HIJACK ERR %s %s: %v", s.method, s.path, err)
		return nil, nil, err
	}
	s.hijacked = true
	s.status = http.StatusSwitchingProtocols // 101 是直接写原始字节的,绕过 WriteHeader
	logLine("WS HIJACK %s %s", s.method, s.path)
	return conn, brw, nil
}

// Server 是一个只监听 127.0.0.1 的反代实例。
type Server struct {
	URL           string // 给界面用的基地址,如 http://127.0.0.1:51234
	FallbackPort  bool   // 固定端口被占用而退回随机端口时为 true
	RequestedAddr string // 请求监听的固定地址
	srv           *http.Server
	closed        atomic.Bool
	// rp 是当前生效的后端反代;nil 表示后端尚未配置(Android 上页面先起、登录时才填地址)。
	rp atomic.Pointer[httputil.ReverseProxy]
}

// ClearBackend 清空当前后端反代(登出时调用,保留静态站点服务本身)。
func (s *Server) ClearBackend() {
	if s != nil {
		s.rp.Store(nil)
	}
}

// Start 起反代:backend 形如 https://host:8443(也接受 http://,仅测试用);
// caPEM 是用来校验后端证书的根 CA(空 = 用系统信任,公网证书路线)。
// backend 允许为空:先起静态站点/控制面,之后用 SetBackend 配后端(Android 登录流程)。
func Start(staticFS fs.FS, backend string, caPEM []byte) (*Server, error) {
	return StartWith(staticFS, backend, caPEM, nil)
}

// StartWith 与 Start 相同,但允许先注册额外路由(长模式优先于 "/" 兜底):
// Android 壳把 /__shell/* 控制接口和静态站点放在同一个 origin 上。
func StartWith(staticFS fs.FS, backend string, caPEM []byte, extra func(*http.ServeMux)) (*Server, error) {
	return StartWithAddr("127.0.0.1:0", staticFS, backend, caPEM, extra)
}

// loopbackAddr 校验监听地址:空 = 随机端口;host 只允许回环。
func loopbackAddr(addr string) (string, error) {
	if strings.TrimSpace(addr) == "" {
		return "127.0.0.1:0", nil
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("监听地址不合法(要 host:port): %q", addr)
	}
	switch host {
	case "127.0.0.1", "::1", "localhost":
		return addr, nil
	default:
		return "", fmt.Errorf("只允许回环监听(127.0.0.1 / ::1 / localhost),收到: %q", host)
	}
}

// StartWithAddr 与 StartWith 相同,但可以指定本机回环监听地址(host:port)。
//
// 为什么需要固定端口:Android WebView 的 origin 就是 http://127.0.0.1:<port>,
// 端口每次启动都变 → localStorage / IndexedDB 每次都是新的空 origin,登录态永远丢。
// addr 为空用随机端口;host 必须是回环(127.0.0.1 / ::1 / localhost),否则拒绝 ——
// 这个反代持有后端信任并回 CORS,绝不能暴露到局域网。
// 固定端口被占用(上一次的进程没退干净)时退回随机端口,保证壳仍能起来。
func StartWithAddr(addr string, staticFS fs.FS, backend string, caPEM []byte, extra func(*http.ServeMux)) (*Server, error) {
	addr, err := loopbackAddr(addr)
	if err != nil {
		return nil, err
	}
	s := &Server{}
	if backend != "" {
		if err := s.SetBackend(backend, caPEM); err != nil {
			return nil, err
		}
	}

	// 静态资源:同一个 origin 提供界面 → 页面里的 fetch/ws 全部同源,
	// 不再有 CORS、Private Network Access、Origin 白名单这些坑。
	fileServer := http.FileServer(http.FS(staticFS))

	mux := http.NewServeMux()
	if extra != nil {
		extra(mux)
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		apiPath := strings.HasPrefix(p, "/v1/") || strings.HasPrefix(p, "/files") || p == "/ws"
		if !apiPath && staticFS != nil {
			setSecurityHeaders(w, true)
			// SPA:非静态文件路径一律回 index.html
			if _, err := fs.Stat(staticFS, strings.TrimPrefix(p, "/")); err != nil && p != "/" {
				r2 := r.Clone(r.Context())
				r2.URL.Path = "/"
				fileServer.ServeHTTP(w, r2)
				return
			}
			fileServer.ServeHTTP(w, r)
			return
		}
		if !apiPath {
			setSecurityHeaders(w, false)
			http.NotFound(w, r)
			return
		}
		rp := s.rp.Load()
		if rp == nil {
			http.Error(w, "后端尚未配置:先在登录页填服务器地址", http.StatusBadGateway)
			return
		}
		origin := r.Header.Get("Origin")
		if origin != "" && !isAllowedOrigin(origin, s.URL) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		if r.Method == http.MethodOptions {
			// 预检直接本地答掉,不去打扰后端
			if origin != "" {
				h := w.Header()
				h.Set("Access-Control-Allow-Origin", origin)
				h.Set("Access-Control-Allow-Credentials", "true")
				h.Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")
				h.Set("Access-Control-Allow-Headers", "Authorization,Content-Type,Range,If-None-Match")
				h.Set("Access-Control-Max-Age", "600")
				h.Add("Vary", "Origin")
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// 通过请求 Context 把已校验 Origin 传给 ModifyResponse(不向后端写任何 X-* 头)
		if origin != "" {
			r = r.WithContext(context.WithValue(r.Context(), ctxOriginKey{}, origin))
		}
		up := r.Header.Get("Upgrade")
		isWS := strings.EqualFold(up, "websocket")
		start := time.Now()
		if isWS {
			// 升级开始就记:成功升级后这条连接脱离 HTTP 栈,之后只有 Hijack 日志能说明结果。
			logLine("WS START %s %s upgrade=%q", r.Method, r.URL.Path, up)
		}
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK, method: r.Method, path: r.URL.Path}
		rp.ServeHTTP(rec, r)
		if isWS {
			logLine("WS END %s %s hijacked=%t status=%d took=%s",
				r.Method, r.URL.Path, rec.hijacked, rec.status, time.Since(start).Round(time.Millisecond))
		}
		logLine("%s %s upgrade=%q -> %d", r.Method, r.URL.Path, up, rec.status)
	})

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if addr == "127.0.0.1:0" {
			return nil, fmt.Errorf("本地反代监听失败: %w", err)
		}
		// 固定端口被占用(旧进程残留/另一个实例):退回随机端口,壳仍可用
		logLine("固定端口 %s 绑定失败(%v),退回随机端口", addr, err)
		s.FallbackPort = true
		s.RequestedAddr = addr
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, fmt.Errorf("本地反代监听失败: %w", err)
		}
	}
	s.URL = "http://" + ln.Addr().String()
	_, boundPort, _ := net.SplitHostPort(ln.Addr().String())
	s.srv = &http.Server{Handler: hostGuard(boundPort, mux), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		_ = s.srv.Serve(ln) // 关闭时返回 ErrServerClosed,忽略
	}()
	return s, nil
}

// SetBackend 配置/切换后端(Android 上登录时才知道地址)。调用后立即生效。
func (s *Server) SetBackend(backend string, caPEM []byte) error {
	if err := ValidateBackendURL(backend); err != nil {
		return err
	}
	target, err := url.Parse(strings.TrimRight(strings.TrimSpace(backend), "/"))
	if err != nil || target.Host == "" {
		return fmt.Errorf("后端地址不合法: %q", backend)
	}

	rp := httputil.NewSingleHostReverseProxy(target)
	rp.FlushInterval = 100 * time.Millisecond // 流式(下载/上传)不憋着
	// 去掉 WebView 的 Origin/Referer:后端按 allowed_origins 校验 WS 升级,
	// 原生客户端(引擎/CLI)本来就不带 Origin,这里保持一致。
	origDirector := rp.Director
	rp.Director = func(r *http.Request) {
		origDirector(r)
		// 后端会用 r.Host 生成对外链接（扫码登录 qr_url、临时分享 /s#ticket 的 public 基地址）：
		// 不改写会得到 127.0.0.1:<本机反代端口>，手机扫到的链接不可达。
		r.Host = target.Host
		r.Header.Del("Origin")
		r.Header.Del("Referer")
		r.Header.Del("Cookie")
	}

	if target.Scheme == "https" {
		tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: target.Hostname()}
		if len(caPEM) > 0 {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(caPEM) {
				return errors.New("根 CA 解析失败(不是合法 PEM)")
			}
			tlsCfg.RootCAs = pool
		}
		rp.Transport = &http.Transport{
			TLSClientConfig:    tlsCfg,
			ForceAttemptHTTP2:  false,
			DisableCompression: true,
			MaxIdleConns:       32,
			IdleConnTimeout:    90 * time.Second,
		}
	}

	// 上游一切失败都从这里出去:拨号失败、TLS 校验失败、WS 升级被拒(后端回非 101 /
	// 协议不匹配 / 不可 Hijack)。只记 method/path/Upgrade/err —— 绝不碰
	// Authorization / Cookie / X-Imtree-Shell-Token / 请求体。
	rp.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		rec, _ := w.(*statusRecorder)
		hijacked := rec != nil && rec.hijacked
		logLine("PROXY ERR %s %s upgrade=%q hijacked=%t err=%v",
			r.Method, r.URL.Path, r.Header.Get("Upgrade"), hijacked, err)
		if hijacked {
			return // 连接已被接管:再写 HTTP 响应会污染 WS 数据流
		}
		http.Error(w, "bad gateway: 后端不可达或升级被拒", http.StatusBadGateway)
	}

	// CORS:桌面壳页面来源是 http://wails.localhost,而接口在 127.0.0.1:<port> → 跨域。
	// Android 同源,这些头不会造成影响。
	rp.ModifyResponse = func(res *http.Response) error {
		origin, _ := res.Request.Context().Value(ctxOriginKey{}).(string)
		if origin == "" {
			return nil
		}
		h := res.Header
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Credentials", "true")
		h.Set("Access-Control-Expose-Headers", "Retry-After, ETag, Content-Range, Content-Length")
		h.Add("Vary", "Origin")
		return nil
	}

	s.rp.Store(rp)
	return nil
}

// logWriter 是诊断日志的出口:nil 表示照旧写用户配置目录下的 proxy.log;
// 测试注入 bytes.Buffer 之类断言日志内容(改完由 t.Cleanup 恢复 nil)。
var logWriter io.Writer

// logLine 写诊断日志(桌面壳 GUI 进程的 stdout 抓不到;Android 上文件写不进去就静默跳过)。
func logLine(format string, args ...any) {
	msg := time.Now().Format("15:04:05.000 ") + fmt.Sprintf(format, args...) + "\n"
	if w := logWriter; w != nil {
		_, _ = io.WriteString(w, msg)
		return
	}
	f, _ := os.OpenFile(logPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if f == nil {
		return
	}
	defer f.Close()
	_, _ = io.WriteString(f, msg)
}

// logPath 诊断日志位置(与引擎状态文件同目录)。
func logPath() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = "."
	}
	base := dir + "/imtree"
	_ = os.MkdirAll(base, 0o700)
	return base + "/proxy.log"
}

// Close 停止反代(幂等)。
func (s *Server) Close() {
	if s == nil || s.closed.Swap(true) {
		return
	}
	_ = s.srv.Close()
}
