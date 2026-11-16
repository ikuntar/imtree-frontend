package mount

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/net/webdav"
)

// 用真正的 WebDAV 上游把"文件浏览器"会发的请求全跑一遍:
// PROPFIND 列目录(含 href 前缀重写)、MKCOL、PUT、MOVE、DELETE。
// 这些就是界面 FileBrowser.svelte 里的 fetch 调用,只是从 Go 侧发出来。
func TestRealWebDAVUpstreamWritePath(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "hello.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}

	dav := &webdav.Handler{
		Prefix:     "/",
		FileSystem: webdav.Dir(dir),
		LockSystem: webdav.NewMemLS(),
	}
	up := httptest.NewServer(dav)
	defer up.Close()

	s := New()
	if err := s.Set([]Spec{{Prefix: "docs", Upstream: strings.TrimPrefix(up.URL, "http://")}}); err != nil {
		t.Fatalf("set: %v", err)
	}
	addr, err := s.Start()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer s.Stop()
	base := "http://" + addr + "/docs"

	// 1) 列目录:href 必须带 /docs 前缀,且能看到 hello.txt 与 sub/
	req, _ := http.NewRequest("PROPFIND", base+"/", nil)
	req.Header.Set("Depth", "1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("propfind: %v", err)
	}
	xml, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	for _, want := range []string{"/docs/hello.txt", "/docs/sub/"} {
		if !strings.Contains(string(xml), want) {
			t.Fatalf("列目录缺少 %s:\n%s", want, xml)
		}
	}

	// 2) 新建文件夹
	req, _ = http.NewRequest("MKCOL", base+"/newdir/", nil)
	if resp, err = http.DefaultClient.Do(req); err != nil || resp.StatusCode >= 300 {
		t.Fatalf("mkcol: %v %v", err, resp)
	}
	resp.Body.Close()
	if st, err := os.Stat(filepath.Join(dir, "newdir")); err != nil || !st.IsDir() {
		t.Fatalf("MKCOL 没落到磁盘: %v", err)
	}

	// 3) 上传(PUT)
	req, _ = http.NewRequest("PUT", base+"/up.txt", strings.NewReader("uploaded"))
	if resp, err = http.DefaultClient.Do(req); err != nil || resp.StatusCode >= 300 {
		t.Fatalf("put: %v %v", err, resp)
	}
	resp.Body.Close()
	if b, _ := os.ReadFile(filepath.Join(dir, "up.txt")); string(b) != "uploaded" {
		t.Fatalf("PUT 内容不对: %q", b)
	}

	// 4) 重命名(MOVE + Destination 绝对地址,和浏览器里发的一样)
	req, _ = http.NewRequest("MOVE", base+"/up.txt", nil)
	req.Header.Set("Destination", base+"/renamed.txt")
	req.Header.Set("Overwrite", "F")
	if resp, err = http.DefaultClient.Do(req); err != nil || resp.StatusCode >= 300 {
		t.Fatalf("move: %v %v", err, resp)
	}
	resp.Body.Close()
	if _, err := os.Stat(filepath.Join(dir, "renamed.txt")); err != nil {
		t.Fatalf("MOVE 没生效: %v", err)
	}

	// 5) 删除
	req, _ = http.NewRequest("DELETE", base+"/renamed.txt", nil)
	if resp, err = http.DefaultClient.Do(req); err != nil || resp.StatusCode >= 300 {
		t.Fatalf("delete: %v %v", err, resp)
	}
	resp.Body.Close()
	if _, err := os.Stat(filepath.Join(dir, "renamed.txt")); !os.IsNotExist(err) {
		t.Fatalf("DELETE 没生效: %v", err)
	}

	// 6) __list 的 JSON 与上面的列目录一致(界面用的就是它)
	lresp, err := http.Get("http://" + addr + "/__list?p=/docs/")
	if err != nil {
		t.Fatalf("__list: %v", err)
	}
	lbody, _ := io.ReadAll(lresp.Body)
	lresp.Body.Close()
	if !strings.Contains(string(lbody), `"hello.txt"`) || !strings.Contains(string(lbody), `"dir":true`) {
		t.Fatalf("__list 结果不对: %s", lbody)
	}
}
