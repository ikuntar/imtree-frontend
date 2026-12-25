package localnode

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"imtree/pkg/nodecore"
	"imtreefrontend/desktop/internal/secretstore"
)

type testCA struct {
	tmpl  *x509.Certificate
	priv  ed25519.PrivateKey
	caPEM []byte
}

func newTestCA(t *testing.T) testCA {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "test-ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(365 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	return testCA{
		tmpl:  tmpl,
		priv:  priv,
		caPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
	}
}

func (c testCA) sign(t *testing.T, csrPEM, cn string, serial int64, notAfter time.Time, serverOnly bool) string {
	t.Helper()
	blk, _ := pem.Decode([]byte(csrPEM))
	if blk == nil || blk.Type != "CERTIFICATE REQUEST" {
		t.Fatalf("CSR PEM 无效")
	}
	csr, err := x509.ParseCertificateRequest(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := csr.CheckSignature(); err != nil {
		t.Fatalf("CSR 验签失败: %v", err)
	}
	if _, ok := csr.PublicKey.(ed25519.PublicKey); !ok {
		t.Fatal("CSR 公钥应为 Ed25519")
	}
	eku := x509.ExtKeyUsageClientAuth
	var dns []string
	if serverOnly {
		eku = x509.ExtKeyUsageServerAuth
		dns = []string{cn}
	}
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: cn},
		DNSNames:     dns,
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{eku},
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, c.tmpl, csr.PublicKey, c.priv)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

type fakeRunner struct {
	mu      sync.Mutex
	started bool
	stopped bool
	cfg     nodecore.Config
	done    chan struct{}
}

func (f *fakeRunner) Run(ctx context.Context) error {
	f.mu.Lock()
	f.started = true
	f.done = make(chan struct{})
	done := f.done
	f.mu.Unlock()
	if f.cfg.OnState != nil {
		f.cfg.OnState(nodecore.State{Connected: true})
	}
	<-ctx.Done()
	close(done)
	return ctx.Err()
}

func (f *fakeRunner) Stop(ctx context.Context) error {
	f.mu.Lock()
	f.stopped = true
	done := f.done
	f.mu.Unlock()
	if done != nil {
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func (f *fakeRunner) State() nodecore.State { return nodecore.State{Connected: f.started && !f.stopped} }

func TestLocalNodeEnrollPersistRenewConfigAndReset(t *testing.T) {
	dir := t.TempDir()
	shareDir := filepath.Join(dir, "shared-docs")
	if err := os.MkdirAll(shareDir, 0o700); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	statePath := filepath.Join(dir, "node.json")
	store, err := secretstore.NewAESGCMBlobStore(statePath, key, StateAAD)
	if err != nil {
		t.Fatal(err)
	}

	ca := newTestCA(t)
	now := time.Now().UTC().Truncate(time.Second)

	var mu sync.Mutex
	var configs []nodecore.Config
	factory := func(cfg nodecore.Config) (nodeRunner, error) {
		mu.Lock()
		configs = append(configs, cfg)
		mu.Unlock()
		return &fakeRunner{cfg: cfg}, nil
	}

	mgr := New(store, nil)
	mgr.now = func() time.Time { return now }
	mgr.newRunner = factory

	// 1) 未注册时 CSR + 公钥不匹配拒绝
	bundle, err := mgr.PrepareCSR(false)
	if err != nil {
		t.Fatal(err)
	}
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	otherLeaf := &x509.Certificate{
		SerialNumber: big.NewInt(99),
		Subject:      pkix.Name{CommonName: "app-0123456789abcdef"},
		NotBefore:    now.Add(-time.Minute),
		NotAfter:     now.Add(60 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	badDER, err := x509.CreateCertificate(rand.Reader, otherLeaf, ca.tmpl, otherPub, ca.priv)
	if err != nil {
		t.Fatal(err)
	}
	badCertPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: badDER}))
	if _, err := mgr.CompleteEnroll(EnrollResult{
		NodeID:        "app-0123456789abcdef",
		Owner:         "user:u-alice",
		CertPEM:       badCertPEM,
		CAPEM:         string(ca.caPEM),
		CertSerial:    "63",
		CertExpiresAt: now.Add(60 * 24 * time.Hour).Format(time.RFC3339),
	}, "127.0.0.1:8445"); err == nil {
		t.Fatal("公钥不匹配的证书应被拒绝")
	}

	// 2) 正常 enroll 落盘为密文(不含私钥明文)
	exp1 := now.Add(20 * 24 * time.Hour) // 20 天内到期 → NeedsRenew 应为 true
	cert1 := ca.sign(t, bundle.CSRPEM, "app-0123456789abcdef", 10, exp1, false)
	st, err := mgr.CompleteEnroll(EnrollResult{
		NodeID:        "app-0123456789abcdef",
		Name:          "测试机",
		Owner:         "user:u-alice",
		CertPEM:       cert1,
		CAPEM:         string(ca.caPEM),
		CertSerial:    "a",
		CertExpiresAt: exp1.Format(time.RFC3339),
	}, "127.0.0.1:8445")
	if err != nil {
		t.Fatalf("CompleteEnroll: %v", err)
	}
	if !st.Enrolled || !st.NeedsRenew || st.HasLanCert {
		t.Fatalf("enroll 后状态异常: %+v", st)
	}
	raw, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("BEGIN PRIVATE KEY")) {
		t.Fatalf("node.json 不应包含明文私钥")
	}

	// 3) 非法配置拦截
	if _, err := mgr.SaveConfig(ConfigUpdate{
		Services: []ServiceConfig{{Key: "BAD_KEY", Proto: "http", LocalAddr: "127.0.0.1:8080"}},
	}); err == nil {
		t.Fatal("大写服务 key 应被拒")
	}
	if _, err := mgr.SaveConfig(ConfigUpdate{
		Services: []ServiceConfig{{Key: "share:x", Proto: "http", LocalAddr: "127.0.0.1:8080"}},
	}); err == nil {
		t.Fatal("share: 前缀服务 key 应被拒")
	}
	if _, err := mgr.SaveConfig(ConfigUpdate{
		Shares: []ShareConfig{{Name: "a/b", Path: shareDir}},
	}); err == nil {
		t.Fatal("含 / 的共享目录名应被拒")
	}
	if _, err := mgr.SaveConfig(ConfigUpdate{
		Shares: []ShareConfig{{Name: "docs", Path: "relative/dir"}},
	}); err == nil {
		t.Fatal("相对路径共享目录应被拒")
	}
	if _, err := mgr.SaveConfig(ConfigUpdate{
		LanRelay: LanRelayConfig{Enabled: true, Listen: "0.0.0.0:9443", Advertise: "192.168.1.10:9443"},
	}); err == nil {
		t.Fatal("无 LAN 证书启用 LAN Relay 应被拒")
	}

	// 4) 合法配置保存并启动,验证服务 ID 前缀拼接
	st, err = mgr.SaveConfig(ConfigUpdate{
		CloudAddr: "127.0.0.1:8445",
		AutoStart: true,
		Services:  []ServiceConfig{{Key: "web", Name: "Web 服务", Proto: "http", LocalAddr: "127.0.0.1:8080"}},
		Shares:    []ShareConfig{{Name: "docs", Path: shareDir, ReadOnly: true}},
	})
	if err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	if st, err = mgr.Start(""); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if !st.Running {
		t.Fatal("Start 后应为 Running=true")
	}
	mu.Lock()
	if len(configs) != 1 || configs[0].Services[0].ID != "app-0123456789abcdef:web" || len(configs[0].Shares) != 1 {
		t.Fatalf("nodecore 配置异常: %+v", configs)
	}
	mu.Unlock()

	// 5) 重启新 Manager(共享加密 store)免重新 enroll 即可读回完整状态
	mgr.Stop()
	mgr2 := New(store, nil)
	mgr2.now = func() time.Time { return now }
	mgr2.newRunner = factory
	st2 := mgr2.Status()
	if !st2.Enrolled || !st2.AutoStart || len(st2.Services) != 1 || len(st2.Shares) != 1 {
		t.Fatalf("重启恢复状态不完整: %+v", st2)
	}
	if _, err := mgr2.Start(""); err != nil {
		t.Fatalf("mgr2.Start: %v", err)
	}

	// 6) 运行中续期并补签 LAN 证书 → 自动热重启且保留新 LAN 证书
	b2, err := mgr2.PrepareCSR(true)
	if err != nil {
		t.Fatal(err)
	}
	exp2 := now.Add(397 * 24 * time.Hour)
	cert2 := ca.sign(t, b2.CSRPEM, "app-0123456789abcdef", 11, exp2, false)
	lanCert2 := ca.sign(t, b2.LanCSRPEM, "app-0123456789abcdef", 12, exp2, true)
	st3, err := mgr2.CompleteRenew(EnrollResult{
		NodeID:           "app-0123456789abcdef",
		Owner:            "user:u-alice",
		CertPEM:          cert2,
		CertSerial:       "b",
		CertExpiresAt:    exp2.Format(time.RFC3339),
		LanCertPEM:       lanCert2,
		LanCertSerial:    "c",
		LanCertExpiresAt: exp2.Format(time.RFC3339),
	})
	if err != nil {
		t.Fatalf("CompleteRenew: %v", err)
	}
	if !st3.Running || !st3.HasLanCert || st3.NeedsRenew || st3.CertSerial != "b" {
		t.Fatalf("续期后状态异常: %+v", st3)
	}

	// 7) 再次续期(不带 LAN CSR)→ 保留原 LAN 证书
	b3, err := mgr2.PrepareCSR(false)
	if err != nil {
		t.Fatal(err)
	}
	cert3 := ca.sign(t, b3.CSRPEM, "app-0123456789abcdef", 13, exp2, false)
	st4, err := mgr2.CompleteRenew(EnrollResult{
		NodeID:        "app-0123456789abcdef",
		CertPEM:       cert3,
		CertSerial:    "d",
		CertExpiresAt: exp2.Format(time.RFC3339),
	})
	if err != nil {
		t.Fatalf("二次 CompleteRenew: %v", err)
	}
	if !st4.HasLanCert || st4.CertSerial != "d" {
		t.Fatalf("不带 LAN CSR 续期应保留原 LAN 证书: %+v", st4)
	}

	// 8) Reset 停止节点并删除加密状态文件
	if err := mgr2.Reset(); err != nil {
		t.Fatalf("Reset: %v", err)
	}
	if mgr2.Status().Enrolled || mgr2.Status().Running {
		t.Fatalf("Reset 后应未注册未运行: %+v", mgr2.Status())
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatal("Reset 后 node.json 应已删除")
	}
}

func TestLocalNodeRealNodecoreNewAndSaveReload(t *testing.T) {
	dir := t.TempDir()
	shareDir := filepath.Join(dir, "docs")
	if err := os.MkdirAll(shareDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ca := newTestCA(t)
	mgr := New(nil, nil)
	b, err := mgr.PrepareCSR(false)
	if err != nil {
		t.Fatal(err)
	}
	exp := time.Now().Add(90 * 24 * time.Hour)
	cert := ca.sign(t, b.CSRPEM, "app-1122334455667788", 21, exp, false)
	if _, err := mgr.CompleteEnroll(EnrollResult{
		NodeID:        "app-1122334455667788",
		Owner:         "user:u-alice",
		CertPEM:       cert,
		CAPEM:         string(ca.caPEM),
		CertSerial:    "15",
		CertExpiresAt: exp.Format(time.RFC3339),
	}, "127.0.0.1:65531"); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SaveConfig(ConfigUpdate{
		Services: []ServiceConfig{{Key: "echo", Name: "echo", Proto: "tcp", LocalAddr: "127.0.0.1:9001"}},
		Shares:   []ShareConfig{{Name: "docs", Path: shareDir, ReadOnly: true}},
	}); err != nil {
		t.Fatal(err)
	}
	st, err := mgr.Start("")
	if err != nil {
		t.Fatalf("真实 nodecore.New 装配启动失败: %v", err)
	}
	if !st.Running {
		t.Fatal("真实 nodecore 启动后应为 Running=true")
	}
	// 清空资源 → 自动停止
	st2, err := mgr.SaveConfig(ConfigUpdate{CloudAddr: "127.0.0.1:65531"})
	if err != nil {
		t.Fatal(err)
	}
	if st2.Running {
		t.Fatal("清空资源后运行中节点应自动停止")
	}
	if !strings.HasPrefix(st2.NodeID, "app-") {
		t.Fatalf("清空资源不应丢失节点身份: %+v", st2)
	}
}
