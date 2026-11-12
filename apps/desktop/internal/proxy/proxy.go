// Package proxy 是桌面壳的**本地回环反代**:
// WebView 里的界面只连 http://127.0.0.1:<随机端口>,由这里用 Go 的 TLS(信任 pin 的根 CA)
// 去连真正的后端。
//
// 为什么需要它(2026-11 实测):
//   - 后端自签证书是 Ed25519,Windows 的证书库不接受,WebView2 也无法信任 → 直连必失败;
//   - 让用户"装一张根证书"不可接受(面向他人分发时更不可行);
//   - 壳里本来就持有根 CA 的 pin(和引擎同一套信任),把 TLS 交给 Go 是唯一零操作的路径。
//
// 顺带解决:WebView 的页面来自 http://wails.localhost,直连后端是跨域 → 这里统一回 CORS;
// WS 升级时把 Origin 去掉(后端对"带 Origin 但不在白名单"的升级会拒,原生客户端本来就不带)。
package proxy

import (
	"bufio"
	"io/fs"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"net/url"
	"strings"
	"sync/atomic"
	"time"
)

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// Hijack 让 WebSocket 升级能拿到底层连接(ReverseProxy 靠它接管 101)。
func (s *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := s.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("底层连接不支持 Hijack")
	}
	return hj.Hijack()
}

// Server 是一个只监听 127.0.0.1 的反代实例。
type Server struct {
	URL    string // 给界面用的基地址,如 http://127.0.0.1:51234
	srv    *http.Server
	closed atomic.Bool
}

// Start 起反代:backend 形如 https://host:8443(也接受 http://,仅测试用);
// caPEM 是用来校验后端证书的根 CA(空 = 用系统信任,公网证书路线)。
func Start(staticFS fs.FS, backend string, caPEM []byte) (*Server, error) {
	target, err := url.Parse(strings.TrimRight(backend, "/"))
	if err != nil || target.Host == "" {
		return nil, fmt.Errorf("后端地址不合法: %q", backend)
	}
	if target.Scheme != "https" && target.Scheme != "http" {
		return nil, errors.New("后端地址必须以 http:// 或 https:// 开头")
	}

	rp := httputil.NewSingleHostReverseProxy(target)
	rp.FlushInterval = 100 * time.Millisecond // 流式(下载/上传)不憋着
	// 去掉 WebView 的 Origin/Referer:后端按 allowed_origins 校验 WS 升级,
	// 原生客户端(引擎/CLI)本来就不带 Origin,这里保持一致。
	origDirector := rp.Director
	rp.Director = func(r *http.Request) {
		origDirector(r)
		r.Header.Del("Origin")
		r.Header.Del("Referer")
		r.Header.Del("Cookie")
	}

	if target.Scheme == "https" {
		tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: target.Hostname()}
		if len(caPEM) > 0 {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(caPEM) {
				return nil, errors.New("根 CA 解析失败(不是合法 PEM)")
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

	// CORS:页面来源是 http://wails.localhost,而接口在 127.0.0.1:<port> → 跨域。
	rp.ModifyResponse = func(res *http.Response) error {
		h := res.Header
		origin := res.Request.Header.Get("X-Imtree-Origin")
		if origin == "" {
			origin = "http://wails.localhost"
		}
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Credentials", "true")
		h.Set("Access-Control-Expose-Headers", "Retry-After, ETag, Content-Range, Content-Length")
		h.Add("Vary", "Origin")
		return nil
	}

	// 诊断日志(写文件:GUI 进程的 stdout 抓不到):只记方法/路径/是否升级/状态,不落凭据
	logf, _ := os.OpenFile(logPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	logLine := func(format string, args ...any) {
		if logf != nil {
			fmt.Fprintf(logf, time.Now().Format("15:04:05.000 ")+format+"\n", args...)
		}
	}

	// 静态资源:同一个 origin 提供界面 → 页面里的 fetch/ws 全部同源,
	// 不再有 CORS、Private Network Access、Origin 白名单这些坑。
	fileServer := http.FileServer(http.FS(staticFS))

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		apiPath := strings.HasPrefix(p, "/v1/") || strings.HasPrefix(p, "/files") || p == "/ws"
		if !apiPath && staticFS != nil {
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
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodOptions {
			// 预检直接本地答掉,不去打扰后端
			h := w.Header()
			origin := r.Header.Get("Origin")
			if origin == "" {
				origin = "*"
			}
			h.Set("Access-Control-Allow-Origin", origin)
			h.Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")
			h.Set("Access-Control-Allow-Headers", "Authorization,Content-Type,Range,If-None-Match")
			h.Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		// 把原始 Origin 带进请求头,供 ModifyResponse 回显
		if o := r.Header.Get("Origin"); o != "" {
			r.Header.Set("X-Imtree-Origin", o)
		}
		up := r.Header.Get("Upgrade")
		rec := &statusRecorder{ResponseWriter: w, status: 200}
		rp.ServeHTTP(rec, r)
		logLine("%s %s upgrade=%q -> %d", r.Method, r.URL.Path, up, rec.status)
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("本地反代监听失败: %w", err)
	}
	s := &Server{
		URL: "http://" + ln.Addr().String(),
		srv: &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second},
	}
	go func() {
		_ = s.srv.Serve(ln) // 关闭时返回 ErrServerClosed,忽略
	}()
	return s, nil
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
