package mount

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeDAV 冒充一个共享目录的上游:PROPFIND 返回绝对 href,GET 回文件名。
func fakeDAV(name string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			w.Header().Set("content-type", "application/xml; charset=utf-8")
			fmt.Fprintf(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/</D:href></D:response><D:response><D:href>/%s.txt</D:href></D:response></D:multistatus>`, name)
		default:
			io.WriteString(w, name+"@"+r.URL.Path)
		}
	}))
}

func TestAggregateRoutesAndRewrites(t *testing.T) {
	a, b := fakeDAV("a"), fakeDAV("b")
	defer a.Close()
	defer b.Close()

	s := New()
	if err := s.Set([]Spec{
		{Prefix: "docs", Upstream: strings.TrimPrefix(a.URL, "http://")},
		{Prefix: "media", Upstream: strings.TrimPrefix(b.URL, "http://")},
	}); err != nil {
		t.Fatalf("set: %v", err)
	}
	addr, err := s.Start()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Stop()

	// 1) 路由:前缀决定去哪个上游,且上游看到的是去掉前缀后的路径
	resp, err := http.Get("http://" + addr + "/docs/x")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if got := string(body); got != "a@/x" {
		t.Fatalf("路由/去前缀不对: %q", got)
	}

	// 2) PROPFIND 的 href 必须补上前缀,否则客户端会去请求根路径
	req, _ := http.NewRequest("PROPFIND", "http://"+addr+"/media/", nil)
	req.Header.Set("Depth", "1")
	resp2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("propfind: %v", err)
	}
	xml, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if !strings.Contains(string(xml), "/media/b.txt") {
		t.Fatalf("href 没补前缀: %s", xml)
	}

	// 3) 未知前缀 → 404(不能落到别的挂载点)
	if r, _ := http.Get("http://" + addr + "/nope/"); r != nil && r.StatusCode != 404 {
		t.Fatalf("未知前缀应 404,实际 %d", r.StatusCode)
	}
}

func TestListEndpoint(t *testing.T) {
	a := fakeDAV("a")
	defer a.Close()
	s := New()
	if err := s.Set([]Spec{{Prefix: "docs", Upstream: strings.TrimPrefix(a.URL, "http://")}}); err != nil {
		t.Fatalf("set: %v", err)
	}
	addr, err := s.Start()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Stop()

	resp, err := http.Get("http://" + addr + "/__list?p=/docs/")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	defer resp.Body.Close()
	var got struct {
		Entries []ListEntry `json:"entries"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Entries) == 0 || got.Entries[0].Name != "a.txt" || got.Entries[0].Href != "/docs/a.txt" {
		t.Fatalf("列表解析不对: %+v", got.Entries)
	}
}

func TestCORSPreflightAllowsWrites(t *testing.T) {
	s := New()
	addr, err := s.Start()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Stop()
	req, _ := http.NewRequest("OPTIONS", "http://"+addr+"/docs/a.txt", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("Access-Control-Request-Method", "PUT")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("options: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("预检应 204,实际 %d", resp.StatusCode)
	}
	if !strings.Contains(resp.Header.Get("Access-Control-Allow-Methods"), "PUT") {
		t.Fatalf("预检没放行 PUT: %q", resp.Header.Get("Access-Control-Allow-Methods"))
	}
}

func TestSetRejectsBadSpec(t *testing.T) {
	s := New()
	if err := s.Set([]Spec{{Prefix: "a/b", Upstream: "127.0.0.1:1"}}); err == nil {
		t.Fatal("多段前缀应当被拒绝")
	}
	if err := s.Set([]Spec{{Prefix: "ok", Upstream: ""}}); err == nil {
		t.Fatal("空上游应当被拒绝")
	}
}
