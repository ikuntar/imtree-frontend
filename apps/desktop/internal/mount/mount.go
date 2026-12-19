// Package mount 把"多个共享目录"聚合成**一个**本地 WebDAV 根,供 Windows 挂成一个盘符。
//
// 为什么需要它:Windows 盘符只有 A–Z,共享目录多了不可能一个目录一个盘符。
// 这一层在壳进程里跑一个 127.0.0.1 的聚合根:
//
//	/            → 列出所有挂载点(简单的 HTML,便于排障)
//	/<prefix>/…  → 转发到该挂载点的上游(通常是引擎映射出来的 127.0.0.1:port)
//
// WebDAV 的坑:PROPFIND 的响应里 href 是**绝对路径**(上游视角),
// 直接透传会让客户端去请求 /xxx 而不是 /<prefix>/xxx;所以这里对流式响应做
// 一次 href 前缀重写(只改 <D:href>/… 这类以 / 开头的值),Location 头同理。
package mount

import (
	"bytes"
	"crypto/subtle"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var xmlHrefSlash = regexp.MustCompile(`(?i)(<[^>\s]*:?href\b[^>]*>)/`)

func isAllowedMountOrigin(origin string) bool {
	switch origin {
	case "http://wails.localhost", "https://wails.localhost", "wails://wails":
		return true
	}
	return false
}

// Spec 是一个挂载点:前缀(单段,如 "docs")与上游(如 "127.0.0.1:44502")。
type Spec struct {
	Prefix   string `json:"prefix"`
	Upstream string `json:"upstream"`
}

func isLoopbackUpstream(upstream string) bool {
	h, p, err := net.SplitHostPort(strings.TrimSpace(upstream))
	if err != nil {
		return false
	}
	port, err := strconv.Atoi(p)
	if err != nil || port < 1 || port > 65535 {
		return false
	}
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func isAllowedMountHost(reqHost, boundPort string) bool {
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

// Server 是聚合根。
type Server struct {
	mu             sync.RWMutex
	specs          map[string]*httputil.ReverseProxy
	upstreams      map[string]string
	order          []string
	httpSrv        *http.Server
	bound          string
	token          string
	allowUnauthDAV bool
}

// SetToken 设置本地挂载能力令牌(非空时强制校验 X-Imtree-Mount-Token)。
func (s *Server) SetToken(tok string) {
	s.mu.Lock()
	s.token = tok
	s.mu.Unlock()
}

// SetAllowUnauthDAV 仅在 Windows WebClient 挂盘符期间放行无 Origin 的 WebDAV 路径。
func (s *Server) SetAllowUnauthDAV(allow bool) {
	s.mu.Lock()
	s.allowUnauthDAV = allow
	s.mu.Unlock()
}

// New 创建聚合根(尚未监听)。
func New() *Server {
	return &Server{specs: map[string]*httputil.ReverseProxy{}, upstreams: map[string]string{}}
}

// Set 全量替换挂载点;空表表示根目录什么都不挂。
func (s *Server) Set(specs []Spec) error {
	next := map[string]*httputil.ReverseProxy{}
	ups := map[string]string{}
	order := make([]string, 0, len(specs))
	for _, sp := range specs {
		base := strings.Trim(sp.Prefix, "/")
		if base == "" || strings.Contains(base, "/") {
			return fmt.Errorf("挂载前缀必须是非空单段: %q", sp.Prefix)
		}
		if !isLoopbackUpstream(sp.Upstream) {
			return fmt.Errorf("上游地址必须是本机回环 host:port: %q", sp.Upstream)
		}
		p := base
		for idx := 2; ; idx++ {
			if _, exists := next[p]; !exists {
				break
			}
			p = fmt.Sprintf("%s-%d", base, idx)
		}
		u, err := url.Parse("http://" + sp.Upstream)
		if err != nil || u.Host == "" {
			return fmt.Errorf("上游地址非法: %q", sp.Upstream)
		}
		prefix := "/" + p
		rp := httputil.NewSingleHostReverseProxy(u)
		rp.Transport = &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
			ResponseHeaderTimeout: 30 * time.Second,
			IdleConnTimeout:       60 * time.Second,
		}
		// 去掉前缀再转给上游:上游看到的是它自己的根路径。
		rp.Director = func(req *http.Request) {
			req.URL.Scheme = "http"
			req.URL.Host = u.Host
			req.URL.Path = strings.TrimPrefix(req.URL.Path, prefix)
			if req.URL.Path == "" {
				req.URL.Path = "/"
			}
			req.Host = u.Host
			// MOVE/COPY 的 Destination 是绝对地址(浏览器写的是聚合根),上游 webdav
			// 会校验"同主机",不改写就 502 Bad Gateway。
			if d := req.Header.Get("Destination"); d != "" {
				if du, err := url.Parse(d); err == nil {
					du.Scheme = "http"
					du.Host = u.Host
					du.Path = strings.TrimPrefix(du.Path, prefix)
					if du.Path == "" {
						du.Path = "/"
					}
					req.Header.Set("Destination", du.String())
				}
			}
		}
		rp.ModifyResponse = func(resp *http.Response) error {
			return rewrite(resp, prefix)
		}
		next[p] = rp
		ups[p] = sp.Upstream
		order = append(order, p)
	}
	sort.Strings(order)
	s.mu.Lock()
	s.specs = next
	s.upstreams = ups
	s.order = order
	s.mu.Unlock()
	return nil
}

// ListEntry 是 /__list 返回的一项(界面内置浏览用)。
type ListEntry struct {
	Name  string `json:"name"`
	Dir   bool   `json:"dir"`
	Size  int64  `json:"size"`
	Href  string `json:"href"`
	MTime string `json:"mtime,omitempty"` // RFC3339(上游没给就省略)
}

// ServeHTTP 按第一段路径分发;根路径给一个可读的索引页(排障用)。
// 另外提供两个给"内置浏览"用的 JSON 端点(不依赖盘的挂载):
//   GET /__list?p=/docs/   → 列目录(PROPFIND 解析成 JSON)
//   GET /__file?p=/docs/x  → 下载文件(直接转发 GET)
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	seg := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)[0]
	s.mu.RLock()
	rp := s.specs[seg]
	order := append([]string(nil), s.order...)
	bound := s.bound
	tok := s.token
	allowUnauthDAV := s.allowUnauthDAV
	s.mu.RUnlock()

	if bound != "" {
		if _, boundPort, err := net.SplitHostPort(bound); err == nil {
			if !isAllowedMountHost(r.Host, boundPort) {
				http.Error(w, "forbidden host", http.StatusForbidden)
				return
			}
		}
	}

	// 内置浏览 CORS 收口:仅放行桌面壳白名单 Origin(无 Origin 的原生 WebClient/Go 客户端照常放行;
	// 未知网页 Origin 一律 403,阻止任意跨源页面读写删本地挂载的远程共享目录)。
	origin := r.Header.Get("Origin")
	if origin != "" {
		if !isAllowedMountOrigin(origin) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Add("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "content-type, depth, destination, overwrite, if-match, x-imtree-mount-token")
		w.Header().Set("Access-Control-Expose-Headers", "content-length, etag, last-modified")
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if tok != "" {
		provided := r.Header.Get("X-Imtree-Mount-Token")
		valid := subtle.ConstantTimeCompare([]byte(provided), []byte(tok)) == 1
		if !valid {
			webClientPath := allowUnauthDAV && origin == "" && seg != "__list" && seg != ""
			if !webClientPath {
				http.Error(w, "forbidden: missing mount token", http.StatusForbidden)
				return
			}
		}
	}
	if seg == "__list" {
		s.serveList(w, r)
		return
	}

	if seg == "" {
		w.Header().Set("content-type", "text/html; charset=utf-8")
		var b strings.Builder
		b.WriteString("<!doctype html><meta charset=utf-8><title>imtree 挂载根</title><h1>imtree 挂载根</h1><ul>")
		for _, p := range order {
			b.WriteString(`<li><a href="/` + url.PathEscape(p) + `/">` + html.EscapeString(p) + `</a></li>`)
		}
		b.WriteString("</ul>")
		_, _ = io.WriteString(w, b.String())
		return
	}
	if rp == nil {
		http.NotFound(w, r)
		return
	}
	rp.ServeHTTP(w, r)
}

// rewrite 把上游返回的绝对路径 href/Location 加上挂载前缀。
// 仅在 PROPFIND / 207 Multi-Status 的 XML 响应中改写 <href>/...,普通 GET 下载的
// .xml/.svg 文件原样流式透传不被破坏。
func rewrite(resp *http.Response, prefix string) error {
	if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") {
		resp.Header.Set("Location", prefix+loc)
	}
	isPropfind := resp.StatusCode == http.StatusMultiStatus ||
		(resp.Request != nil && resp.Request.Method == "PROPFIND")
	ct := strings.ToLower(resp.Header.Get("content-type"))
	if !isPropfind || !strings.Contains(ct, "xml") || resp.Body == nil {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	safePrefix := strings.ReplaceAll(prefix, "$", "$$")
	out := xmlHrefSlash.ReplaceAll(body, []byte("${1}"+safePrefix+"/"))
	resp.Body = io.NopCloser(bytes.NewReader(out))
	resp.ContentLength = int64(len(out))
	resp.Header.Set("Content-Length", fmt.Sprint(len(out)))
	return nil
}

// Start 在 127.0.0.1:0 起服务,返回实际地址(127.0.0.1:port)。
func (s *Server) Start() (string, error) {
	ln, err := listenLoopback()
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	s.bound = ln.Addr().String()
	s.httpSrv = &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       90 * time.Second,
	}
	srv := s.httpSrv
	s.mu.Unlock()
	go func() { _ = srv.Serve(ln) }()
	return s.bound, nil
}

// Addr 返回监听地址(未启动为空)。
func (s *Server) Addr() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.bound
}

// Stop 关闭服务(幂等)。
func (s *Server) Stop() {
	s.mu.Lock()
	srv := s.httpSrv
	s.httpSrv = nil
	s.bound = ""
	s.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}
