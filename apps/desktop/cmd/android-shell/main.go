// Command android-shell 是 Android 客户端的本机后端(整个进程由 Kotlin 前台服务拉起)。
//
// 它把两件事放在**同一个 127.0.0.1 origin** 上:
//   - 静态界面(构建时嵌进来的 apps/web 产物) + 对后端的 HTTPS/WS 反代(复用 desktop/internal/proxy);
//   - 转发引擎的控制面(/__shell/*,复用 desktop/internal/engine),网页里的 window.go 由 shell-shim.js 映射到这些端点。
//
// 为什么不是"WebView 直连后端":
//   - 自签 CA 无法被 WebView 信任,而让用户装根证书不可接受(与桌面壳同一结论);
//   - 同源之后 CORS / allowed_origins / 混合内容全部消失;
//   - 引擎(Go)本来就要在本机跑,顺手承担反代,架构与桌面壳一致。
//
// 进程模型:引擎在**本进程内**(imtreeclient.Client.Run),不另起子进程;
// 本程序作为 lib*.so 放在 nativeLibraryDir,由系统加载器执行(Android 10+ 对 app 数据目录的 exec 限制因此绕开)。
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/proxy"
)

// 构建脚本会把 apps/web/dist 拷到 webdist/,并在 index.html 里注入 shell-shim.js。
//
//go:embed all:webdist
var webDist embed.FS

// 开发期自签根 CA(构建时从 workspace/dev-data/pki/root_ca.crt 拷入;公网证书路线用不到)。
//
//go:embed dev-root-ca.pem
var devRootCA []byte

func main() {
	statePath := flag.String("state", "", "引擎状态文件(device_id/私钥/refresh)")
	deviceName := flag.String("device-name", "Android 手机", "引擎在账号里显示的设备名")
	parentPID := flag.Int("parent-pid", 0, "宿主进程 pid:它消失后本进程 1s 内自行退出")
	listenAddr := flag.String("listen", "127.0.0.1:47821", "本机回环监听地址(固定端口保证 WebView origin 稳定)")
	flag.Parse()

	if *parentPID <= 0 {
		*parentPID = os.Getppid()
	}
	go watchParent(*parentPID)

	assets, err := fs.Sub(webDist, "webdist")
	if err != nil {
		log.Fatalf("嵌入的界面资源不可用: %v", err)
	}

	tok := strings.TrimSpace(os.Getenv("IMTREE_SHELL_TOKEN"))
	if tok == "" {
		rb := make([]byte, 32)
		if _, err := rand.Read(rb); err != nil {
			log.Fatalf("生成壳控制面令牌失败: %v", err)
		}
		tok = hex.EncodeToString(rb)
	}

	c := &control{
		mgr:        engine.New(func(engine.Event) {}), // 界面每 2s 轮询状态,事件只用于桌面壳
		assets:     assets,
		caDefault:  devRootCA,
		statePath:  *statePath,
		deviceName: *deviceName,
		token:      tok,
	}

	srv, err := proxy.StartWithAddr(*listenAddr, assets, "", nil, c.register)
	if err != nil {
		log.Fatalf("静态站点/反代启动失败: %v", err)
	}
	c.srv = srv

	// Kotlin 读这一行拿界面地址(必须独立、可解析)。
	fmt.Printf("LISTEN=%s\n", srv.URL)
	select {}
}

// watchParent 宿主(app)进程消失后自退,避免留下孤儿引擎占着会话与映射端口。
func watchParent(ppid int) {
	for {
		time.Sleep(time.Second)
		if os.Getppid() != ppid {
			os.Exit(0)
		}
	}
}

type control struct {
	mgr        *engine.Manager
	srv        *proxy.Server
	assets     fs.FS
	caDefault  []byte
	statePath  string
	deviceName string
	token      string
	mu         sync.Mutex // 串行化引擎启停(HTTP 并发进来时不要交错)
	fwdMu      sync.Mutex // 仅转发状态/定时器保护
	fwd        *forwardSession
	fwdTimer   *time.Timer
}

type reply struct {
	OK    bool   `json:"ok"`
	Value any    `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

func writeJSON(w http.ResponseWriter, v any, err error) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if err != nil {
		_ = json.NewEncoder(w).Encode(reply{OK: false, Error: err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(reply{OK: true, Value: v})
}

func decode(r *http.Request, v any) error {
	defer r.Body.Close()
	err := json.NewDecoder(r.Body).Decode(v)
	if errors.Is(err, io.EOF) {
		return nil // 无 Body 的 POST 允许
	}
	return err
}

// register 注册 /__shell/* 控制端点(与静态站点同源)。
func (c *control) register(mux *http.ServeMux) {
	wrap := func(h func(*http.Request) (any, error)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				http.Error(w, "只接受 POST", http.StatusMethodNotAllowed)
				return
			}
			// 同源页面由 shell-shim.js 带这个头与随机能力令牌;同机其它 App 拿不到内存令牌。
			if r.Header.Get("X-Imtree-Shell") != "1" {
				http.Error(w, "缺壳请求头", http.StatusForbidden)
				return
			}
			if c.token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Imtree-Shell-Token")), []byte(c.token)) != 1 {
				http.Error(w, "壳能力令牌无效", http.StatusForbidden)
				return
			}
			if orig := r.Header.Get("Origin"); orig != "" && c.srv != nil && orig != c.srv.URL {
				http.Error(w, "禁止跨源调用", http.StatusForbidden)
				return
			}
			v, err := h(r)
			writeJSON(w, v, err)
		}
	}

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})

	// ---- 反代 ----
	mux.HandleFunc("/__shell/StartProxy", wrap(func(r *http.Request) (any, error) {
		var a struct {
			Backend string `json:"backend"`
			CaMode  string `json:"caMode"`
			CaPath  string `json:"caPath"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		if strings.TrimSpace(a.Backend) == "" {
			return nil, errors.New("服务器地址不能为空")
		}
		if err := validateBackendURL(a.Backend); err != nil {
			return nil, err
		}
		ca, err := c.resolveCA(a.CaMode, a.CaPath)
		if err != nil {
			return nil, err
		}
		if err := c.srv.SetBackend(a.Backend, ca); err != nil {
			return nil, err
		}
		return c.srv.URL, nil
	}))

	mux.HandleFunc("/__shell/PickCAFile", wrap(func(r *http.Request) (any, error) {
		// Android 没有文件选择框:根 CA 随安装包内置,这里只回一个说明串。
		if len(c.caDefault) > 0 {
			return "内置 root_ca.crt(随安装包)", nil
		}
		return "", errors.New("这个安装包没有内置根 CA:请选公网证书,或把 root_ca.crt 打进包")
	}))

	mux.HandleFunc("/__shell/DefaultCloud", wrap(func(r *http.Request) (any, error) {
		var a struct {
			Host string `json:"host"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		h := strings.TrimSpace(a.Host)
		h = strings.TrimPrefix(h, "https://")
		h = strings.TrimPrefix(h, "http://")
		if i := strings.IndexByte(h, ':'); i >= 0 {
			h = h[:i]
		}
		return h + ":8444", nil
	}))

	// ---- 引擎 ----
	mux.HandleFunc("/__shell/EngineStatus", wrap(func(r *http.Request) (any, error) {
		if err := decode(r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.mgr.Status(), nil
	}))

	mux.HandleFunc("/__shell/StartEngine", wrap(func(r *http.Request) (any, error) {
		var a struct {
			Cloud    string            `json:"cloud"`
			CaMode   string            `json:"caMode"`
			CaPath   string            `json:"caPath"`
			Code     string            `json:"code"`
			Mappings map[string]string `json:"mappings"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		ca, err := c.resolveCA(a.CaMode, a.CaPath)
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.mgr.Start(engine.Config{
			Cloud:      a.Cloud,
			CAPEM:      ca,
			L1:         a.Code,
			DeviceName: c.deviceName,
			Mappings:   a.Mappings,
			StatePath:  c.statePath,
		})
	}))

	mux.HandleFunc("/__shell/StopEngine", wrap(func(r *http.Request) (any, error) {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.mgr.Stop()
		return nil, nil
	}))

	mux.HandleFunc("/__shell/MapService", wrap(func(r *http.Request) (any, error) {
		var a struct {
			ServiceID string `json:"serviceId"`
			Port      int    `json:"port"`
			LAN       bool   `json:"lan"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if a.LAN {
			return c.mgr.MapLAN(a.ServiceID, a.Port)
		}
		return c.mgr.Map(a.ServiceID, a.Port)
	}))

	mux.HandleFunc("/__shell/UnmapService", wrap(func(r *http.Request) (any, error) {
		var a struct {
			ServiceID string `json:"serviceId"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return nil, c.mgr.Unmap(a.ServiceID)
	}))

	// ---- 仅转发模式（imtree://share 临时分享） ----
	mux.HandleFunc("/__shell/ForwardRedeem", wrap(func(r *http.Request) (any, error) {
		var a struct {
			Server string `json:"server"`
			Ticket string `json:"ticket"`
		}
		if err := decode(r, &a); err != nil {
			return nil, err
		}
		return c.forwardRedeem(r.Context(), a.Server, a.Ticket)
	}))
	mux.HandleFunc("/__shell/ForwardStatus", wrap(func(r *http.Request) (any, error) {
		if err := decode(r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.forwardStatus(), nil
	}))
	mux.HandleFunc("/__shell/ForwardStop", wrap(func(r *http.Request) (any, error) {
		if err := decode(r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.forwardStop()
	}))
}

// resolveCA:public = 系统信任(公网证书);self = 指定文件,读不到就退回内置的开发根 CA。
func (c *control) resolveCA(mode, path string) ([]byte, error) {
	switch mode {
	case "", "public":
		return nil, nil
	case "self":
		if p := strings.TrimSpace(path); p != "" {
			if b, err := os.ReadFile(p); err == nil {
				return b, nil
			}
		}
		if len(c.caDefault) > 0 {
			return c.caDefault, nil
		}
		return nil, errors.New("自签 CA 模式,但安装包里没有内置根 CA")
	default:
		return nil, fmt.Errorf("未知证书模式: %q", mode)
	}
}

func validateBackendURL(raw string) error {
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(raw), "/"))
	if err != nil || u.Host == "" {
		return fmt.Errorf("后端地址不合法: %q", raw)
	}
	if u.Scheme == "https" {
		return nil
	}
	if u.Scheme == "http" {
		h := u.Hostname()
		if h == "127.0.0.1" || h == "localhost" || h == "::1" {
			return nil
		}
		return errors.New("非回环后端地址必须使用 https://")
	}
	return errors.New("后端地址必须以 https:// 或 http://(仅本机回环) 开头")
}
