//go:build windows

package secretstore

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
	"imtree/pkg/imtreeclient"
)

type dpapiStore struct {
	path string
}

// NewPlatformStore 在 Windows 上使用 DPAPI(CryptProtectData)加密 engine.json。
func NewPlatformStore(path string) imtreeclient.StateStore {
	if path == "" {
		return nil
	}
	return &dpapiStore{path: path}
}

func bytesToBlob(b []byte) *windows.DataBlob {
	if len(b) == 0 {
		return &windows.DataBlob{}
	}
	return &windows.DataBlob{
		Size: uint32(len(b)),
		Data: &b[0],
	}
}

func dpapiProtectWithAAD(plain []byte, aad string) ([]byte, error) {
	in := bytesToBlob(plain)
	entropy := bytesToBlob([]byte(aad))
	var out windows.DataBlob
	if err := windows.CryptProtectData(in, nil, entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, fmt.Errorf("secretstore: DPAPI 加密失败: %w", err)
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	res := make([]byte, out.Size)
	copy(res, unsafe.Slice(out.Data, out.Size))
	return res, nil
}

func dpapiUnprotectWithAAD(cipherBytes []byte, aad string) ([]byte, error) {
	in := bytesToBlob(cipherBytes)
	entropy := bytesToBlob([]byte(aad))
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(in, nil, entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, fmt.Errorf("secretstore: DPAPI 解密失败: %w", err)
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	res := make([]byte, out.Size)
	copy(res, unsafe.Slice(out.Data, out.Size))
	return res, nil
}

func dpapiProtect(plain []byte) ([]byte, error) {
	return dpapiProtectWithAAD(plain, stateAAD)
}

func dpapiUnprotect(cipherBytes []byte) ([]byte, error) {
	return dpapiUnprotectWithAAD(cipherBytes, stateAAD)
}

type dpapiBlobStore struct {
	path string
	aad  string
}

// NewPlatformBlobStore 在 Windows 上使用 DPAPI(以 aad 为 entropy)加密任意状态文件。
func NewPlatformBlobStore(path, aad string) BlobStore {
	if path == "" {
		return nil
	}
	if aad == "" {
		aad = stateAAD
	}
	return &dpapiBlobStore{path: path, aad: aad}
}

func (s *dpapiBlobStore) Load() ([]byte, error) {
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
	if env.Alg != "dpapi" {
		return nil, fmt.Errorf("secretstore: 不支持的加密算法 %q", env.Alg)
	}
	ct, err := base64.StdEncoding.DecodeString(env.Data)
	if err != nil {
		return nil, err
	}
	return dpapiUnprotectWithAAD(ct, s.aad)
}

func (s *dpapiBlobStore) Save(data []byte) error {
	ct, err := dpapiProtectWithAAD(data, s.aad)
	if err != nil {
		return err
	}
	out, err := json.Marshal(envelope{
		V:    1,
		Alg:  "dpapi",
		Data: base64.StdEncoding.EncodeToString(ct),
	})
	if err != nil {
		return err
	}
	return atomicWriteFile(s.path, out)
}

func (s *dpapiBlobStore) Remove() error {
	err := os.Remove(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s *dpapiStore) Load() (*imtreeclient.State, error) {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err == nil && env.Alg != "" {
		if env.Alg != "dpapi" {
			return nil, fmt.Errorf("secretstore: 不支持的加密算法 %q", env.Alg)
		}
		ct, err := base64.StdEncoding.DecodeString(env.Data)
		if err != nil {
			return nil, err
		}
		pt, err := dpapiUnprotect(ct)
		if err != nil {
			return nil, err
		}
		var st imtreeclient.State
		if err := json.Unmarshal(pt, &st); err != nil {
			return nil, err
		}
		return &st, nil
	}
	var legacy imtreeclient.State
	if err := json.Unmarshal(raw, &legacy); err != nil {
		return nil, err
	}
	_ = s.Save(legacy)
	return &legacy, nil
}

func (s *dpapiStore) Save(st imtreeclient.State) error {
	pt, err := json.Marshal(st)
	if err != nil {
		return err
	}
	ct, err := dpapiProtect(pt)
	if err != nil {
		return err
	}
	out, err := json.Marshal(envelope{
		V:    1,
		Alg:  "dpapi",
		Data: base64.StdEncoding.EncodeToString(ct),
	})
	if err != nil {
		return err
	}
	return atomicWriteFile(s.path, out)
}
