//go:build !windows

package secretstore

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"os"
	"os/exec"
	"strings"
	"sync"

	"imtree/pkg/imtreeclient"
)

var (
	platformKeyOnce sync.Once
	cachedKey       []byte
)

// platformKey 进程内只解析一次:优先读取并清除 IMTREE_STATE_KEY(Android Keystore),
// 其次尝试 Linux secret-tool(GNOME Keyring / Secret Service)。缓存后多个 store
// (engine.json / node.json)共享同一份 32B 密钥,避免二次调用读到被清空的环境变量。
func platformKey() []byte {
	platformKeyOnce.Do(func() {
		if raw := strings.TrimSpace(os.Getenv("IMTREE_STATE_KEY")); raw != "" {
			_ = os.Unsetenv("IMTREE_STATE_KEY")
			if key, err := hex.DecodeString(raw); err == nil && len(key) == 32 {
				cachedKey = key
				return
			}
		}
		if key := linuxKeyringKey(); len(key) == 32 {
			cachedKey = key
		}
	})
	return cachedKey
}

// NewPlatformStore 在非 Windows 平台使用缓存的平台密钥加密 engine.json;无密钥环回退 0600 文件。
func NewPlatformStore(path string) imtreeclient.StateStore {
	if path == "" {
		return nil
	}
	if key := platformKey(); len(key) == 32 {
		if st, err := NewAESGCMStore(path, key); err == nil {
			return st
		}
	}
	return imtreeclient.FileStore{Path: path}
}

// NewPlatformBlobStore 在非 Windows 平台复用同一份缓存的平台密钥加密任意状态文件;
// 无密钥环环境(headless/CI)回退 0600 原子写文件。
func NewPlatformBlobStore(path, aad string) BlobStore {
	if path == "" {
		return nil
	}
	if aad == "" {
		aad = stateAAD
	}
	if key := platformKey(); len(key) == 32 {
		if st, err := NewAESGCMBlobStore(path, key, aad); err == nil {
			return st
		}
	}
	return &fileBlobStore{path: path}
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
