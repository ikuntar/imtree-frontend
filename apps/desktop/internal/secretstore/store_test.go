package secretstore

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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
