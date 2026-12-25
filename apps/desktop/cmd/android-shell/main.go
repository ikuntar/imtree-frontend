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
	"crypto/x509"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"imtree/pkg/imtreeclient"
	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/localnode"
	"imtreefrontend/desktop/internal/proxy"
	"imtreefrontend/desktop/internal/secretstore"
)

// 构建脚本会把 apps/web/dist 拷到 webdist/,并在 index.html 里注入 shell-shim.js。
//
//go:embed all:webdist
var webDist embed.FS

func main() {
	statePath := flag.String("state", "", "引擎状态文件(device_id/私钥/refresh)")
	nodeStatePath := flag.String("node-state", "", "本机资源节点状态文件(默认与 --state 同目录 node.json)")
	shareBase := flag.String("share-base", "", "Android 默认共享目录根路径(默认与 --state 同目录 shared)")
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

	nState := strings.TrimSpace(*nodeStatePath)
	if nState == "" && strings.TrimSpace(*statePath) != "" {
		nState = filepath.Join(filepath.Dir(*statePath), "node.json")
	}
	sBase := strings.TrimSpace(*shareBase)
	if sBase == "" && strings.TrimSpace(*statePath) != "" {
		sBase = filepath.Join(filepath.Dir(*statePath), "shared")
	}

	c := &control{
		mgr:        engine.New(func(engine.Event) {}), // 界面每 2s 轮询状态,事件只用于桌面壳
		fwdMgr:     engine.New(func(engine.Event) {}), // 仅转发模式独立引擎,与主账号隔离
		nodeMgr:    localnode.New(secretstore.NewPlatformBlobStore(nState, localnode.StateAAD), nil),
		assets:     assets,
		caDefault:  devRootCA,
		statePath:  *statePath,
		shareBase:  sBase,
		stateStore: secretstore.NewPlatformStore(*statePath),
		deviceName: *deviceName,
		token:      tok,
	}

	srv, err := proxy.StartWithAddr(*listenAddr, assets, "", nil, c.register)
	if err != nil {
		log.Fatalf("静态站点/反代启动失败: %v", err)
	}
	c.srv = srv

	if srv.FallbackPort {
		fmt.Printf("PORT_CONFLICT=requested=%s actual=%s\n", srv.RequestedAddr, srv.URL)
	}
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
	fwdMgr     *engine.Manager
	nodeMgr    *localnode.Manager
	srv        *proxy.Server
	assets     fs.FS
	caDefault  []byte
	statePath  string
	shareBase  string
	stateStore imtreeclient.StateStore
	deviceName string
	token      string
	mu         sync.Mutex // 串行化引擎启停(HTTP 并发进来时不要交错)
	fwdMu      sync.Mutex // 仅转发状态/定时器保护
	fwd        *forwardSession
	fwdTimer   *time.Timer
}

func (c *control) forwardManager() *engine.Manager {
	c.fwdMu.Lock()
	defer c.fwdMu.Unlock()
	if c.fwdMgr == nil {
		c.fwdMgr = engine.New(func(engine.Event) {})
	}
	return c.fwdMgr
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

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	defer r.Body.Close()
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	err := json.NewDecoder(r.Body).Decode(v)
	if errors.Is(err, io.EOF) {
		return nil // 无 Body 的 POST 允许
	}
	return err
}

// register 注册 /__shell/* 控制端点(与静态站点同源)。
func (c *control) register(mux *http.ServeMux) {
	wrap := func(h func(http.ResponseWriter, *http.Request) (any, error)) http.HandlerFunc {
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
			v, err := h(w, r)
			writeJSON(w, v, err)
		}
	}

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})

	// ---- 反代 ----
	mux.HandleFunc("/__shell/StartProxy", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Backend string `json:"backend"`
			CaMode  string `json:"caMode"`
			CaPath  string `json:"caPath"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if strings.TrimSpace(a.Backend) == "" {
			return nil, errors.New("服务器地址不能为空")
		}
		if err := proxy.ValidateBackendURL(a.Backend); err != nil {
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

	mux.HandleFunc("/__shell/PickCAFile", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		// Android 没有文件选择框:根 CA 随安装包内置,这里只回一个说明串。
		if len(c.caDefault) > 0 {
			return "内置 root_ca.crt(随安装包)", nil
		}
		return "", errors.New("这个安装包没有内置根 CA:请选公网证书,或把 root_ca.crt 打进包")
	}))

	mux.HandleFunc("/__shell/DefaultCloud", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Host string `json:"host"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		return proxy.DefaultCloudAddr(a.Host, "8444"), nil
	}))

	// ---- 引擎 ----
	mux.HandleFunc("/__shell/EngineStatus", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.mgr.Status(), nil
	}))

	mux.HandleFunc("/__shell/StartEngine", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Cloud    string            `json:"cloud"`
			CaMode   string            `json:"caMode"`
			CaPath   string            `json:"caPath"`
			Code     string            `json:"code"`
			Mappings map[string]string `json:"mappings"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		ca, err := c.resolveCA(a.CaMode, a.CaPath)
		if err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.mgr.Start(engine.Config{
			Cloud:          a.Cloud,
			CAPEM:          ca,
			UseSystemRoots: ca == nil,
			L1:             a.Code,
			DeviceName:     c.deviceName,
			Mappings:       a.Mappings,
			StatePath:      c.statePath,
			Store:          c.stateStore,
		})
	}))

	mux.HandleFunc("/__shell/StopEngine", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.mgr.Stop()
		return nil, nil
	}))

	mux.HandleFunc("/__shell/LogoutCleanup", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		c.mu.Lock()
		c.mgr.Stop()
		c.mu.Unlock()
		var nodeErr error
		if c.nodeMgr != nil {
			nodeErr = c.nodeMgr.Reset()
		}
		if c.srv != nil {
			c.srv.ClearBackend()
		}
		if c.statePath != "" {
			if err := os.Remove(c.statePath); err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
		if nodeErr != nil {
			return nil, nodeErr
		}
		return map[string]any{"cleaned": true}, nil
	}))

	// ---- 本机嵌入式资源节点（pkg/nodecore） ----
	mux.HandleFunc("/__shell/DefaultNodeCloud", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Host string `json:"host"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		return proxy.DefaultCloudAddr(a.Host, "8445"), nil
	}))
	mux.HandleFunc("/__shell/NodeStatus", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return localnode.Status{}, nil
		}
		return c.nodeMgr.Status(), nil
	}))
	mux.HandleFunc("/__shell/NodePrepareCSR", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			WantLan bool `json:"wantLan"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, errors.New("本机节点未初始化")
		}
		return c.nodeMgr.PrepareCSR(a.WantLan)
	}))
	mux.HandleFunc("/__shell/NodeCompleteEnroll", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Result    localnode.EnrollResult `json:"result"`
			CloudAddr string                 `json:"cloudAddr"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, errors.New("本机节点未初始化")
		}
		return c.nodeMgr.CompleteEnroll(a.Result, a.CloudAddr)
	}))
	mux.HandleFunc("/__shell/NodeCompleteRenew", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Result localnode.EnrollResult `json:"result"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, errors.New("本机节点未初始化")
		}
		return c.nodeMgr.CompleteRenew(a.Result)
	}))
	mux.HandleFunc("/__shell/NodeSaveConfig", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var cfg localnode.ConfigUpdate
		if err := decode(w, r, &cfg); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, errors.New("本机节点未初始化")
		}
		return c.nodeMgr.SaveConfig(cfg)
	}))
	mux.HandleFunc("/__shell/NodeStart", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			CloudAddr string `json:"cloudAddr"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, errors.New("本机节点未初始化")
		}
		return c.nodeMgr.Start(a.CloudAddr)
	}))
	mux.HandleFunc("/__shell/NodeStop", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		if c.nodeMgr != nil {
			c.nodeMgr.Stop()
		}
		return nil, nil
	}))
	mux.HandleFunc("/__shell/NodeReset", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		if c.nodeMgr == nil {
			return nil, nil
		}
		return nil, c.nodeMgr.Reset()
	}))
	mux.HandleFunc("/__shell/PickDirectory", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		if strings.TrimSpace(c.shareBase) == "" {
			return "", errors.New("未配置应用共享目录根路径")
		}
		if err := os.MkdirAll(c.shareBase, 0o700); err != nil {
			return "", fmt.Errorf("创建应用共享目录失败: %w", err)
		}
		return c.shareBase, nil
	}))

	mux.HandleFunc("/__shell/CheckMappingPort", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Port int `json:"port"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		if a.Port <= 0 || a.Port > 65535 {
			return map[string]any{"allowed": false}, nil
		}
		target := strconv.Itoa(a.Port)
		allowed := false
		checkAddrs := func(addrs map[string]string) {
			for _, addr := range addrs {
				if _, p, err := net.SplitHostPort(addr); err == nil && p == target {
					allowed = true
					return
				}
			}
		}
		checkAddrs(c.mgr.Status().Addrs)
		if !allowed {
			checkAddrs(c.forwardManager().Status().Addrs)
		}
		return map[string]any{"allowed": allowed}, nil
	}))

	mux.HandleFunc("/__shell/MapService", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			ServiceID string `json:"serviceId"`
			Port      int    `json:"port"`
			LAN       bool   `json:"lan"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if a.LAN {
			return c.mgr.MapLAN(a.ServiceID, a.Port)
		}
		return c.mgr.Map(a.ServiceID, a.Port)
	}))

	mux.HandleFunc("/__shell/UnmapService", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			ServiceID string `json:"serviceId"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return nil, c.mgr.Unmap(a.ServiceID)
	}))

	// ---- 仅转发模式（imtree://share 临时分享） ----
	mux.HandleFunc("/__shell/ForwardRedeem", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		var a struct {
			Server string `json:"server"`
			Ticket string `json:"ticket"`
		}
		if err := decode(w, r, &a); err != nil {
			return nil, err
		}
		return c.forwardRedeem(r.Context(), a.Server, a.Ticket)
	}))
	mux.HandleFunc("/__shell/ForwardStatus", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.forwardStatus(), nil
	}))
	mux.HandleFunc("/__shell/ForwardStop", wrap(func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := decode(w, r, &struct{}{}); err != nil {
			return nil, err
		}
		return c.forwardStop()
	}))
}

// resolveCA:public = 系统信任(公网证书);self = 仅允许内置根 CA 或应用私有目录下的 root_ca.crt。
func (c *control) resolveCA(mode, _ string) ([]byte, error) {
	switch mode {
	case "", "public":
		return nil, nil
	case "self":
		if c.statePath != "" {
			localCA := filepath.Join(filepath.Dir(c.statePath), "root_ca.crt")
			if fi, err := os.Stat(localCA); err == nil && fi.Size() > 0 && fi.Size() <= 1<<20 {
				if b, err := os.ReadFile(localCA); err == nil {
					if x509.NewCertPool().AppendCertsFromPEM(b) {
						return b, nil
					}
				}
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
