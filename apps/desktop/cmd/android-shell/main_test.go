package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/proxy"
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
