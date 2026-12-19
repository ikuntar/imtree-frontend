package mount

import (
	"encoding/json"
	"encoding/xml"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"
)

// davMultistatus 只取 PROPFIND 里需要的字段(href / 是否目录 / 大小 / 修改时间)。
type davMultistatus struct {
	Responses []struct {
		Href  string `xml:"href"`
		Props []struct {
			Prop struct {
				ResourceType struct {
					Collection *struct{} `xml:"collection"`
				} `xml:"resourcetype"`
				Length string `xml:"getcontentlength"`
				MTime  string `xml:"getlastmodified"`
			} `xml:"prop"`
		} `xml:"propstat"`
	} `xml:"response"`
}

var browseClient = &http.Client{Timeout: 15 * time.Second}

var multiHref = regexp.MustCompile(`(?s)<[^>]*href[^>]*>([^<]+)</[^>]*href>`)

// serveList 用 PROPFIND 列目录(浏览器不能发 PROPFIND,所以在壳里代劳)。
//
// p=/               → 聚合根本身:列出所有挂载前缀(不发上游请求)
// p=/docs/          → 转发 PROPFIND 给 docs 的上游
// p=/docs/sub/deep/ → 上游看到 /sub/deep(去掉挂载前缀),href 再补回完整层级
func (s *Server) serveList(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("p")
	if p == "" {
		p = "/"
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	// path.Clean 本身不会让根路径越界,但显式拒绝 .. 段,避免绕过挂载前缀。
	for _, part := range strings.Split(p, "/") {
		if part == ".." {
			http.Error(w, "路径不能包含 ..", http.StatusBadRequest)
			return
		}
	}
	p = path.Clean(p)

	seg := strings.SplitN(strings.TrimPrefix(p, "/"), "/", 2)[0]
	if seg == "" {
		s.serveRootList(w, p)
		return
	}
	s.mu.RLock()
	rp := s.specs[seg]
	s.mu.RUnlock()
	if rp == nil {
		http.Error(w, "no such mount", http.StatusNotFound)
		return
	}
	up, upstreamPath := s.splitPrefix(p)
	upstreamPath = path.Clean(upstreamPath)

	body := `<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>`
	preq, err := http.NewRequestWithContext(r.Context(), "PROPFIND", "http://"+up+upstreamPath, strings.NewReader(body))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	preq.Header.Set("Depth", "1")
	preq.Header.Set("content-type", "application/xml")
	resp, err := browseClient.Do(preq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))

	out := make([]ListEntry, 0, 16)
	var ms davMultistatus
	if xml.Unmarshal(raw, &ms) == nil && len(ms.Responses) > 0 {
		for _, r := range ms.Responses {
			e, ok := listEntry(seg, p, upstreamPath, r.Href)
			if !ok {
				continue
			}
			for _, ps := range r.Props {
				if ps.Prop.ResourceType.Collection != nil {
					e.Dir = true
					if !strings.HasSuffix(e.Href, "/") {
						e.Href += "/"
					}
				}
				if ps.Prop.MTime != "" {
					if ts, err := http.ParseTime(ps.Prop.MTime); err == nil {
						e.MTime = ts.Format(time.RFC3339)
					}
				}
				if ps.Prop.Length != "" {
					var n int64
					for _, c := range ps.Prop.Length {
						if c >= '0' && c <= '9' {
							n = n*10 + int64(c-'0')
						}
					}
					e.Size = n
				}
			}
			out = append(out, e)
		}
	} else {
		// 上游不返回 XML(例如测试用的普通 HTTP 服务):退回解析 href 文本
		for _, m := range multiHref.FindAllStringSubmatch(string(raw), -1) {
			e, ok := listEntry(seg, p, upstreamPath, strings.TrimSpace(m[1]))
			if !ok {
				continue
			}
			out = append(out, e)
		}
	}
	writeList(w, p, out)
}

// serveRootList 列出聚合根下的全部挂载点(内置浏览从 /__list?p=/ 进入)。
func (s *Server) serveRootList(w http.ResponseWriter, p string) {
	s.mu.RLock()
	order := append([]string(nil), s.order...)
	s.mu.RUnlock()
	out := make([]ListEntry, 0, len(order))
	for _, name := range order {
		out = append(out, ListEntry{Name: name, Dir: true, Href: "/" + name + "/"})
	}
	writeList(w, p, out)
}

// listEntry 把上游 href 映射成聚合根下的 ListEntry;返回 false 表示这是
// 当前目录自身的条目(上游 Depth:1 一定包含它),必须跳过。
func listEntry(seg, p, upstreamPath, href string) (ListEntry, bool) {
	cleaned, ok := davHrefPath(href, upstreamPath)
	if !ok || isSelfPath(cleaned, upstreamPath, p) {
		return ListEntry{}, false
	}
	dir := strings.HasSuffix(href, "/")
	name := path.Base(strings.TrimSuffix(cleaned, "/"))
	if name == "" || name == "/" || name == "." || name == ".." {
		return ListEntry{}, false
	}
	hrefPath := cleaned
	if dir && !strings.HasSuffix(hrefPath, "/") {
		hrefPath += "/"
	}
	// 保留完整层级并补回挂载前缀;Href 是 URL,按段转义(空格等)。
	full := (&url.URL{Path: "/" + seg + hrefPath}).EscapedPath()
	return ListEntry{Name: name, Dir: dir, Href: full}, true
}

// davHrefPath 把上游 href(可能是绝对 URL、百分号转义或相对路径)规整成
// 以 / 开头的干净路径(已解转义)。相对 href 按当前上游目录解析。
func davHrefPath(href, upstreamPath string) (string, bool) {
	href = strings.TrimSpace(href)
	if href == "" {
		return "", false
	}
	abs := strings.HasPrefix(href, "/")
	if u, err := url.Parse(href); err == nil {
		if u.Host != "" {
			abs = true
		}
		if u.Path != "" {
			href = u.Path
		}
	} else if unescaped, err := url.PathUnescape(href); err == nil {
		href = unescaped
	}
	if !abs {
		href = path.Join(upstreamPath, href)
	}
	return path.Clean("/" + strings.TrimPrefix(href, "/")), true
}

// isSelfPath 判断 href 是否就是正在列出的目录:上游可能返回上游视角的路径,
// 也可能(某些实现)返回带挂载前缀的路径,两种都按自身条目处理。
func isSelfPath(candidate, upstreamPath, p string) bool {
	c := pathKey(candidate)
	return c == pathKey(upstreamPath) || c == pathKey(p)
}

func pathKey(p string) string {
	p = strings.TrimSuffix(p, "/")
	if p == "" {
		return "/"
	}
	return p
}

// writeList 统一排序/编码:nil 也要输出 [] 而不是 null。
func writeList(w http.ResponseWriter, p string, out []ListEntry) {
	sort.Slice(out, func(i, j int) bool {
		if out[i].Dir != out[j].Dir {
			return out[i].Dir
		}
		return out[i].Name < out[j].Name
	})
	w.Header().Set("content-type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"path": p, "entries": out})
}

// splitPrefix 把 /docs/a/b 拆成 ("127.0.0.1:port", "/a/b")。
func (s *Server) splitPrefix(p string) (string, string) {
	seg := strings.SplitN(strings.TrimPrefix(p, "/"), "/", 2)[0]
	s.mu.RLock()
	up := s.upstreams[seg]
	s.mu.RUnlock()
	rest := strings.TrimPrefix(strings.TrimPrefix(p, "/"+seg), "/")
	return up, "/" + rest
}
