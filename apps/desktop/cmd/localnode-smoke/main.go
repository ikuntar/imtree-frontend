// Command localnode-smoke 对真实 imtreed(f82194d+) 验证应用内嵌节点全链路:
//  1) Alice CSR enroll → 2) Bob 越权 renew/revoke 被拒且列表隔离
//  3) Alice localnode.Manager 启动 HTTP 服务 + 绑群共享目录 WebDAV
//  4) /v1/services 与 /v1/shares 均可见且 online
//  5) Bob 用 imtreeclient 映射 HTTP 服务与 share:<node>:docs 并校验字节一致
//  6) 停机重建 localnode.Manager(加密 BlobStore)免重新 enroll 恢复上线
//  7) 运行中续期(带 LAN CSR)热重启成功且 HasLanCert=true
//  8) 吊销 + Reset() → 节点下线、资源清除、node.json 删除
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"imtree/pkg/imtreeclient"
	"imtreefrontend/desktop/internal/localnode"
	"imtreefrontend/desktop/internal/secretstore"
)

func main() {
	httpBase := flag.String("http", "https://127.0.0.1:8443", "网关 HTTPS 基地址")
	frameAddr := flag.String("frame", "127.0.0.1:8444", "网关帧口地址")
	nodeAddr := flag.String("node", "127.0.0.1:8445", "网关节点 mTLS 地址")
	caPath := flag.String("ca", "", "根 CA PEM 路径")
	aliceToken := flag.String("alice-token", "", "Alice access token(可用 env IMTREE_ALICE_TOKEN)")
	bobToken := flag.String("bob-token", "", "Bob access token(可用 env IMTREE_BOB_TOKEN)")
	convID := flag.String("conv", "", "Alice 与 Bob 共处的群 conv_id")
	flag.Parse()

	aTok := firstNonEmpty(*aliceToken, os.Getenv("IMTREE_ALICE_TOKEN"))
	bTok := firstNonEmpty(*bobToken, os.Getenv("IMTREE_BOB_TOKEN"))
	if aTok == "" || bTok == "" || *caPath == "" || *convID == "" {
		log.Fatal("必须提供 -ca、-conv 及 Alice/Bob token")
	}
	caPEM, err := os.ReadFile(*caPath)
	if err != nil {
		log.Fatalf("读取根 CA 失败: %v", err)
	}
	// 浏览器 HTTPS 口(8443)使用每进程自签叶证书,仅本机回环联调跳过校验;帧口/节点口严格 pin caPEM。
	hc := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}

	tmpDir, err := os.MkdirTemp("", "imtree-localnode-smoke-*")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(tmpDir)

	shareDir := filepath.Join(tmpDir, "docs")
	if err := os.MkdirAll(shareDir, 0o700); err != nil {
		log.Fatal(err)
	}
	const shareMarker = "hello-from-embedded-localnode-20261225\n"
	if err := os.WriteFile(filepath.Join(shareDir, "hello.txt"), []byte(shareMarker), 0o600); err != nil {
		log.Fatal(err)
	}

	// 启动本地测试 HTTP 服务
	const httpMarker = "http-echo-ok-f82194d"
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	defer ln.Close()
	echoSrv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, httpMarker)
	})}
	go func() { _ = echoSrv.Serve(ln) }()
	defer echoSrv.Close()

	// 加密 BlobStore
	encKey := make([]byte, 32)
	if _, err := rand.Read(encKey); err != nil {
		log.Fatal(err)
	}
	statePath := filepath.Join(tmpDir, "node.json")
	store, err := secretstore.NewAESGCMBlobStore(statePath, encKey, localnode.StateAAD)
	if err != nil {
		log.Fatal(err)
	}
	mgr := localnode.New(store, nil)
	defer mgr.Stop()

	// 1) Alice enroll
	csr, err := mgr.PrepareCSR(false)
	if err != nil {
		log.Fatalf("PrepareCSR: %v", err)
	}
	var enrollResp struct {
		NodeID           string `json:"node_id"`
		Name             string `json:"name"`
		Owner            string `json:"owner"`
		CertPEM          string `json:"cert_pem"`
		CAPEM            string `json:"ca_pem"`
		CertSerial       string `json:"cert_serial"`
		CertExpiresAt    string `json:"cert_expires_at"`
		LanCertPEM       string `json:"lan_cert_pem"`
		LanCertSerial    string `json:"lan_cert_serial"`
		LanCertExpiresAt string `json:"lan_cert_expires_at"`
	}
	code := apiJSON(hc, "POST", *httpBase+"/v1/nodes/enroll", aTok, map[string]any{
		"name":    "smoke-app-node",
		"csr_pem": csr.CSRPEM,
	}, &enrollResp)
	if code != 200 || !strings.HasPrefix(enrollResp.NodeID, "app-") {
		log.Fatalf("1) enroll 失败: HTTP %d resp=%+v", code, enrollResp)
	}
	nodeID := enrollResp.NodeID
	fmt.Printf("PASS 1) Alice enroll node_id=%s owner=%s\n", nodeID, enrollResp.Owner)

	// 验证响应 ca_pem 可解析
	if !x509.NewCertPool().AppendCertsFromPEM([]byte(enrollResp.CAPEM)) {
		log.Fatal("enroll 返回的 ca_pem 无法解析")
	}

	// 2) Bob 越权 renew / revoke 被拒且列表隔离
	var bobList struct {
		Nodes []struct {
			ID string `json:"id"`
		} `json:"nodes"`
	}
	if c := apiJSON(hc, "GET", *httpBase+"/v1/nodes", bTok, nil, &bobList); c != 200 {
		log.Fatalf("2) Bob list 失败: HTTP %d", c)
	}
	for _, n := range bobList.Nodes {
		if n.ID == nodeID {
			log.Fatalf("2) Bob 不应看到 Alice 的节点 %s", nodeID)
		}
	}
	if c := apiJSON(hc, "POST", *httpBase+"/v1/nodes/"+nodeID+"/renew", bTok, map[string]any{"csr_pem": csr.CSRPEM}, nil); c != 403 {
		log.Fatalf("2) Bob renew Alice 节点应 403, 实际 %d", c)
	}
	if c := apiJSON(hc, "DELETE", *httpBase+"/v1/nodes/"+nodeID, bTok, nil, nil); c != 403 {
		log.Fatalf("2) Bob revoke Alice 节点应 403, 实际 %d", c)
	}
	fmt.Println("PASS 2) Bob 列表隔离与越权 renew/revoke 均被 403 拒绝")

	// 3) CompleteEnroll + SaveConfig + Start
	if _, err := mgr.CompleteEnroll(localnode.EnrollResult{
		NodeID:        enrollResp.NodeID,
		Name:          enrollResp.Name,
		Owner:         enrollResp.Owner,
		CertPEM:       enrollResp.CertPEM,
		CAPEM:         enrollResp.CAPEM,
		CertSerial:    enrollResp.CertSerial,
		CertExpiresAt: enrollResp.CertExpiresAt,
	}, *nodeAddr); err != nil {
		log.Fatalf("CompleteEnroll: %v", err)
	}
	if _, err := mgr.SaveConfig(localnode.ConfigUpdate{
		CloudAddr: *nodeAddr,
		AutoStart: true,
		Services: []localnode.ServiceConfig{
			{Key: "echo", Name: "Smoke Echo", Proto: "http", LocalAddr: ln.Addr().String(), BindConv: *convID},
		},
		Shares: []localnode.ShareConfig{
			{Name: "docs", Path: shareDir, BindConv: *convID, ReadOnly: true},
		},
	}); err != nil {
		log.Fatalf("SaveConfig: %v", err)
	}
	if _, err := mgr.Start(*nodeAddr); err != nil {
		log.Fatalf("Start: %v", err)
	}
	waitConnected(mgr, 10*time.Second)
	rawNode, _ := os.ReadFile(statePath)
	if bytes.Contains(rawNode, []byte("BEGIN PRIVATE KEY")) {
		log.Fatal("node.json 包含明文私钥")
	}
	fmt.Println("PASS 3) localnode.Manager 已连接上线且私钥已加密落盘")

	// 4) 验证 /v1/services 与 /v1/shares
	echoSvcID := nodeID + ":echo"
	shareSvcID := "share:" + nodeID + ":docs"
	waitServiceOnline(hc, *httpBase, aTok, echoSvcID, shareSvcID, 10*time.Second)
	var shareList struct {
		Shares []struct {
			ID            string `json:"id"`
			Online        bool   `json:"online"`
			VisibleReason string `json:"visible_reason"`
		} `json:"shares"`
	}
	if c := apiJSON(hc, "GET", *httpBase+"/v1/shares", aTok, nil, &shareList); c != 200 {
		log.Fatalf("4) Alice GET /v1/shares 失败: HTTP %d", c)
	}
	foundShare := false
	for _, sh := range shareList.Shares {
		if sh.ID == shareSvcID && sh.Online && sh.VisibleReason == "owner" {
			foundShare = true
		}
	}
	if !foundShare {
		log.Fatalf("4) Alice /v1/shares 未见到在线 owner 目录 %s: %+v", shareSvcID, shareList.Shares)
	}
	fmt.Printf("PASS 4) /v1/services(%s, %s) 与 /v1/shares 均在线且属主=owner\n", echoSvcID, shareSvcID)

	// 5) Bob 用 imtreeclient 映射 echo 与 share:<node>:docs 并校验字节
	var l1 struct {
		Code string `json:"code"`
	}
	if c := apiJSON(hc, "POST", *httpBase+"/v1/auth/l1", bTok, map[string]any{"ttl_secs": 900}, &l1); c != 200 || l1.Code == "" {
		log.Fatalf("5) Bob 发 L1 口令失败: HTTP %d", c)
	}
	bobCli := &imtreeclient.Client{
		CloudAddr:  *frameAddr,
		CAPEM:      caPEM,
		L1Code:     l1.Code,
		DeviceName: "localnode-smoke-bob",
	}
	bobCtx, bobCancel := context.WithCancel(context.Background())
	defer bobCancel()
	go func() { _ = bobCli.Run(bobCtx) }()
	deadline := time.Now().Add(10 * time.Second)
	var echoLocal, shareLocal string
	for time.Now().Before(deadline) {
		if echoLocal == "" {
			if addr, err := bobCli.Map(echoSvcID, 0); err == nil {
				echoLocal = addr
			}
		}
		if shareLocal == "" {
			if addr, err := bobCli.Map(shareSvcID, 0); err == nil {
				shareLocal = addr
			}
		}
		if echoLocal != "" && shareLocal != "" {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if echoLocal == "" || shareLocal == "" {
		log.Fatalf("5) Bob 映射失败: echo=%q share=%q", echoLocal, shareLocal)
	}
	if got := mustGet("http://" + echoLocal + "/"); got != httpMarker {
		log.Fatalf("5) HTTP 服务数据不一致: got=%q want=%q", got, httpMarker)
	}
	if got := mustGet("http://" + shareLocal + "/hello.txt"); got != shareMarker {
		log.Fatalf("5) 共享目录 WebDAV 数据不一致: got=%q want=%q", got, shareMarker)
	}
	bobCancel()
	fmt.Println("PASS 5) Bob 经云端映射读取 HTTP 服务与共享目录 WebDAV 字节完全一致")

	// 6) 停机重建 localnode.Manager(同加密 store)免重新 enroll 恢复上线
	mgr.Stop()
	mgr2 := localnode.New(store, nil)
	defer mgr2.Stop()
	if !mgr2.Status().Enrolled {
		log.Fatal("6) 重建 Manager 后应已注册")
	}
	if _, err := mgr2.Start(""); err != nil {
		log.Fatalf("6) 重建 Manager Start 失败: %v", err)
	}
	waitConnected(mgr2, 10*time.Second)
	fmt.Println("PASS 6) 重启后免重新 enroll 恢复上线")

	// 7) 运行中续期并补签 LAN 证书 → 热重启
	csr2, err := mgr2.PrepareCSR(true)
	if err != nil {
		log.Fatalf("7) PrepareCSR(true): %v", err)
	}
	var renewResp struct {
		NodeID           string `json:"node_id"`
		Name             string `json:"name"`
		Owner            string `json:"owner"`
		CertPEM          string `json:"cert_pem"`
		CAPEM            string `json:"ca_pem"`
		CertSerial       string `json:"cert_serial"`
		CertExpiresAt    string `json:"cert_expires_at"`
		LanCertPEM       string `json:"lan_cert_pem"`
		LanCertSerial    string `json:"lan_cert_serial"`
		LanCertExpiresAt string `json:"lan_cert_expires_at"`
	}
	if c := apiJSON(hc, "POST", *httpBase+"/v1/nodes/"+nodeID+"/renew", aTok, map[string]any{
		"csr_pem":     csr2.CSRPEM,
		"lan_csr_pem": csr2.LanCSRPEM,
	}, &renewResp); c != 200 || renewResp.LanCertPEM == "" {
		log.Fatalf("7) renew 失败: HTTP %d", c)
	}
	if _, err := mgr2.CompleteRenew(localnode.EnrollResult{
		NodeID:           renewResp.NodeID,
		Name:             renewResp.Name,
		Owner:            renewResp.Owner,
		CertPEM:          renewResp.CertPEM,
		CAPEM:            renewResp.CAPEM,
		CertSerial:       renewResp.CertSerial,
		CertExpiresAt:    renewResp.CertExpiresAt,
		LanCertPEM:       renewResp.LanCertPEM,
		LanCertSerial:    renewResp.LanCertSerial,
		LanCertExpiresAt: renewResp.LanCertExpiresAt,
	}); err != nil {
		log.Fatalf("7) CompleteRenew 失败: %v", err)
	}
	waitConnected(mgr2, 10*time.Second)
	if !mgr2.Status().HasLanCert {
		log.Fatal("7) 续期后 HasLanCert 应为 true")
	}
	fmt.Println("PASS 7) 运行中续期(含 LAN 证书)热重启上线")

	// 8) 吊销 + Reset()
	if c := apiJSON(hc, "DELETE", *httpBase+"/v1/nodes/"+nodeID, aTok, nil, nil); c != 200 {
		log.Fatalf("8) revoke 失败: HTTP %d", c)
	}
	if err := mgr2.Reset(); err != nil {
		log.Fatalf("8) Reset 失败: %v", err)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		log.Fatal("8) Reset 后 node.json 应已删除")
	}
	var afterSvcs struct {
		Services []struct {
			ServiceID string `json:"service_id"`
		} `json:"services"`
	}
	if c := apiJSON(hc, "GET", *httpBase+"/v1/services", aTok, nil, &afterSvcs); c != 200 {
		log.Fatalf("8) 吊销后 /v1/services 失败: HTTP %d", c)
	}
	for _, s := range afterSvcs.Services {
		if s.ServiceID == echoSvcID || s.ServiceID == shareSvcID {
			log.Fatalf("8) 吊销后服务不应残留: %s", s.ServiceID)
		}
	}
	fmt.Println("PASS 8) 吊销与 Reset 完成，服务已清理且 node.json 已删除")
	fmt.Println("RESULT: localnode-smoke 8/8 全部通过")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func apiJSON(hc *http.Client, method, url, token string, body any, out any) int {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			log.Fatal(err)
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, rd)
	if err != nil {
		log.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := hc.Do(req)
	if err != nil {
		log.Fatalf("%s %s 请求失败: %v", method, url, err)
	}
	defer res.Body.Close()
	if out != nil && res.StatusCode >= 200 && res.StatusCode < 300 {
		if err := json.NewDecoder(res.Body).Decode(out); err != nil {
			log.Fatalf("%s %s 解析响应失败: %v", method, url, err)
		}
	}
	return res.StatusCode
}

func waitConnected(m *localnode.Manager, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		st := m.Status()
		if st.Connected {
			return
		}
		time.Sleep(150 * time.Millisecond)
	}
	log.Fatalf("等待节点连接超时: %+v", m.Status())
}

func waitServiceOnline(hc *http.Client, base, tok, echoID, shareID string, timeout time.Duration) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var r struct {
			Services []struct {
				ServiceID  string `json:"service_id"`
				NodeOnline bool   `json:"node_online"`
				Source     string `json:"source"`
			} `json:"services"`
		}
		if apiJSON(hc, "GET", base+"/v1/services", tok, nil, &r) == 200 {
			echoOK, shareOK := false, false
			for _, s := range r.Services {
				if s.ServiceID == echoID && s.NodeOnline && s.Source == "owner" {
					echoOK = true
				}
				if s.ServiceID == shareID && s.NodeOnline && s.Source == "owner" {
					shareOK = true
				}
			}
			if echoOK && shareOK {
				return
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	log.Fatalf("等待服务上线超时: %s / %s", echoID, shareID)
}

func mustGet(url string) string {
	cli := &http.Client{Timeout: 8 * time.Second}
	var lastErr error
	for i := 0; i < 6; i++ {
		res, err := cli.Get(url)
		if err == nil {
			b, rerr := io.ReadAll(res.Body)
			res.Body.Close()
			if rerr == nil && res.StatusCode == 200 {
				return string(b)
			}
			lastErr = fmt.Errorf("HTTP %d %v", res.StatusCode, rerr)
		} else {
			lastErr = err
		}
		time.Sleep(300 * time.Millisecond)
	}
	log.Fatalf("GET %s 失败: %v", url, lastErr)
	return ""
}
