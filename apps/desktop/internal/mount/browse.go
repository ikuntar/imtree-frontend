package mount

import (
	"encoding/json"
	"time"
	"encoding/xml"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
)

// davMultistatus 只取 PROPFIND 里需要的字段(href / 是否目录 / 大小)。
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

var multiHref = regexp.MustCompile(`(?s)<[^>]*href[^>]*>([^<]+)</[^>]*href>`)

// serveList 用 PROPFIND 列目录(浏览器不能发 PROPFIND,所以在壳里代劳)。
func (s *Server) serveList(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("p")
	if p == "" {
		p = "/"
	}
	seg := strings.SplitN(strings.TrimPrefix(p, "/"), "/", 2)[0]
	s.mu.RLock()
	rp := s.specs[seg]
	s.mu.RUnlock()
	if rp == nil {
		http.Error(w, "no such mount", http.StatusNotFound)
		return
	}
	up, rest := s.splitPrefix(p)
	body := `<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/></D:prop></D:propfind>`
	preq, err := http.NewRequest("PROPFIND", "http://"+up+rest, strings.NewReader(body))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	preq.Header.Set("Depth", "1")
	preq.Header.Set("content-type", "application/xml")
	resp, err := http.DefaultClient.Do(preq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))

	out := make([]ListEntry, 0, 16)
	var ms davMultistatus
	if xml.Unmarshal(raw, &ms) == nil && len(ms.Responses) > 0 {
		self := strings.TrimSuffix(p, "/")
		for _, r := range ms.Responses {
			href := r.Href
			name := strings.TrimSuffix(pathBase(href), "/")
			full := strings.TrimSuffix(href, "/")
			if full == self || name == "" {
				continue
			}
			e := ListEntry{Name: name, Href: "/" + seg + "/" + name}
			for _, ps := range r.Props {
				if ps.Prop.ResourceType.Collection != nil {
					e.Dir = true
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
			href := strings.TrimSpace(m[1])
			name := strings.TrimSuffix(pathBase(href), "/")
			if name == "" || strings.HasSuffix(href, "/") && strings.TrimSuffix(href, "/") == strings.TrimSuffix(p, "/") {
				continue
			}
			out = append(out, ListEntry{Name: name, Dir: strings.HasSuffix(href, "/"), Href: "/" + seg + "/" + name})
		}
	}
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

func pathBase(p string) string {
	p = strings.TrimSuffix(p, "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}
