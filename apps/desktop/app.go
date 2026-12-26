package main

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/runtime"

	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/localnode"
	"imtreefrontend/desktop/internal/mount"
	"imtreefrontend/desktop/internal/proxy"
	"imtreefrontend/desktop/internal/secretstore"
)

// 公网证书路线(ECS + Let's Encrypt IP 证书)的根:ISRG Root X1(公开根,不是秘密)。
// 自签路线由用户在配对时选一个 root_ca.crt(走 PickCAFile)。
//
//go:embed ca/isrg-root-x1.pem
var isrgRootPEM []byte

// App 是暴露给界面的壳层 API(`window.go.main.App.*`)。
//
// 只做"配对/起停引擎/开放映射",转发全在 pkg/imtreeclient(经 internal/engine 封装)。
type App struct {
	ctx     context.Context
	mgr     *engine.Manager
	nodeMgr *localnode.Manager
	mu      sync.Mutex
	// 本地回环反代:界面只连 http://127.0.0.1:<port>,TLS 由 Go 用 pin 的根 CA 处理
	// (Windows 的证书库不收自签根,直连必失败,而且不能要求用户装证书)
	proxyURL string
	proxySrv *proxy.Server
	// 聚合挂载根:多个共享目录挂在一个本地根下,Windows 只挂一个盘符(W:)
	mountSrv     *mount.Server
	mountToken   string
	mountedDrive string
	// 常驻托盘与偏好
	tray        *trayController
	quitting    atomic.Bool
	closeToTray bool
	// 命令行 `--conv=<id>` / Toast 冷启动带来的初始会话，由界面上线后取一次（TakeInitialConv）。
	pendingConv string
}

// EngineStatus 是给界面看的状态快照(不含凭据)。字段名与 internal/engine.Status 一致。
type EngineStatus = engine.Status

func NewApp() *App {
	prefs := loadPrefs()
	a := &App{
		closeToTray: prefs.CloseToTray,
		pendingConv: parseConvArg(os.Args),
	}
	a.mgr = engine.New(func(ev engine.Event) {
		if a.ctx == nil {
			return
		}
		runtime.EventsEmit(a.ctx, "engine:event", ev)
		if ev.Kind == "status" || ev.Kind == "state" {
			runtime.EventsEmit(a.ctx, "engine:status", a.mgr.Status())
		}
	})
	a.nodeMgr = localnode.New(secretstore.NewPlatformBlobStore(nodeStatePath(), localnode.StateAAD), func(st localnode.Status) {
		if a.ctx == nil {
			return
		}
		runtime.EventsEmit(a.ctx, "node:status", st)
	})
	return a
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.tray = startTray(func() {
		a.showMainWindow()
	}, func() {
		a.QuitApp()
	})
	runtime.EventsEmit(ctx, "engine:status", a.mgr.Status())
	runtime.EventsEmit(ctx, "node:status", a.nodeMgr.Status())
}

func (a *App) beforeClose(ctx context.Context) bool {
	if !a.quitting.Load() && a.GetCloseToTray() {
		runtime.WindowHide(ctx)
		return true
	}
	return false
}

func (a *App) showMainWindow() {
	if a.ctx == nil {
		return
	}
	runtime.WindowShow(a.ctx)
	runtime.WindowUnminimise(a.ctx)
	bringWindowToFront()
}

func parseConvArg(args []string) string {
	for _, arg := range args {
		if strings.HasPrefix(arg, "--conv=") {
			return strings.TrimSpace(strings.TrimPrefix(arg, "--conv="))
		}
		if strings.HasPrefix(arg, "imtree:conv=") {
			return strings.TrimSpace(strings.TrimPrefix(arg, "imtree:conv="))
		}
	}
	return ""
}

func (a *App) onSecondInstance(data options.SecondInstanceData) {
	a.showMainWindow()
	if convID := parseConvArg(data.Args); convID != "" && a.ctx != nil {
		runtime.EventsEmit(a.ctx, "app:open-conv", convID)
	}
}

// QuitApp 真正退出应用(跳过关闭最小化到托盘)。
func (a *App) QuitApp() {
	a.quitting.Store(true)
	if a.ctx != nil {
		runtime.Quit(a.ctx)
	}
}

// GetCloseToTray 返回关闭窗口时是否最小化到托盘。
func (a *App) GetCloseToTray() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closeToTray
}

// SetCloseToTray 设置并持久化关闭窗口时最小化到托盘。
func (a *App) SetCloseToTray(v bool) error {
	a.mu.Lock()
	a.closeToTray = v
	a.mu.Unlock()
	return savePrefs(desktopPrefs{CloseToTray: v})
}

// GetAutoStart 查询当前开机自启状态(Windows 注册表)。
func (a *App) GetAutoStart() bool {
	return getAutoStartEnabled()
}

// SetAutoStart 开关开机自启(Windows 注册表,默认关闭)。
func (a *App) SetAutoStart(enable bool) error {
	return setAutoStartEnabled(enable)
}

// Notify 弹出系统通知(Windows Toast)。
func (a *App) Notify(title, body, convID string) error {
	return sendDesktopToast(title, body, convID)
}

// FocusConv 唤醒主窗口并跳转到指定会话。
func (a *App) FocusConv(convID string) {
	a.showMainWindow()
	if convID != "" && a.ctx != nil {
		runtime.EventsEmit(a.ctx, "app:open-conv", convID)
	}
}

// TakeInitialConv 返回并清除启动参数里的初始会话（Toast 点击 / --conv= 冷启动用）。
func (a *App) TakeInitialConv() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	id := a.pendingConv
	a.pendingConv = ""
	return id
}

func (a *App) shutdown(_ context.Context) {
	if a.tray != nil {
		a.tray.stop()
	}
	a.mu.Lock()
	mounted := a.mountedDrive
	a.mu.Unlock()
	if mounted != "" {
		_ = a.UnmountDrive(mounted)
	}
	a.nodeMgr.Stop()
	a.mgr.Stop()
	a.StopMount()
	a.StopProxy()
}

// LogoutCleanup 登出时回收本机引擎、本机资源节点、挂载、反代与持久状态(逐步尽力而为)。
func (a *App) LogoutCleanup() error {
	a.mu.Lock()
	mounted := a.mountedDrive
	a.mu.Unlock()
	if mounted != "" {
		_ = a.UnmountDrive(mounted)
	}
	a.StopMount()
	a.mgr.Stop()
	nodeErr := a.nodeMgr.Reset()
	a.StopProxy()
	engErr := os.Remove(statePath())
	if errors.Is(engErr, os.ErrNotExist) {
		engErr = nil
	}
	if nodeErr != nil {
		return nodeErr
	}
	return engErr
}

// StartProxy 起本地回环反代,返回给界面用的基地址(http://127.0.0.1:<port>)。
//
// 这一步代替了"让用户把自签根装进系统证书库":壳自己持有根 CA(与引擎同一套信任),
// 由 Go 侧完成 TLS,WebView 只走明文回环。重复调用会切换后端地址与 CA 后复用实例。
func (a *App) StartProxy(backend, caMode, caPath string) (string, error) {
	if err := proxy.ValidateBackendURL(backend); err != nil {
		return "", err
	}
	// 公网证书路线传 nil:让 http.Transport 用操作系统根证书库(ECS 上的
	// Let's Encrypt IP 证书由系统信任),而不是只 pin ISRG Root X1 —— 后者在
	// 证书链换根/中间证书变化时会误报 x509 unknown authority。
	var caPEM []byte
	if caMode != "" && caMode != "public" {
		var err error
		caPEM, err = a.resolveCA(caMode, caPath)
		if err != nil {
			return "", err
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.proxySrv != nil && a.proxyURL != "" {
		if err := a.proxySrv.SetBackend(backend, caPEM); err != nil {
			return "", err
		}
		return a.proxyURL, nil
	}
	// 把嵌入的界面一起交给反代:页面与接口同源,绕开 CORS/PNA/证书三件事
	sub, err := fs.Sub(assets, "frontend/dist")
	if err != nil {
		return "", err
	}
	p, err := proxy.Start(sub, backend, caPEM)
	if err != nil {
		return "", err
	}
	a.proxySrv = p
	a.proxyURL = p.URL
	return p.URL, nil
}

// StopProxy 停止反代(幂等)。
func (a *App) StopProxy() {
	a.mu.Lock()
	srv := a.proxySrv
	a.proxySrv = nil
	a.proxyURL = ""
	a.mu.Unlock()
	if srv != nil {
		srv.Close()
	}
}

// resolveCA 统一的证书来源:public=内置 ISRG Root X1;self=用户选的 PEM,
// 没选就用 %APPDATA%\imtree\root_ca.crt(方便自动化放好文件)。
func (a *App) resolveCA(caMode, caPath string) ([]byte, error) {
	switch caMode {
	case "", "public":
		return isrgRootPEM, nil
	case "self":
		path := caPath
		if strings.TrimSpace(path) == "" {
			path = filepath.Join(filepath.Dir(statePath()), "root_ca.crt")
		}
		f, err := os.Open(path)
		if err != nil {
			return nil, errors.New("无法加载根 CA 证书文件，请检查路径与 PEM 格式")
		}
		defer f.Close()
		b, err := io.ReadAll(io.LimitReader(f, (1<<20)+1))
		if err != nil || len(b) > 1<<20 {
			return nil, errors.New("无法加载根 CA 证书文件，请检查路径与 PEM 格式")
		}
		if !x509.NewCertPool().AppendCertsFromPEM(b) {
			return nil, errors.New("无法加载根 CA 证书文件，请检查路径与 PEM 格式")
		}
		return b, nil
	default:
		return nil, errors.New("未知的证书模式: " + caMode)
	}
}

// EngineStatus 返回当前引擎状态。
func (a *App) EngineStatus() EngineStatus { return a.mgr.Status() }

// StartEngine 用一次性配对口令(L1)拉起引擎。
//
// cloud:   云端节点隧道口 host:port(默认 8445);
// caMode:  "public"(内置 ISRG Root X1)| "self"(用 caPath 指定的 root_ca.crt);
// caPath:  自签路线时用户选的 PEM 路径;
// code:    网页"发配对口令"拿到的明文(一次性);
// mappings: service_id → 本地端口("0" 或空 = 自动分配)。
func (a *App) StartEngine(cloud, caMode, caPath, code string, mappings map[string]string) (EngineStatus, error) {
	var caPEM []byte
	useSystemRoots := false
	switch caMode {
	case "", "public":
		useSystemRoots = true
	case "self":
		var err error
		caPEM, err = a.resolveCA(caMode, caPath)
		if err != nil {
			return a.mgr.Status(), err
		}
	default:
		return a.mgr.Status(), errors.New("未知的证书模式: " + caMode)
	}
	return a.mgr.Start(engine.Config{
		Cloud:          cloud,
		CAPEM:          caPEM,
		UseSystemRoots: useSystemRoots,
		L1:             code,
		DeviceName:     "Windows 桌面端",
		Mappings:       mappings,
		StatePath:      statePath(),
		Store:          secretstore.NewPlatformStore(statePath()),
	})
}

// StartMount 起"聚合挂载根":多个共享目录挂在同一个本地根下,Windows 只挂一个盘符。
// specs 的前缀是单段目录名(share 名),upstream 是引擎映射出来的 127.0.0.1:port。
func (a *App) StartMount(specs []mount.Spec) (string, error) {
	if len(specs) == 0 {
		return "", errors.New("没有可挂载的目录")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.mountSrv == nil {
		a.mountSrv = mount.New()
	}
	if a.mountToken == "" {
		rb := make([]byte, 32)
		if _, err := rand.Read(rb); err != nil {
			return "", err
		}
		a.mountToken = hex.EncodeToString(rb)
		a.mountSrv.SetToken(a.mountToken)
	}
	if err := a.mountSrv.Set(specs); err != nil {
		return "", err
	}
	if a.mountSrv.Addr() == "" {
		addr, err := a.mountSrv.Start()
		if err != nil {
			return "", err
		}
		return "http://" + addr, nil
	}
	return "http://" + a.mountSrv.Addr(), nil
}

// MountToken 返回当前聚合根能力令牌(未启动为空串)。
func (a *App) MountToken() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.mountToken
}

// StopMount 关掉聚合根(盘符由 UnmountDrive 单独处理)。
func (a *App) StopMount() {
	a.mu.Lock()
	srv := a.mountSrv
	a.mountToken = ""
	a.mu.Unlock()
	if srv != nil {
		srv.SetAllowUnauthDAV(false)
		srv.Stop()
	}
}

// MountStatus 返回聚合根地址(未启动为空串)。
func (a *App) MountStatus() string {
	a.mu.Lock()
	srv := a.mountSrv
	a.mu.Unlock()
	if srv == nil {
		return ""
	}
	return srv.Addr()
}

// WebClientReady 只**查询** Windows WebDAV 重定向器是否在运行:
// 不做 sc start、不写注册表、不触发 UAC —— 没准备好就让界面退回"内置浏览"。
func (a *App) WebClientReady() bool {
	out, err := exec.Command("sc", "query", "webclient").CombinedOutput()
	if err != nil {
		return false
	}
	return strings.Contains(string(out), "RUNNING")
}

// MountDrive 把聚合根挂成一个盘符(默认 W:)。
// 只对 127.0.0.1 生效;WebClient 未启动/被禁用时 net use 会失败,错误原样返回给界面。
func (a *App) MountDrive(drive string) error {
	addr := a.MountStatus()
	if addr == "" {
		return errors.New("聚合根还没起:先调用 StartMount")
	}
	if !a.WebClientReady() {
		// 按约定:不为了挂盘符去提权/启动服务,交给界面退到内置浏览。
		return errors.New("WebClient(WebDAV 重定向器)未运行:不触发 UAC,已改用应用内浏览")
	}
	if drive == "" {
		drive = "W:"
	}
	// 安全检查:只允许 A-Z 单字母盘符,且不动 A/B/C
	if len(drive) != 2 || drive[1] != ':' || drive[0] < 'D' || drive[0] > 'Z' {
		return errors.New("盘符只接受 D:-Z:")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	_ = host // 恒为 127.0.0.1
	a.mu.Lock()
	srv := a.mountSrv
	a.mu.Unlock()
	if srv == nil {
		return errors.New("聚合根还没起:先调用 StartMount")
	}
	srv.SetAllowUnauthDAV(true)
	target := `\\127.0.0.1@` + port + `\DavWWWRoot`
	cmd := exec.Command("net", "use", drive, target, "/persistent:no")
	out, err := cmd.CombinedOutput()
	if err != nil {
		srv.SetAllowUnauthDAV(false)
		return fmt.Errorf("net use 失败: %v: %s", err, strings.TrimSpace(string(out)))
	}
	a.mu.Lock()
	a.mountedDrive = drive
	a.mu.Unlock()
	return nil
}

// UnmountDrive 断开盘符(幂等;同样只允许 D:-Z:,防 "*" 误断所有网络盘)。
func (a *App) UnmountDrive(drive string) error {
	a.mu.Lock()
	if strings.TrimSpace(drive) == "" {
		drive = a.mountedDrive
		if drive == "" {
			drive = "W:"
		}
	}
	srv := a.mountSrv
	a.mu.Unlock()
	if len(drive) != 2 || drive[1] != ':' || drive[0] < 'D' || drive[0] > 'Z' {
		return errors.New("盘符只接受 D:-Z:")
	}
	if srv != nil {
		srv.SetAllowUnauthDAV(false)
	}
	a.mu.Lock()
	a.mountedDrive = ""
	a.mu.Unlock()
	cmd := exec.Command("net", "use", drive, "/delete", "/y")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("net use /delete 失败: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// MapService 在运行中的引擎上**按需**开一个本地端口(port=0 自动分配)。
// 这是"服务转发按需映射"的入口:不再启动时把所有服务都映射一遍。
func (a *App) MapService(serviceID string, port int) (string, error) {
	if port < 0 || port > 65535 {
		return "", errors.New("端口不合法(0-65535)")
	}
	return a.mgr.Map(serviceID, port)
}

// UnmapService 关掉某服务的本地端口(幂等)。
func (a *App) UnmapService(serviceID string) error {
	return a.mgr.Unmap(serviceID)
}

// StopEngine 停止引擎(幂等)。
func (a *App) StopEngine() { a.mgr.Stop() }

// PickCAFile 让用户挑一个 root_ca.crt(自签路线用)。
func (a *App) PickCAFile() (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "选择云端根 CA(root_ca.crt)",
		Filters: []runtime.FileFilter{
			{DisplayName: "证书 (*.crt;*.pem)", Pattern: "*.crt;*.pem"},
		},
	})
}

// OpenLocalMapping 用系统默认浏览器打开本地映射(浏览器页面里点 localhost 会被混合内容拦)。
func (a *App) OpenLocalMapping(port int) error {
	if port <= 0 || port > 65535 {
		return errors.New("端口不合法")
	}
	allowed := false
	for _, addr := range a.mgr.Status().Addrs {
		if addrMatchesPort(addr, port) {
			allowed = true
			break
		}
	}
	if !allowed && addrMatchesPort(a.MountStatus(), port) {
		allowed = true
	}
	if !allowed {
		return errors.New("端口不是当前活动的映射端口")
	}
	runtime.BrowserOpenURL(a.ctx, "http://127.0.0.1:"+strconv.Itoa(port)+"/")
	return nil
}

func addrMatchesPort(addr string, port int) bool {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return false
	}
	if i := strings.Index(addr, "://"); i >= 0 {
		addr = addr[i+3:]
	}
	if i := strings.IndexByte(addr, '/'); i >= 0 {
		addr = addr[:i]
	}
	_, p, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	n, err := strconv.Atoi(p)
	return err == nil && n == port
}

// DefaultCloud 给界面的默认云端地址:**云端帧地址 8444**(与网页用的 8443 同主机)。
// 注意不是 8445 —— 8445 是节点 mTLS 隧道,只收持客户端证书的节点;引擎在这儿会被
// "tls: certificate required" 拒掉(自动化测试踩到过)。
func (a *App) DefaultCloud(httpsHost string) string {
	return proxy.DefaultCloudAddr(httpsHost, "8444")
}

// DefaultNodeCloud 给界面的默认节点口地址(8445,mTLS 节点隧道)。
func (a *App) DefaultNodeCloud(httpsHost string) string {
	return proxy.DefaultCloudAddr(httpsHost, "8445")
}

// ---- 本机嵌入式资源节点(pkg/nodecore) ----

func (a *App) NodeStatus() localnode.Status { return a.nodeMgr.Status() }

func (a *App) NodePrepareCSR(wantLan bool) (localnode.CSRBundle, error) {
	return a.nodeMgr.PrepareCSR(wantLan)
}

func (a *App) NodeCompleteEnroll(res localnode.EnrollResult, cloudAddr string) (localnode.Status, error) {
	return a.nodeMgr.CompleteEnroll(res, cloudAddr)
}

func (a *App) NodeCompleteRenew(res localnode.EnrollResult) (localnode.Status, error) {
	return a.nodeMgr.CompleteRenew(res)
}

func (a *App) NodeSaveConfig(cfg localnode.ConfigUpdate) (localnode.Status, error) {
	return a.nodeMgr.SaveConfig(cfg)
}

func (a *App) NodeStart(cloudAddr string) (localnode.Status, error) {
	return a.nodeMgr.Start(cloudAddr)
}

func (a *App) NodeStop() { a.nodeMgr.Stop() }

func (a *App) NodeReset() error { return a.nodeMgr.Reset() }

// PickDirectory 让用户选择一个本机目录作为共享目录。
func (a *App) PickDirectory() (string, error) {
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "选择要共享的本机目录",
	})
}

// statePath 引擎状态文件位置(%APPDATA%\imtree\engine.json):
// 经 secretstore 加密存储(Windows DPAPI / Linux Secret Service)。
func statePath() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = "."
	}
	base := filepath.Join(dir, "imtree")
	_ = os.MkdirAll(base, 0o700)
	return filepath.Join(base, "engine.json")
}

// nodeStatePath 本机资源节点状态文件位置(与 engine.json 同目录 node.json,独立 AAD 加密)。
func nodeStatePath() string {
	return filepath.Join(filepath.Dir(statePath()), "node.json")
}
