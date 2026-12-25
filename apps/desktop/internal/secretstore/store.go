// Package secretstore 为转发引擎状态(device_id/私钥/refresh)提供加密持久化实现。
//
// 线格式(JSON 信封):
//   - AES-256-GCM: {"v":1,"alg":"aes-256-gcm","nonce":"<b64>","data":"<b64>"}
//   - Windows DPAPI: {"v":1,"alg":"dpapi","data":"<b64>"}
//
// 兼容迁移: Load() 遇到旧版明文 JSON(不含 "alg" 字段)时解析并立即调用 Save() 原地升级为密文。
// 原子写: 临时文件(0600) + fsync + rename，保证崩溃后「要么旧值要么新值」。
package secretstore

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"imtree/pkg/imtreeclient"
)

const stateAAD = "imtree-engine-state-v1"

type envelope struct {
	V     int    `json:"v"`
	Alg   string `json:"alg"`
	Nonce string `json:"nonce,omitempty"`
	Data  string `json:"data"`
}

// AESGCMStore 使用 32 字节密钥以 AES-256-GCM 加密落盘 imtreeclient.State。
type AESGCMStore struct {
	path string
	key  []byte
}

// NewAESGCMStore 创建 AES-256-GCM 状态存储(key 必须为 32 字节)。
func NewAESGCMStore(path string, key []byte) (*AESGCMStore, error) {
	if path == "" {
		return nil, errors.New("secretstore: path 不能为空")
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("secretstore: AES-256 密钥长度必须为 32 字节,收到 %d", len(key))
	}
	cp := make([]byte, 32)
	copy(cp, key)
	return &AESGCMStore{path: path, key: cp}, nil
}

func (s *AESGCMStore) Load() (*imtreeclient.State, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err == nil && env.Alg != "" {
		if env.Alg != "aes-256-gcm" {
			return nil, fmt.Errorf("secretstore: 不支持的加密算法 %q", env.Alg)
		}
		nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
		if err != nil {
			return nil, fmt.Errorf("secretstore: nonce 解码失败: %w", err)
		}
		ct, err := base64.StdEncoding.DecodeString(env.Data)
		if err != nil {
			return nil, fmt.Errorf("secretstore: 密文解码失败: %w", err)
		}
		blk, err := aes.NewCipher(s.key)
		if err != nil {
			return nil, err
		}
		gcm, err := cipher.NewGCM(blk)
		if err != nil {
			return nil, err
		}
		pt, err := gcm.Open(nil, nonce, ct, []byte(stateAAD))
		if err != nil {
			return nil, fmt.Errorf("secretstore: 解密失败: %w", err)
		}
		var st imtreeclient.State
		if err := json.Unmarshal(pt, &st); err != nil {
			return nil, err
		}
		return &st, nil
	}
	// 旧版明文 JSON 自动迁移
	var legacy imtreeclient.State
	if err := json.Unmarshal(raw, &legacy); err != nil {
		return nil, err
	}
	_ = s.Save(legacy)
	return &legacy, nil
}

func (s *AESGCMStore) Save(st imtreeclient.State) error {
	pt, err := json.Marshal(st)
	if err != nil {
		return err
	}
	blk, err := aes.NewCipher(s.key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(blk)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	ct := gcm.Seal(nil, nonce, pt, []byte(stateAAD))
	out, err := json.Marshal(envelope{
		V:     1,
		Alg:   "aes-256-gcm",
		Nonce: base64.StdEncoding.EncodeToString(nonce),
		Data:  base64.StdEncoding.EncodeToString(ct),
	})
	if err != nil {
		return err
	}
	return atomicWriteFile(s.path, out)
}

// Remove 删除状态文件(幂等)。
func (s *AESGCMStore) Remove() error {
	err := os.Remove(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// BlobStore 通用加密字节持久化接口(供本机资源节点等独立状态文件复用)。
type BlobStore interface {
	Load() ([]byte, error)
	Save([]byte) error
	Remove() error
}

// AESGCMBlobStore 使用 32 字节密钥和指定 AAD 以 AES-256-GCM 加密落盘任意字节。
type AESGCMBlobStore struct {
	path string
	key  []byte
	aad  string
}

// NewAESGCMBlobStore 创建 AES-256-GCM 字节存储(key 必须为 32 字节)。
func NewAESGCMBlobStore(path string, key []byte, aad string) (*AESGCMBlobStore, error) {
	if path == "" {
		return nil, errors.New("secretstore: path 不能为空")
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("secretstore: AES-256 密钥长度必须为 32 字节,收到 %d", len(key))
	}
	if aad == "" {
		return nil, errors.New("secretstore: aad 不能为空")
	}
	cp := make([]byte, 32)
	copy(cp, key)
	return &AESGCMBlobStore{path: path, key: cp, aad: aad}, nil
}

func (s *AESGCMBlobStore) Load() ([]byte, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err != nil || env.Alg == "" {
		return nil, errors.New("secretstore: 无效的加密信封")
	}
	if env.Alg != "aes-256-gcm" {
		return nil, fmt.Errorf("secretstore: 不支持的加密算法 %q", env.Alg)
	}
	nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
	if err != nil {
		return nil, fmt.Errorf("secretstore: nonce 解码失败: %w", err)
	}
	ct, err := base64.StdEncoding.DecodeString(env.Data)
	if err != nil {
		return nil, fmt.Errorf("secretstore: 密文解码失败: %w", err)
	}
	blk, err := aes.NewCipher(s.key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(blk)
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, nonce, ct, []byte(s.aad))
	if err != nil {
		return nil, fmt.Errorf("secretstore: 解密失败: %w", err)
	}
	return pt, nil
}

func (s *AESGCMBlobStore) Save(data []byte) error {
	blk, err := aes.NewCipher(s.key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(blk)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	ct := gcm.Seal(nil, nonce, data, []byte(s.aad))
	out, err := json.Marshal(envelope{
		V:     1,
		Alg:   "aes-256-gcm",
		Nonce: base64.StdEncoding.EncodeToString(nonce),
		Data:  base64.StdEncoding.EncodeToString(ct),
	})
	if err != nil {
		return err
	}
	return atomicWriteFile(s.path, out)
}

func (s *AESGCMBlobStore) Remove() error {
	err := os.Remove(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// fileBlobStore 无系统密钥环环境(headless/CI)下的 0600 原子写兜底。
type fileBlobStore struct {
	path string
}

func (s *fileBlobStore) Load() ([]byte, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	return raw, nil
}

func (s *fileBlobStore) Save(data []byte) error {
	return atomicWriteFile(s.path, data)
}

func (s *fileBlobStore) Remove() error {
	err := os.Remove(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func atomicWriteFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var rb [8]byte
	_, _ = rand.Read(rb[:])
	tmp := fmt.Sprintf("%s.%d.%s.tmp", path, os.Getpid(), hex.EncodeToString(rb[:]))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
