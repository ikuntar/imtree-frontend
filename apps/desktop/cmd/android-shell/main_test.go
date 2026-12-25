package main

import (
	"crypto/x509"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/localnode"
	"imtreefrontend/desktop/internal/proxy"
	"imtreefrontend/desktop/internal/secretstore"
)

func TestShellCapabilityTokenAndBackendGuard(t *testing.T) {
	c := &control{
		mgr:   engine.New(nil),
		token: "secret-cap-token-0123456789",
	}
	srv, err := proxy.StartWith(nil, "", nil, c.register)
	if err != nil {
		t.Fatalf("StartWith: %v", err)
	}
	defer srv.Close()
	c.srv = srv

	// 1) 无令牌 → 403
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/__shell/EngineStatus", strings.NewReader(`{}`))
	req.Header.Set("X-Imtree-Shell", "1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("无令牌应 403,实际 %d", res.StatusCode)
	}

	// 2) 错令牌 → 403
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/__shell/StartProxy", strings.NewReader(`{"backend":"https://evil.example"}`))
	req.Header.Set("X-Imtree-Shell", "1")
	req.Header.Set("X-Imtree-Shell-Token", "wrong-token")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("错令牌应 403,实际 %d", res.StatusCode)
	}

	// 3) 正确令牌 + 跨源 Origin → 403
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/__shell/EngineStatus", strings.NewReader(`{}`))
	req.Header.Set("X-Imtree-Shell", "1")
	req.Header.Set("X-Imtree-Shell-Token", c.token)
	req.Header.Set("Origin", "https://evil.example")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("跨源 Origin 应 403,实际 %d", res.StatusCode)
	}

	// 4) 正确令牌 + 同源 Origin → 200 ok:true
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/__shell/EngineStatus", strings.NewReader(`{}`))
	req.Header.Set("X-Imtree-Shell", "1")
	req.Header.Set("X-Imtree-Shell-Token", c.token)
	req.Header.Set("Origin", srv.URL)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var out reply
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		res.Body.Close()
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || !out.OK {
		t.Fatalf("合法调用应 200 ok:true,实际 %d %+v", res.StatusCode, out)
	}

	// 5) 非回环明文 http:// 后端 → 拒绝 (ok:false)
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/__shell/StartProxy",
		strings.NewReader(`{"backend":"http://evil.example:8443","caMode":"public"}`))
	req.Header.Set("X-Imtree-Shell", "1")
	req.Header.Set("X-Imtree-Shell-Token", c.token)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	out = reply{}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		res.Body.Close()
		t.Fatal(err)
	}
	res.Body.Close()
	if out.OK {
		t.Fatalf("非回环明文 http:// 应被拒绝,实际 %+v", out)
	}
}

func TestLogoutCleanupCheckPortMaxBytesAndForwardSecurity(t *testing.T) {
	dir := t.TempDir()
	stateFile := dir + "/engine.json"
	if err := os.WriteFile(stateFile, []byte(`{"device_id":"d1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &control{
		mgr:       engine.New(nil),
		fwdMgr:    engine.New(nil),
		statePath: stateFile,
		token:     "tok-test-1234",
	}
	srv, err := proxy.StartWith(nil, "https://127.0.0.1:8443", nil, c.register)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c.srv = srv

	post := func(path, body string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
		req.Header.Set("X-Imtree-Shell", "1")
		req.Header.Set("X-Imtree-Shell-Token", c.token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	// 1) CheckMappingPort: 未映射端口返回 allowed=false
	res := post("/__shell/CheckMappingPort", `{"port":18080}`)
	var out reply
	_ = json.NewDecoder(res.Body).Decode(&out)
	res.Body.Close()
	if !out.OK {
		t.Fatalf("CheckMappingPort 失败: %+v", out)
	}
	if m, ok := out.Value.(map[string]any); !ok || m["allowed"] != false {
		t.Fatalf("未映射端口应返回 allowed=false, 实际 %+v", out.Value)
	}

	// 2) MaxBytesReader: 超过 1 MiB 的请求体被拒绝
	big := `{"host":"` + strings.Repeat("a", (1<<20)+1024) + `"}`
	resBig := post("/__shell/DefaultCloud", big)
	var outBig reply
	_ = json.NewDecoder(resBig.Body).Decode(&outBig)
	resBig.Body.Close()
	if outBig.OK {
		t.Fatal("超过 1MiB 的请求体应被拒绝")
	}

	// 3) DefaultCloud 支持 IPv6
	resV6 := post("/__shell/DefaultCloud", `{"host":"https://[::1]:8443"}`)
	var outV6 reply
	_ = json.NewDecoder(resV6.Body).Decode(&outV6)
	resV6.Body.Close()
	if !outV6.OK || outV6.Value != "[::1]:8444" {
		t.Fatalf("DefaultCloud IPv6 不对: %+v", outV6)
	}

	// 4) LogoutCleanup 清反代并删 state 文件
	resOut := post("/__shell/LogoutCleanup", `{}`)
	var outClean reply
	_ = json.NewDecoder(resOut.Body).Decode(&outClean)
	resOut.Body.Close()
	if !outClean.OK {
		t.Fatalf("LogoutCleanup 失败: %+v", outClean)
	}
	if _, err := os.Stat(stateFile); !os.IsNotExist(err) {
		t.Fatal("LogoutCleanup 后 state 文件应已删除")
	}

	// 5) Release 模式下 ForwardRedeem 禁止回环与私网 SSRF
	prev := allowPrivateForward
	allowPrivateForward = false
	defer func() { allowPrivateForward = prev }()
	for _, bad := range []string{"http://127.0.0.1:8443", "https://127.0.0.1:8443", "https://192.168.1.1:8443", "https://localhost:8443"} {
		if err := validateForwardServerURL(bad); err == nil {
			t.Fatalf("Release 模式下 %q 应被拒绝", bad)
		}
	}

	// 6) isCertTrustError 必须拒绝 HostnameError
	if isCertTrustError(x509.HostnameError{Host: "evil.example"}) {
		t.Fatal("isCertTrustError 不应匹配 x509.HostnameError")
	}
	if !isCertTrustError(x509.UnknownAuthorityError{}) {
		t.Fatal("isCertTrustError 应匹配 x509.UnknownAuthorityError")
	}
}

func TestLocalNodeShellEndpointsAndLogoutCleanup(t *testing.T) {
	dir := t.TempDir()
	stateFile := dir + "/engine.json"
	nodeFile := dir + "/node.json"
	shareBase := dir + "/shared"
	if err := os.WriteFile(nodeFile, []byte(`{"stub":"will-be-removed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &control{
		mgr:       engine.New(nil),
		fwdMgr:    engine.New(nil),
		nodeMgr:   localnode.New(secretstore.NewPlatformBlobStore(nodeFile, localnode.StateAAD), nil),
		statePath: stateFile,
		shareBase: shareBase,
		token:     "tok-node-test",
	}
	srv, err := proxy.StartWith(nil, "https://127.0.0.1:8443", nil, c.register)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c.srv = srv

	// 1) 无令牌调 NodeStatus → 403
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/__shell/NodeStatus", strings.NewReader(`{}`))
	req.Header.Set("X-Imtree-Shell", "1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("无令牌调 NodeStatus 应 403,实际 %d", res.StatusCode)
	}

	post := func(path, body string) reply {
		t.Helper()
		r, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
		r.Header.Set("X-Imtree-Shell", "1")
		r.Header.Set("X-Imtree-Shell-Token", c.token)
		r.Header.Set("Origin", srv.URL)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out reply
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	// 2) DefaultNodeCloud 返回 8445
	dc := post("/__shell/DefaultNodeCloud", `{"host":"https://example.com:8443"}`)
	if !dc.OK || dc.Value != "example.com:8445" {
		t.Fatalf("DefaultNodeCloud 返回异常: %+v", dc)
	}

	// 3) PickDirectory 自动创建 shareBase
	pd := post("/__shell/PickDirectory", `{}`)
	if !pd.OK || pd.Value != shareBase {
		t.Fatalf("PickDirectory 返回异常: %+v", pd)
	}
	if fi, err := os.Stat(shareBase); err != nil || !fi.IsDir() {
		t.Fatalf("PickDirectory 应创建目录: %v", err)
	}

	// 4) NodePrepareCSR 生成 PEM CSR
	csr := post("/__shell/NodePrepareCSR", `{"wantLan":true}`)
	if !csr.OK {
		t.Fatalf("NodePrepareCSR 失败: %+v", csr)
	}
	m, _ := csr.Value.(map[string]any)
	if !strings.Contains(m["csrPem"].(string), "BEGIN CERTIFICATE REQUEST") ||
		!strings.Contains(m["lanCsrPem"].(string), "BEGIN CERTIFICATE REQUEST") {
		t.Fatalf("CSR PEM 格式异常: %+v", m)
	}

	// 5) LogoutCleanup 删除 node.json
	lo := post("/__shell/LogoutCleanup", `{}`)
	if !lo.OK {
		t.Fatalf("LogoutCleanup 失败: %+v", lo)
	}
	if _, err := os.Stat(nodeFile); !os.IsNotExist(err) {
		t.Fatal("LogoutCleanup 后 node.json 应已删除")
	}
}
