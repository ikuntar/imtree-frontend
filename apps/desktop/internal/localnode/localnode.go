// Package localnode 管理应用内嵌资源节点(imtree/pkg/nodecore)的生命周期、
// 本机 Ed25519 CSR 生成(私钥不出 Go)、证书公钥匹配校验、加密持久化与热重启。
//
// 不依赖 Wails,桌面壳与 Android Go 壳共用同一实现,可在 Linux 上直接跑单测。
package localnode

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"imtree/pkg/nodecore"
	"imtreefrontend/desktop/internal/secretstore"
)

const (
	// StateAAD 是 node.json 在 secretstore 中的固定 AAD / DPAPI entropy。
	StateAAD = "imtree-local-node-v1"
	// DefaultLanRelayListen 开启局域网加速转发时的默认监听地址。
	DefaultLanRelayListen = "0.0.0.0:9443"
	// RenewWindow 到期前 30 天标记 NeedsRenew=true。
	RenewWindow = 30 * 24 * time.Hour
	// stopTimeout 停止 nodecore 的最大等待时长。
	stopTimeout = 6 * time.Second
)

var (
	svcKeyRe = regexp.MustCompile(`^[a-z0-9._-]{1,32}$`)
)

// ServiceConfig 本机要对外暴露的服务声明(Key 为短标识,注册时拼成 <nodeID>:<Key>)。
type ServiceConfig struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	Proto     string `json:"proto"` // http|tcp|udp
	LocalAddr string `json:"localAddr"`
	BindConv  string `json:"bindConv,omitempty"`
}

// ShareConfig 本机要对外暴露的共享目录声明。
type ShareConfig struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	BindConv string `json:"bindConv,omitempty"`
	ReadOnly bool   `json:"readOnly"`
}

// LanRelayConfig 节点 LAN 加速转发配置(默认关闭,opt-in)。
type LanRelayConfig struct {
	Enabled   bool   `json:"enabled"`
	Listen    string `json:"listen"`
	Advertise string `json:"advertise"`
}

// ConfigUpdate 前端保存本机资源配置时提交的载荷。
type ConfigUpdate struct {
	CloudAddr string          `json:"cloudAddr"`
	AutoStart bool            `json:"autoStart"`
	Services  []ServiceConfig `json:"services"`
	Shares    []ShareConfig   `json:"shares"`
	LanRelay  LanRelayConfig  `json:"lanRelay"`
}

// CSRBundle PrepareCSR 返回的 PEM CSR(私钥只留在 Go 内存里,绝不出进程)。
type CSRBundle struct {
	CSRPEM    string `json:"csrPem"`
	LanCSRPEM string `json:"lanCsrPem,omitempty"`
}

// EnrollResult 后端 /v1/nodes/enroll 或 /v1/nodes/{id}/renew 返回的证书包。
type EnrollResult struct {
	NodeID           string `json:"nodeId"`
	Name             string `json:"name,omitempty"`
	Owner            string `json:"owner"`
	CertPEM          string `json:"certPem"`
	CAPEM            string `json:"caPem,omitempty"`
	CertSerial       string `json:"certSerial"`
	CertExpiresAt    string `json:"certExpiresAt"`
	LanCertPEM       string `json:"lanCertPem,omitempty"`
	LanCertSerial    string `json:"lanCertSerial,omitempty"`
	LanCertExpiresAt string `json:"lanCertExpiresAt,omitempty"`
}

// Status 给前端 UI 的安全快照(不含私钥与 PEM)。
type Status struct {
	Enrolled         bool            `json:"enrolled"`
	Running          bool            `json:"running"`
	Connected        bool            `json:"connected"`
	AutoStart        bool            `json:"autoStart"`
	HasLanCert       bool            `json:"hasLanCert"`
	NeedsRenew       bool            `json:"needsRenew"`
	NodeID           string          `json:"nodeId"`
	Name             string          `json:"name"`
	Owner            string          `json:"owner"`
	CloudAddr        string          `json:"cloudAddr"`
	CertSerial       string          `json:"certSerial"`
	CertExpiresAt    string          `json:"certExpiresAt"`
	LanCertExpiresAt string          `json:"lanCertExpiresAt"`
	LastErr          string          `json:"lastErr"`
	SuggestedLanIP   string          `json:"suggestedLanIp"`
	Services         []ServiceConfig `json:"services"`
	Shares           []ShareConfig   `json:"shares"`
	LanRelay         LanRelayConfig  `json:"lanRelay"`
}

// persistedState 序列化后经 secretstore.BlobStore 加密写入 node.json。
type persistedState struct {
	NodeID           string          `json:"node_id"`
	Name             string          `json:"name"`
	Owner            string          `json:"owner"`
	CloudAddr        string          `json:"cloud_addr"`
	AutoStart        bool            `json:"auto_start"`
	CAPEM            string          `json:"ca_pem"`
	ClientCertPEM    string          `json:"client_cert_pem"`
	ClientKeyPEM     string          `json:"client_key_pem"`
	CertSerial       string          `json:"cert_serial"`
	CertExpiresAt    string          `json:"cert_expires_at"`
	LanCertPEM       string          `json:"lan_cert_pem,omitempty"`
	LanKeyPEM        string          `json:"lan_key_pem,omitempty"`
	LanCertSerial    string          `json:"lan_cert_serial,omitempty"`
	LanCertExpiresAt string          `json:"lan_cert_expires_at,omitempty"`
	Services         []ServiceConfig `json:"services,omitempty"`
	Shares           []ShareConfig   `json:"shares,omitempty"`
	LanRelay         LanRelayConfig  `json:"lan_relay"`
}

type pendingKeys struct {
	clientPub ed25519.PublicKey
	clientKey []byte
	lanPub    ed25519.PublicKey
	lanKey    []byte
	wantLan   bool
}

type nodeRunner interface {
	Run(ctx context.Context) error
	Stop(ctx context.Context) error
	State() nodecore.State
}

// Manager 管理最多一个本机嵌入式 nodecore 实例。
type Manager struct {
	store    secretstore.BlobStore
	onChange func(Status)
	now      func() time.Time
	// newRunner 供单测替换真实 nodecore。
	newRunner func(cfg nodecore.Config) (nodeRunner, error)

	mu        sync.Mutex
	st        persistedState
	pending   *pendingKeys
	active    nodeRunner
	runCancel context.CancelFunc
	running   bool
	connected bool
	lastErr   string
	loadErr   string
}

// New 创建 Manager 并尝试从 store 加载已持久化状态(文件不存在视为未注册)。
func New(store secretstore.BlobStore, onChange func(Status)) *Manager {
	m := &Manager{
		store:    store,
		onChange: onChange,
		now:      time.Now,
		newRunner: func(cfg nodecore.Config) (nodeRunner, error) {
			return nodecore.New(cfg)
		},
	}
	if store != nil {
		raw, err := store.Load()
		if err != nil {
			m.loadErr = fmt.Sprintf("读取本机节点状态失败: %v", err)
		} else if len(raw) > 0 {
			var ps persistedState
			if err := json.Unmarshal(raw, &ps); err != nil {
				m.loadErr = fmt.Sprintf("解析本机节点状态失败: %v", err)
			} else {
				m.st = ps
			}
		}
	}
	return m
}

// Status 返回当前安全状态快照(深拷贝切片,无私钥/PEM)。
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshotLocked()
}

func (m *Manager) snapshotLocked() Status {
	svcs := make([]ServiceConfig, len(m.st.Services))
	copy(svcs, m.st.Services)
	shares := make([]ShareConfig, len(m.st.Shares))
	copy(shares, m.st.Shares)
	enrolled := m.st.NodeID != "" && m.st.ClientCertPEM != "" && m.st.ClientKeyPEM != "" && m.st.CAPEM != ""
	needsRenew := false
	if enrolled && m.st.CertExpiresAt != "" && m.now != nil {
		if exp, err := time.Parse(time.RFC3339, m.st.CertExpiresAt); err == nil {
			needsRenew = exp.Sub(m.now()) <= RenewWindow
		}
	}
	lastErr := m.lastErr
	if lastErr == "" && m.loadErr != "" {
		lastErr = m.loadErr
	}
	return Status{
		Enrolled:         enrolled,
		Running:          m.running,
		Connected:        m.connected,
		AutoStart:        m.st.AutoStart,
		HasLanCert:       m.st.LanCertPEM != "" && m.st.LanKeyPEM != "",
		NeedsRenew:       needsRenew,
		NodeID:           m.st.NodeID,
		Name:             m.st.Name,
		Owner:            m.st.Owner,
		CloudAddr:        m.st.CloudAddr,
		CertSerial:       m.st.CertSerial,
		CertExpiresAt:    m.st.CertExpiresAt,
		LanCertExpiresAt: m.st.LanCertExpiresAt,
		LastErr:          lastErr,
		SuggestedLanIP:   suggestedLanIPv4(),
		Services:         svcs,
		Shares:           shares,
		LanRelay:         m.st.LanRelay,
	}
}

func (m *Manager) emit(st Status) {
	if m.onChange == nil {
		return
	}
	defer func() { _ = recover() }()
	m.onChange(st)
}

// PrepareCSR 在 Go 内生成 Ed25519 密钥对与 CSR,私钥仅留内存等待 CompleteEnroll/CompleteRenew。
func (m *Manager) PrepareCSR(wantLan bool) (CSRBundle, error) {
	cPub, cCSR, cKey, err := generateEd25519CSR("imtree-local-node")
	if err != nil {
		return CSRBundle{}, err
	}
	pk := &pendingKeys{
		clientPub: cPub,
		clientKey: cKey,
		wantLan:   wantLan,
	}
	out := CSRBundle{CSRPEM: string(cCSR)}
	if wantLan {
		lPub, lCSR, lKey, err := generateEd25519CSR("imtree-local-node-lan")
		if err != nil {
			return CSRBundle{}, err
		}
		pk.lanPub = lPub
		pk.lanKey = lKey
		out.LanCSRPEM = string(lCSR)
	}
	m.mu.Lock()
	m.pending = pk
	m.mu.Unlock()
	return out, nil
}

// CompleteEnroll 校验服务端签发的证书与内存待用私钥匹配后加密落盘。
func (m *Manager) CompleteEnroll(res EnrollResult, cloudAddr string) (Status, error) {
	nodeID := strings.TrimSpace(res.NodeID)
	owner := strings.TrimSpace(res.Owner)
	caPEM := strings.TrimSpace(res.CAPEM)
	certPEM := strings.TrimSpace(res.CertPEM)
	if nodeID == "" {
		return m.Status(), errors.New("enroll 响应缺少 node_id")
	}
	if owner == "" {
		return m.Status(), errors.New("enroll 响应缺少 owner")
	}
	if caPEM == "" {
		return m.Status(), errors.New("enroll 响应缺少 ca_pem")
	}
	if certPEM == "" {
		return m.Status(), errors.New("enroll 响应缺少 cert_pem")
	}

	m.mu.Lock()
	pk := m.pending
	m.mu.Unlock()
	if pk == nil || len(pk.clientKey) == 0 {
		return m.Status(), errors.New("没有待确认的 CSR 密钥对,请先调用 PrepareCSR")
	}

	if err := verifyCertMatchesEd25519([]byte(certPEM), pk.clientPub); err != nil {
		return m.Status(), fmt.Errorf("主节点证书与本机私钥不匹配: %w", err)
	}
	var lanCertPEM, lanKeyPEM, lanSerial, lanExp string
	if strings.TrimSpace(res.LanCertPEM) != "" {
		if !pk.wantLan || len(pk.lanKey) == 0 {
			return m.Status(), errors.New("收到意外的 LAN 证书,本机未生成对应密钥")
		}
		if err := verifyCertMatchesEd25519([]byte(res.LanCertPEM), pk.lanPub); err != nil {
			return m.Status(), fmt.Errorf("LAN 证书与本机私钥不匹配: %w", err)
		}
		lanCertPEM = strings.TrimSpace(res.LanCertPEM)
		lanKeyPEM = string(pk.lanKey)
		lanSerial = strings.TrimSpace(res.LanCertSerial)
		lanExp = strings.TrimSpace(res.LanCertExpiresAt)
	} else if pk.wantLan {
		return m.Status(), errors.New("未收到所请求的 LAN 证书")
	}

	// 若已有旧实例在运行,先停掉再切换身份。
	m.Stop()

	name := strings.TrimSpace(res.Name)
	if name == "" {
		name = nodeID
	}
	m.mu.Lock()
	next := persistedState{
		NodeID:           nodeID,
		Name:             name,
		Owner:            owner,
		CloudAddr:        strings.TrimSpace(cloudAddr),
		AutoStart:        m.st.AutoStart,
		CAPEM:            caPEM,
		ClientCertPEM:    certPEM,
		ClientKeyPEM:     string(pk.clientKey),
		CertSerial:       strings.TrimSpace(res.CertSerial),
		CertExpiresAt:    strings.TrimSpace(res.CertExpiresAt),
		LanCertPEM:       lanCertPEM,
		LanKeyPEM:        lanKeyPEM,
		LanCertSerial:    lanSerial,
		LanCertExpiresAt: lanExp,
		Services:         cloneServices(m.st.Services),
		Shares:           cloneShares(m.st.Shares),
		LanRelay:         m.st.LanRelay,
	}
	if err := m.saveLocked(next); err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	m.st = next
	m.pending = nil
	m.lastErr = ""
	m.loadErr = ""
	st := m.snapshotLocked()
	m.mu.Unlock()
	m.emit(st)
	return st, nil
}

// CompleteRenew 更新已注册节点的叶证书(若本次含 LAN 证书则一并更新,否则保留原 LAN 证书);
// 若续期前节点正在运行,自动使用新证书热重启。
func (m *Manager) CompleteRenew(res EnrollResult) (Status, error) {
	m.mu.Lock()
	curID := m.st.NodeID
	pk := m.pending
	wasRunning := m.running
	curCloud := m.st.CloudAddr
	m.mu.Unlock()

	if curID == "" {
		return m.Status(), errors.New("本机节点尚未注册")
	}
	if strings.TrimSpace(res.NodeID) != "" && strings.TrimSpace(res.NodeID) != curID {
		return m.Status(), fmt.Errorf("续期返回的 node_id(%s)与本机(%s)不一致", res.NodeID, curID)
	}
	certPEM := strings.TrimSpace(res.CertPEM)
	if certPEM == "" {
		return m.Status(), errors.New("续期响应缺少 cert_pem")
	}
	if pk == nil || len(pk.clientKey) == 0 {
		return m.Status(), errors.New("没有待确认的 CSR 密钥对,请先调用 PrepareCSR")
	}
	if err := verifyCertMatchesEd25519([]byte(certPEM), pk.clientPub); err != nil {
		return m.Status(), fmt.Errorf("续期证书与本机私钥不匹配: %w", err)
	}
	updateLan := strings.TrimSpace(res.LanCertPEM) != ""
	if updateLan {
		if !pk.wantLan || len(pk.lanKey) == 0 {
			return m.Status(), errors.New("收到意外的 LAN 证书,本机未生成对应密钥")
		}
		if err := verifyCertMatchesEd25519([]byte(res.LanCertPEM), pk.lanPub); err != nil {
			return m.Status(), fmt.Errorf("续期 LAN 证书与本机私钥不匹配: %w", err)
		}
	} else if pk.wantLan {
		return m.Status(), errors.New("未收到所请求的 LAN 证书")
	}

	m.mu.Lock()
	next := m.st
	next.ClientCertPEM = certPEM
	next.ClientKeyPEM = string(pk.clientKey)
	next.CertSerial = strings.TrimSpace(res.CertSerial)
	next.CertExpiresAt = strings.TrimSpace(res.CertExpiresAt)
	if ca := strings.TrimSpace(res.CAPEM); ca != "" {
		next.CAPEM = ca
	}
	if owner := strings.TrimSpace(res.Owner); owner != "" {
		next.Owner = owner
	}
	if name := strings.TrimSpace(res.Name); name != "" {
		next.Name = name
	}
	if updateLan {
		next.LanCertPEM = strings.TrimSpace(res.LanCertPEM)
		next.LanKeyPEM = string(pk.lanKey)
		next.LanCertSerial = strings.TrimSpace(res.LanCertSerial)
		next.LanCertExpiresAt = strings.TrimSpace(res.LanCertExpiresAt)
	}
	if err := m.saveLocked(next); err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	m.st = next
	m.pending = nil
	m.lastErr = ""
	st := m.snapshotLocked()
	m.mu.Unlock()

	if wasRunning && (len(st.Services) > 0 || len(st.Shares) > 0) {
		m.Stop()
		return m.Start(curCloud)
	}
	m.emit(st)
	return st, nil
}

// SaveConfig 校验并持久化本机服务/共享目录/LAN Relay 配置;
// 若运行中且仍有资源则平滑重启以触发全量 SVC_REG 重注册;资源清空则停止节点。
func (m *Manager) SaveConfig(cfg ConfigUpdate) (Status, error) {
	svcs, err := validateServices(cfg.Services)
	if err != nil {
		return m.Status(), err
	}
	shares, err := validateShares(cfg.Shares)
	if err != nil {
		return m.Status(), err
	}
	m.mu.Lock()
	hasLanCert := m.st.LanCertPEM != "" && m.st.LanKeyPEM != ""
	wasRunning := m.running
	m.mu.Unlock()

	lanCfg, err := validateLanRelay(cfg.LanRelay, hasLanCert)
	if err != nil {
		return m.Status(), err
	}

	m.mu.Lock()
	next := m.st
	if strings.TrimSpace(cfg.CloudAddr) != "" {
		next.CloudAddr = strings.TrimSpace(cfg.CloudAddr)
	}
	next.AutoStart = cfg.AutoStart
	next.Services = svcs
	next.Shares = shares
	next.LanRelay = lanCfg
	if err := m.saveLocked(next); err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	m.st = next
	st := m.snapshotLocked()
	m.mu.Unlock()

	if wasRunning {
		m.Stop()
		if st.Enrolled && (len(svcs) > 0 || len(shares) > 0) {
			return m.Start(st.CloudAddr)
		}
		st = m.Status()
	}
	m.emit(st)
	return st, nil
}

// Start 启动本机嵌入式 nodecore 实例。
func (m *Manager) Start(cloudAddr string) (Status, error) {
	m.mu.Lock()
	if m.running {
		st := m.snapshotLocked()
		m.mu.Unlock()
		return st, errors.New("本机节点已在运行")
	}
	if m.st.NodeID == "" || m.st.ClientCertPEM == "" || m.st.ClientKeyPEM == "" || m.st.CAPEM == "" {
		m.mu.Unlock()
		return m.Status(), errors.New("本机节点尚未注册,请先点击「注册本机节点」")
	}
	if len(m.st.Services) == 0 && len(m.st.Shares) == 0 {
		m.mu.Unlock()
		return m.Status(), errors.New("请至少配置一个本机服务或共享目录后再启动")
	}
	cloud := strings.TrimSpace(cloudAddr)
	if cloud == "" {
		cloud = strings.TrimSpace(m.st.CloudAddr)
	}
	if cloud == "" {
		m.mu.Unlock()
		return m.Status(), errors.New("缺少云端节点口地址(host:8445)")
	}
	if cloud != m.st.CloudAddr {
		next := m.st
		next.CloudAddr = cloud
		if err := m.saveLocked(next); err != nil {
			m.mu.Unlock()
			return m.Status(), err
		}
		m.st = next
	}
	ps := m.st
	hasLanCert := ps.LanCertPEM != "" && ps.LanKeyPEM != ""
	lanCfg, err := validateLanRelay(ps.LanRelay, hasLanCert)
	if err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	svcs, err := validateServices(ps.Services)
	if err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	shares, err := validateShares(ps.Shares)
	if err != nil {
		m.mu.Unlock()
		return m.Status(), err
	}
	m.mu.Unlock()

	ncSvcs := make([]nodecore.Service, 0, len(svcs))
	for _, s := range svcs {
		name := s.Name
		if name == "" {
			name = s.Key
		}
		proto := s.Proto
		if proto == "" {
			proto = "tcp"
		}
		ncSvcs = append(ncSvcs, nodecore.Service{
			ID:        ps.NodeID + ":" + s.Key,
			Name:      name,
			Proto:     proto,
			LocalAddr: s.LocalAddr,
			BindConv:  s.BindConv,
		})
	}
	ncShares := make([]nodecore.Share, 0, len(shares))
	for _, sh := range shares {
		ncShares = append(ncShares, nodecore.Share{
			Name:     sh.Name,
			Path:     sh.Path,
			BindConv: sh.BindConv,
			ReadOnly: sh.ReadOnly,
		})
	}
	ncCfg := nodecore.Config{
		CloudAddr:     cloud,
		CAPEM:         []byte(ps.CAPEM),
		NodeID:        ps.NodeID,
		Owner:         ps.Owner,
		ClientCertPEM: []byte(ps.ClientCertPEM),
		ClientKeyPEM:  []byte(ps.ClientKeyPEM),
		Services:      ncSvcs,
		Shares:        ncShares,
		OnState: func(ns nodecore.State) {
			m.mu.Lock()
			if m.running {
				m.connected = ns.Connected
				if ns.LastErr != "" {
					m.lastErr = ns.LastErr
				} else if ns.Connected {
					m.lastErr = ""
				}
			}
			snap := m.snapshotLocked()
			m.mu.Unlock()
			go m.emit(snap)
		},
	}
	if lanCfg.Enabled {
		ncCfg.LanRelay = &nodecore.LanRelay{
			Listen:    lanCfg.Listen,
			Advertise: lanCfg.Advertise,
			CertPEM:   []byte(ps.LanCertPEM),
			KeyPEM:    []byte(ps.LanKeyPEM),
		}
	}

	runner, err := m.newRunner(ncCfg)
	if err != nil {
		m.mu.Lock()
		m.lastErr = err.Error()
		st := m.snapshotLocked()
		m.mu.Unlock()
		m.emit(st)
		return st, err
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		cancel()
		stopCtx, stopCancel := context.WithTimeout(context.Background(), stopTimeout)
		_ = runner.Stop(stopCtx)
		stopCancel()
		return m.Status(), errors.New("本机节点已在运行")
	}
	m.active = runner
	m.runCancel = cancel
	m.running = true
	m.connected = false
	m.lastErr = ""
	st := m.snapshotLocked()
	m.mu.Unlock()
	m.emit(st)

	go func() {
		runErr := runner.Run(ctx)
		stopCtx, stopCancel := context.WithTimeout(context.Background(), stopTimeout)
		_ = runner.Stop(stopCtx)
		stopCancel()

		m.mu.Lock()
		if m.active == runner {
			m.active = nil
			m.runCancel = nil
			m.running = false
			m.connected = false
			if runErr != nil && !errors.Is(runErr, context.Canceled) {
				m.lastErr = runErr.Error()
			}
		}
		snap := m.snapshotLocked()
		m.mu.Unlock()
		m.emit(snap)
	}()
	return st, nil
}

// Stop 停止当前运行的 nodecore 实例(幂等,保留持久化状态)。
func (m *Manager) Stop() {
	m.mu.Lock()
	active := m.active
	cancel := m.runCancel
	m.active = nil
	m.runCancel = nil
	m.running = false
	m.connected = false
	st := m.snapshotLocked()
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if active != nil {
		ctx, c := context.WithTimeout(context.Background(), stopTimeout)
		_ = active.Stop(ctx)
		c()
	}
	m.emit(st)
}

// Reset 停止节点、清空内存状态与待用密钥,并删除持久化加密文件(幂等)。
func (m *Manager) Reset() error {
	m.Stop()
	m.mu.Lock()
	m.st = persistedState{}
	m.pending = nil
	m.lastErr = ""
	m.loadErr = ""
	st := m.snapshotLocked()
	store := m.store
	m.mu.Unlock()

	var err error
	if store != nil {
		err = store.Remove()
	}
	m.emit(st)
	return err
}

func (m *Manager) saveLocked(ps persistedState) error {
	if m.store == nil {
		return nil
	}
	raw, err := json.Marshal(ps)
	if err != nil {
		return fmt.Errorf("序列化本机节点状态失败: %w", err)
	}
	if err := m.store.Save(raw); err != nil {
		return fmt.Errorf("保存本机节点状态失败: %w", err)
	}
	return nil
}

func generateEd25519CSR(cn string) (ed25519.PublicKey, []byte, []byte, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("生成 Ed25519 密钥失败: %w", err)
	}
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject: pkix.Name{CommonName: cn},
	}, priv)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("生成 CSR 失败: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("编码私钥失败: %w", err)
	}
	csrPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDER})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	return pub, csrPEM, keyPEM, nil
}

func verifyCertMatchesEd25519(certPEM []byte, wantPub ed25519.PublicKey) error {
	block, _ := pem.Decode(bytes.TrimSpace(certPEM))
	if block == nil || block.Type != "CERTIFICATE" {
		return errors.New("证书 PEM 解析失败")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return fmt.Errorf("证书解析失败: %w", err)
	}
	gotPub, ok := cert.PublicKey.(ed25519.PublicKey)
	if !ok || len(gotPub) != ed25519.PublicKeySize {
		return errors.New("证书公钥不是 Ed25519")
	}
	if !bytes.Equal(gotPub, wantPub) {
		return errors.New("公钥指纹不一致")
	}
	return nil
}

func validateServices(in []ServiceConfig) ([]ServiceConfig, error) {
	out := make([]ServiceConfig, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, s := range in {
		key := strings.TrimSpace(s.Key)
		if !svcKeyRe.MatchString(key) {
			return nil, fmt.Errorf("第 %d 个服务标识 %q 非法(仅允许小写字母/数字/._-,长度 1..32)", i+1, s.Key)
		}
		if strings.HasPrefix(key, "share:") {
			return nil, fmt.Errorf("第 %d 个服务标识不能以 share: 开头", i+1)
		}
		if seen[key] {
			return nil, fmt.Errorf("服务标识 %q 重复", key)
		}
		seen[key] = true
		proto := strings.ToLower(strings.TrimSpace(s.Proto))
		if proto == "" {
			proto = "tcp"
		}
		if proto != "http" && proto != "tcp" && proto != "udp" {
			return nil, fmt.Errorf("服务 %q 协议 %q 非法(仅支持 http/tcp/udp)", key, s.Proto)
		}
		addr := strings.TrimSpace(s.LocalAddr)
		host, portStr, err := net.SplitHostPort(addr)
		if err != nil || strings.TrimSpace(host) == "" {
			return nil, fmt.Errorf("服务 %q 本地地址 %q 非法(须 host:port)", key, s.LocalAddr)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("服务 %q 本地端口 %q 非法(须 1..65535)", key, portStr)
		}
		name := strings.TrimSpace(s.Name)
		if name == "" {
			name = key
		}
		out = append(out, ServiceConfig{
			Key:       key,
			Name:      name,
			Proto:     proto,
			LocalAddr: addr,
			BindConv:  strings.TrimSpace(s.BindConv),
		})
	}
	return out, nil
}

func validateShares(in []ShareConfig) ([]ShareConfig, error) {
	out := make([]ShareConfig, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, sh := range in {
		name := strings.TrimSpace(sh.Name)
		n := utf8.RuneCountInString(name)
		if n < 1 || n > 64 {
			return nil, fmt.Errorf("第 %d 个共享目录名称长度须为 1..64", i+1)
		}
		if strings.ContainsAny(name, `/\:`) || strings.Contains(name, "..") {
			return nil, fmt.Errorf("共享目录名称 %q 不能包含 /、\\、: 或 ..", name)
		}
		if seen[name] {
			return nil, fmt.Errorf("共享目录名称 %q 重复", name)
		}
		seen[name] = true
		path := strings.TrimSpace(sh.Path)
		if path == "" || !filepath.IsAbs(path) {
			return nil, fmt.Errorf("共享目录 %q 路径必须为绝对路径", name)
		}
		fi, err := os.Stat(path)
		if err != nil {
			return nil, fmt.Errorf("共享目录 %q 路径不可用: %w", name, err)
		}
		if !fi.IsDir() {
			return nil, fmt.Errorf("共享目录 %q 路径不是目录", name)
		}
		out = append(out, ShareConfig{
			Name:     name,
			Path:     filepath.Clean(path),
			BindConv: strings.TrimSpace(sh.BindConv),
			ReadOnly: sh.ReadOnly,
		})
	}
	return out, nil
}

func validateLanRelay(cfg LanRelayConfig, hasLanCert bool) (LanRelayConfig, error) {
	listen := strings.TrimSpace(cfg.Listen)
	adv := strings.TrimSpace(cfg.Advertise)
	if !cfg.Enabled {
		return LanRelayConfig{Enabled: false, Listen: listen, Advertise: adv}, nil
	}
	if !hasLanCert {
		return LanRelayConfig{}, errors.New("启用局域网加速转发前需先签发 LAN 证书(点击续期/开启即可自动补签)")
	}
	if listen == "" {
		listen = DefaultLanRelayListen
	}
	lhost, lport, err := net.SplitHostPort(listen)
	if err != nil {
		return LanRelayConfig{}, fmt.Errorf("LAN 监听地址 %q 非法(须 host:port)", listen)
	}
	if p, perr := strconv.Atoi(lport); perr != nil || p < 1 || p > 65535 {
		return LanRelayConfig{}, fmt.Errorf("LAN 监听端口 %q 非法", lport)
	}
	if adv == "" {
		ip := net.ParseIP(lhost)
		if lhost == "" || lhost == "0.0.0.0" || lhost == "::" || (ip != nil && ip.IsUnspecified()) {
			return LanRelayConfig{}, errors.New("监听通配地址时必须显式填写 LAN 通告地址(如 局域网IP:9443)")
		}
		adv = listen
	} else {
		ahost, aport, aerr := net.SplitHostPort(adv)
		if aerr != nil || strings.TrimSpace(ahost) == "" {
			return LanRelayConfig{}, fmt.Errorf("LAN 通告地址 %q 非法(须 host:port)", adv)
		}
		if p, perr := strconv.Atoi(aport); perr != nil || p < 1 || p > 65535 {
			return LanRelayConfig{}, fmt.Errorf("LAN 通告端口 %q 非法", aport)
		}
	}
	return LanRelayConfig{Enabled: true, Listen: listen, Advertise: adv}, nil
}

func cloneServices(in []ServiceConfig) []ServiceConfig {
	if len(in) == 0 {
		return nil
	}
	out := make([]ServiceConfig, len(in))
	copy(out, in)
	return out
}

func cloneShares(in []ShareConfig) []ShareConfig {
	if len(in) == 0 {
		return nil
	}
	out := make([]ShareConfig, len(in))
	copy(out, in)
	return out
}

func suggestedLanIPv4() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() {
			continue
		}
		v4 := ipNet.IP.To4()
		if v4 == nil || v4.IsLinkLocalUnicast() {
			continue
		}
		return v4.String()
	}
	return ""
}
