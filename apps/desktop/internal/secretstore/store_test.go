package secretstore

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"imtree/pkg/imtreeclient"
)

func TestAESGCMStoreRoundTripAndMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "engine.json")
	key := make([]byte, 32)
	_, _ = rand.Read(key)

	st, err := NewAESGCMStore(path, key)
	if err != nil {
		t.Fatalf("NewAESGCMStore: %v", err)
	}
	got, err := st.Load()
	if err != nil || got != nil {
		t.Fatalf("首次 Load 应为 (nil,nil), 得到 %+v / %v", got, err)
	}

	want := imtreeclient.State{
		DeviceID:    "dev-1",
		Refresh:     "super-secret-refresh-token",
		AccessToken: "super-secret-access",
	}
	if err := st.Save(want); err != nil {
		t.Fatalf("Save: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"super-secret-refresh-token", "super-secret-access"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("加密文件不应包含明文 %q: %s", secret, string(raw))
		}
	}

	loaded, err := st.Load()
	if err != nil || loaded == nil {
		t.Fatalf("Load: %v", err)
	}
	if loaded.Refresh != want.Refresh || loaded.DeviceID != want.DeviceID || loaded.AccessToken != want.AccessToken {
		t.Fatalf("解密还原不一致: got=%+v want=%+v", loaded, want)
	}

	// 错误密钥必须解密失败
	wrongKey := make([]byte, 32)
	_, _ = rand.Read(wrongKey)
	wrongStore, _ := NewAESGCMStore(path, wrongKey)
	if _, err := wrongStore.Load(); err == nil {
		t.Fatal("错误密钥应当解密失败")
	}

	// 旧版明文自动迁移
	legacyPath := filepath.Join(dir, "legacy.json")
	legacyBytes, _ := json.Marshal(want)
	if err := os.WriteFile(legacyPath, legacyBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	legacyStore, _ := NewAESGCMStore(legacyPath, key)
	mig, err := legacyStore.Load()
	if err != nil || mig == nil || mig.Refresh != want.Refresh {
		t.Fatalf("旧明文迁移失败: %+v / %v", mig, err)
	}
	afterRaw, _ := os.ReadFile(legacyPath)
	if strings.Contains(string(afterRaw), want.Refresh) {
		t.Fatalf("迁移后文件应已加密: %s", string(afterRaw))
	}

	if err := st.Remove(); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("Remove 后文件仍存在")
	}
}

func TestAESGCMBlobStoreAndSharedPlatformKey(t *testing.T) {
	dir := t.TempDir()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	blobPath := filepath.Join(dir, "node.json")
	bs, err := NewAESGCMBlobStore(blobPath, key, "imtree-local-node-v1")
	if err != nil {
		t.Fatalf("NewAESGCMBlobStore: %v", err)
	}
	if got, err := bs.Load(); err != nil || got != nil {
		t.Fatalf("空文件 Load 应返回 (nil,nil), 实际 %v / %v", got, err)
	}
	secret := []byte(`{"private_key":"top-secret-ed25519"}`)
	if err := bs.Save(secret); err != nil {
		t.Fatalf("Save: %v", err)
	}
	raw, err := os.ReadFile(blobPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "top-secret-ed25519") {
		t.Fatalf("BlobStore 文件不应含明文: %s", string(raw))
	}
	got, err := bs.Load()
	if err != nil || !bytes.Equal(got, secret) {
		t.Fatalf("Load 不一致: %q / %v", string(got), err)
	}
	// 错误 AAD 必须解密失败
	badAAD, _ := NewAESGCMBlobStore(blobPath, key, "other-aad")
	if _, err := badAAD.Load(); err == nil {
		t.Fatal("错误 AAD 应当解密失败")
	}
	// Remove 幂等
	if err := bs.Remove(); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if err := bs.Remove(); err != nil {
		t.Fatalf("二次 Remove 应幂等: %v", err)
	}

	// 验证同进程先建 engine store 再建 node blob store 均复用 IMTREE_STATE_KEY 且 env 已清空
	platformKeyOnce = sync.Once{}
	cachedKey = nil
	t.Setenv("IMTREE_STATE_KEY", hex.EncodeToString(key))

	engPath := filepath.Join(dir, "eng2.json")
	nodePath := filepath.Join(dir, "node2.json")
	engStore := NewPlatformStore(engPath)
	if _, ok := os.LookupEnv("IMTREE_STATE_KEY"); ok {
		t.Fatal("IMTREE_STATE_KEY 应在首次读取后立即从环境清除")
	}
	nodeStore := NewPlatformBlobStore(nodePath, "imtree-local-node-v1")

	if err := engStore.Save(imtreeclient.State{DeviceID: "d2", Refresh: "eng-secret"}); err != nil {
		t.Fatalf("engStore.Save: %v", err)
	}
	if err := nodeStore.Save([]byte("node-secret-key")); err != nil {
		t.Fatalf("nodeStore.Save: %v", err)
	}
	engRaw, _ := os.ReadFile(engPath)
	nodeRaw, _ := os.ReadFile(nodePath)
	if strings.Contains(string(engRaw), "eng-secret") {
		t.Fatalf("engStore 未加密: %s", string(engRaw))
	}
	if strings.Contains(string(nodeRaw), "node-secret-key") {
		t.Fatalf("nodeStore 未加密: %s", string(nodeRaw))
	}
	loadedNode, err := nodeStore.Load()
	if err != nil || string(loadedNode) != "node-secret-key" {
		t.Fatalf("nodeStore.Load 不一致: %q / %v", string(loadedNode), err)
	}
}
