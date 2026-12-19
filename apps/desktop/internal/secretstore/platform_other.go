//go:build !windows

package secretstore

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"strings"

	"imtree/pkg/imtreeclient"
)

// NewPlatformStore 在非 Windows 平台:
//  1. 优先读取 IMTREE_STATE_KEY(Android Keystore 解包传入的 32B hex)并立即从环境清除;
//  2. 其次尝试 Linux secret-tool(GNOME Keyring / Secret Service);
//  3. 无密钥环环境(headless/CI)回退 FileStore(0600)。
func NewPlatformStore(path string) imtreeclient.StateStore {
	if path == "" {
		return nil
	}
	if raw := strings.TrimSpace(os.Getenv("IMTREE_STATE_KEY")); raw != "" {
		_ = os.Unsetenv("IMTREE_STATE_KEY")
		if key, err := hex.DecodeString(raw); err == nil && len(key) == 32 {
			if st, err := NewAESGCMStore(path, key); err == nil {
				return st
			}
		}
	}
	if key := linuxKeyringKey(); len(key) == 32 {
		if st, err := NewAESGCMStore(path, key); err == nil {
			return st
		}
	}
	return imtreeclient.FileStore{Path: path}
}

func linuxKeyringKey() []byte {
	tool, err := exec.LookPath("secret-tool")
	if err != nil {
		return nil
	}
	out, err := exec.Command(tool, "lookup", "service", "imtree", "account", "engine-state-key").Output()
	if err == nil {
		if k, derr := hex.DecodeString(strings.TrimSpace(string(out))); derr == nil && len(k) == 32 {
			return k
		}
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil
	}
	cmd := exec.Command(tool, "store", "--label=imtree engine state key", "service", "imtree", "account", "engine-state-key")
	cmd.Stdin = bytes.NewBufferString(hex.EncodeToString(key))
	if err := cmd.Run(); err != nil {
		return nil
	}
	return key
}
