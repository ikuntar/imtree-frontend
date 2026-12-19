package mount

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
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

func TestMountCORSAllowlistAndXMLGetPreserved(t *testing.T) {
	xmlPayload := `<root><note>a>/b</note><D:href>/untouched</D:href></root>`
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			w.Header().Set("content-type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = io.WriteString(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/file.txt</D:href></D:response></D:multistatus>`)
		default:
			w.Header().Set("content-type", "application/xml; charset=utf-8")
			_, _ = io.WriteString(w, xmlPayload)
		}
	}))
	defer up.Close()

	s := New()
	if err := s.Set([]Spec{{Prefix: "docs", Upstream: strings.TrimPrefix(up.URL, "http://")}}); err != nil {
		t.Fatal(err)
	}
	addr, err := s.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer s.Stop()

	// 1) 未知 Origin 发 OPTIONS/GET/PUT/__list 均 403
	for _, tc := range []struct{ method, path string }{
		{http.MethodOptions, "/docs/a"},
		{http.MethodGet, "/docs/a"},
		{http.MethodPut, "/docs/a"},
		{http.MethodGet, "/__list?p=/docs/"},
	} {
		req, _ := http.NewRequest(tc.method, "http://"+addr+tc.path, nil)
		req.Header.Set("Origin", "https://evil.example")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s 未知 Origin 应 403,实际 %d", tc.method, tc.path, res.StatusCode)
		}
	}

	// 2) 白名单 Origin 精确回显(非 "*")
	req, _ := http.NewRequest(http.MethodGet, "http://"+addr+"/__list?p=/docs/", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Access-Control-Allow-Origin") != "http://wails.localhost" {
		t.Fatalf("白名单 Origin 应 200 并精确回显,实际 %d ACAO=%q", res.StatusCode, res.Header.Get("Access-Control-Allow-Origin"))
	}

	// 3) GET .xml 下载内容不得被 rewrite 破坏
	gres, err := http.Get("http://" + addr + "/docs/sample.xml")
	if err != nil {
		t.Fatal(err)
	}
	gbody, _ := io.ReadAll(gres.Body)
	gres.Body.Close()
	if string(gbody) != xmlPayload {
		t.Fatalf("GET XML 内容被破坏:got=%q want=%q", string(gbody), xmlPayload)
	}

	// 4) PROPFIND 207 仍正确重写 <D:href>/file.txt
	preq, _ := http.NewRequest("PROPFIND", "http://"+addr+"/docs/", nil)
	pres, err := http.DefaultClient.Do(preq)
	if err != nil {
		t.Fatal(err)
	}
	pbody, _ := io.ReadAll(pres.Body)
	pres.Body.Close()
	if !strings.Contains(string(pbody), "<D:href>/docs/file.txt</D:href>") {
		t.Fatalf("PROPFIND href 未重写: %s", string(pbody))
	}
}

func TestBrowseRootAndNestedDirs(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "PROPFIND" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/xml; charset=utf-8")
		w.WriteHeader(http.StatusMultiStatus)
		switch r.URL.Path {
		case "/":
			_, _ = io.WriteString(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">
				<D:response><D:href>/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
				<D:response><D:href>/sub/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
			</D:multistatus>`)
		case "/sub/deep":
			_, _ = io.WriteString(w, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">
				<D:response><D:href>/sub/deep/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
				<D:response><D:href>/sub/deep/child.txt</D:href><D:propstat><D:prop><D:getcontentlength>42</D:getcontentlength></D:prop></D:propstat></D:response>
				<D:response><D:href>/sub/deep/nested/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
			</D:multistatus>`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer up.Close()

	s := New()
	if err := s.Set([]Spec{{Prefix: "docs", Upstream: strings.TrimPrefix(up.URL, "http://")}}); err != nil {
		t.Fatal(err)
	}
	addr, err := s.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer s.Stop()

	// 1. 根路径 /
	res, err := http.Get("http://" + addr + "/__list?p=/")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("/__list?p=/ status = %d, want 200", res.StatusCode)
	}
	var rootResp struct {
		Entries []ListEntry `json:"entries"`
	}
	if err := json.NewDecoder(res.Body).Decode(&rootResp); err != nil {
		t.Fatal(err)
	}
	if len(rootResp.Entries) != 1 || rootResp.Entries[0].Name != "docs" || rootResp.Entries[0].Href != "/docs/" {
		t.Fatalf("root entries = %+v", rootResp.Entries)
	}

	// 2. 嵌套路径 /docs/sub/deep/
	res2, err := http.Get("http://" + addr + "/__list?p=" + url.QueryEscape("/docs/sub/deep/"))
	if err != nil {
		t.Fatal(err)
	}
	defer res2.Body.Close()
	if res2.StatusCode != http.StatusOK {
		t.Fatalf("nested status = %d, want 200", res2.StatusCode)
	}
	var deepResp struct {
		Entries []ListEntry `json:"entries"`
	}
	if err := json.NewDecoder(res2.Body).Decode(&deepResp); err != nil {
		t.Fatal(err)
	}
	if len(deepResp.Entries) != 2 {
		t.Fatalf("期望 2 条嵌套条目(跳过自身), got %+v", deepResp.Entries)
	}
	if deepResp.Entries[0].Href != "/docs/sub/deep/nested/" || !deepResp.Entries[0].Dir {
		t.Fatalf("nested dir entry = %+v", deepResp.Entries[0])
	}
	if deepResp.Entries[1].Href != "/docs/sub/deep/child.txt" || deepResp.Entries[1].Size != 42 {
		t.Fatalf("nested file entry = %+v", deepResp.Entries[1])
	}
}

func TestMountHostGuardLoopbackUpstreamDedupAndToken(t *testing.T) {
	a, b := fakeDAV("a"), fakeDAV("b")
	defer a.Close()
	defer b.Close()

	s := New()
	// 1) 非回环上游必须被拒绝
	if err := s.Set([]Spec{{Prefix: "evil", Upstream: "10.0.0.1:8080"}}); err == nil {
		t.Fatal("非回环上游应被拒绝")
	}
	// 2) 同名前缀自动去重(不覆盖、order 无重复)
	if err := s.Set([]Spec{
		{Prefix: "docs", Upstream: strings.TrimPrefix(a.URL, "http://")},
		{Prefix: "docs", Upstream: strings.TrimPrefix(b.URL, "http://")},
	}); err != nil {
		t.Fatalf("Set: %v", err)
	}
	s.SetToken("mount-secret-tok")
	addr, err := s.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer s.Stop()

	// 3) 非回环 Host → 403
	req, _ := http.NewRequest(http.MethodGet, "http://"+addr+"/__list?p=/", nil)
	req.Host = "evil.example:12345"
	req.Header.Set("X-Imtree-Mount-Token", "mount-secret-tok")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("非回环 Host 应 403, 实际 %d", res.StatusCode)
	}

	// 4) 缺 token → 403
	res2, err := http.Get("http://" + addr + "/__list?p=/")
	if err != nil {
		t.Fatal(err)
	}
	res2.Body.Close()
	if res2.StatusCode != http.StatusForbidden {
		t.Fatalf("缺 token 应 403, 实际 %d", res2.StatusCode)
	}

	// 5) 正确 token → 200 且包含去重后的 docs 和 docs-2
	req3, _ := http.NewRequest(http.MethodGet, "http://"+addr+"/__list?p=/", nil)
	req3.Header.Set("X-Imtree-Mount-Token", "mount-secret-tok")
	res3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	var listResp struct {
		Entries []ListEntry `json:"entries"`
	}
	_ = json.NewDecoder(res3.Body).Decode(&listResp)
	res3.Body.Close()
	if res3.StatusCode != http.StatusOK || len(listResp.Entries) != 2 {
		t.Fatalf("带 token 应 200 且返回 2 个去重目录, 实际 %d %+v", res3.StatusCode, listResp.Entries)
	}

	// 6) 开启 AllowUnauthDAV 后，无 Origin 的 WebDAV 路径放行，但 /__list 仍需 token
	s.SetAllowUnauthDAV(true)
	res4, err := http.Get("http://" + addr + "/docs/x")
	if err != nil {
		t.Fatal(err)
	}
	res4.Body.Close()
	if res4.StatusCode != http.StatusOK {
		t.Fatalf("AllowUnauthDAV 下无 Origin 的 /docs/x 应 200, 实际 %d", res4.StatusCode)
	}
	res5, err := http.Get("http://" + addr + "/__list?p=/")
	if err != nil {
		t.Fatal(err)
	}
	res5.Body.Close()
	if res5.StatusCode != http.StatusForbidden {
		t.Fatalf("AllowUnauthDAV 下 /__list 缺 token 仍应 403, 实际 %d", res5.StatusCode)
	}
}
