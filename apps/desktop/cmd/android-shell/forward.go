// forward.go: Android App 仅转发模式（临时分享深链）的控制面。
//
// 流程：Kotlin 收到 imtree://share?server=&ticket= 后调用 /__shell/ForwardRedeem：
//  1. 用同一套 TLS 信任（系统根或安装包内置开发根 CA）向服务器 redeem ticket（client=app）；
//  2. 以临时 agent_token 启动独立引擎，只允许映射该 share 的单个 service_id，StatePath 为空
//     （绝不覆盖正常账号的 engine.json，也不写聊天登录态）；
//  3. 到 expires_at 或用户点停止时关闭本地引擎并撤销该临时分享；停止时用 agent_token 调用
//     /v1/temp-shares/{id}/stop（接收方只能停自己的 share）。
//
// 安全：ticket/token 只在内存，不写文件、不进日志、不返回给 Web 页面（ForwardStatus 不含 token）。
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"imtreefrontend/desktop/internal/engine"
	"imtreefrontend/desktop/internal/proxy"
)

// allowPrivateForward 在 Debug 构建(-tags devca)下允许本机回环/私网联调;Release 构建默认禁止。
var allowPrivateForward = isDebugBuild

func isPublicUnicastIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	return !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() &&
		!ip.IsLinkLocalMulticast() && !ip.IsUnspecified() && !ip.IsMulticast()
}

func validateForwardServerURL(raw string) error {
	if allowPrivateForward {
		return proxy.ValidateBackendURL(raw)
	}
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(raw), "/"))
	if err != nil || u.Host == "" {
		return fmt.Errorf("服务器地址不合法: %q", raw)
	}
	if u.Scheme != "https" {
		return errors.New("临时转发服务器必须使用 https://")
	}
	h := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") ||
		strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal") {
		return errors.New("正式构建禁止临时转发指向本机或内网域名")
	}
	if ip := net.ParseIP(h); ip != nil && !isPublicUnicastIP(ip) {
		return errors.New("正式构建禁止临时转发指向回环或私网 IP")
	}
	return nil
}

type forwardSession struct {
	Server        string
	ShareID       string
	Token         string // 仅内存；绝不下发到页面
	ServiceID     string
	ServiceName   string
	Proto         string
	ExpiresAt     int64
	Cloud         string
	CAPEM         []byte
	UseSystemRoot bool
}

type forwardStatus struct {
	Active      bool   `json:"active"`
	ServiceID   string `json:"serviceId"`
	ServiceName string `json:"serviceName"`
	Proto       string `json:"proto"`
	LocalAddr   string `json:"localAddr"`
	State       string `json:"state"`
	LastErr     string `json:"lastErr"`
	ExpiresAt   int64  `json:"expiresAt"`
	Server      string `json:"server"`
}

type redeemResp struct {
	ShareID     string `json:"share_id"`
	Token       string `json:"token"`
	ServiceID   string `json:"service_id"`
	ServiceName string `json:"service_name"`
	Proto       string `json:"proto"`
	ExpiresAt   int64  `json:"expires_at"`
	Server      string `json:"server"`
	FrameAddr   string `json:"frame_addr,omitempty"`
	CloudAddr   string `json:"cloud_addr,omitempty"`
}

// forwardRedeem 兑换 ticket、停掉旧临时转发并启动独立仅转发引擎(绝不影响主账号引擎 c.mgr)。
func (c *control) forwardRedeem(ctx context.Context, server, ticket string) (any, error) {
	server = strings.TrimRight(strings.TrimSpace(server), "/")
	if err := validateForwardServerURL(server); err != nil {
		return nil, err
	}
	if ticket == "" || len(ticket) > 512 {
		return nil, errors.New("ticket 非法")
	}
	// 仅停掉上一次临时转发(不动主账号引擎 c.mgr)
	c.clearForward(true)
	res, usedCA, err := c.redeemTicket(ctx, server, ticket)
	if err != nil {
		return nil, err
	}
	if res.Token == "" || res.ServiceID == "" || res.ExpiresAt <= time.Now().Unix() {
		return nil, errors.New("服务器返回的临时凭证不完整")
	}
	cloud := strings.TrimSpace(res.FrameAddr)
	if cloud == "" {
		cloud = strings.TrimSpace(res.CloudAddr)
	}
	if cloud == "" {
		cloud, err = forwardCloudAddr(server)
		if err != nil {
			return nil, err
		}
	}
	fs := &forwardSession{
		Server: server, ShareID: res.ShareID, Token: res.Token,
		ServiceID: res.ServiceID, ServiceName: res.ServiceName,
		Proto: res.Proto, ExpiresAt: res.ExpiresAt, Cloud: cloud,
		CAPEM: usedCA, UseSystemRoot: usedCA == nil,
	}
	_, err = c.forwardManager().Start(engine.Config{
		Cloud:          cloud,
		CAPEM:          usedCA,
		UseSystemRoots: usedCA == nil,
		AgentToken:     res.Token,
		OnlyService:    res.ServiceID,
		DeviceName:     c.deviceName,
		Mappings:       map[string]string{res.ServiceID: "0"},
	})
	if err != nil {
		c.revokeRemote(fs)
		return nil, err
	}
	c.fwdMu.Lock()
	c.fwd = fs
	c.fwdTimer = time.AfterFunc(time.Until(time.Unix(res.ExpiresAt, 0)), func() {
		c.expireForward(res.ShareID)
	})
	c.fwdMu.Unlock()
	return c.forwardStatus(), nil
}

// forwardStatus 返回仅转发状态（不含 agent token）。
func (c *control) forwardStatus() forwardStatus {
	c.fwdMu.Lock()
	fs := c.fwd
	c.fwdMu.Unlock()
	if fs == nil {
		return forwardStatus{}
	}
	st := c.forwardManager().Status()
	local := ""
	if st.Addrs != nil {
		local = st.Addrs[fs.ServiceID]
	}
	return forwardStatus{
		Active: st.Running, ServiceID: fs.ServiceID, ServiceName: fs.ServiceName,
		Proto: fs.Proto, LocalAddr: local, State: st.State, LastErr: st.LastErr,
		ExpiresAt: fs.ExpiresAt, Server: fs.Server,
	}
}

// forwardStop 用户主动停止：关引擎、撤销远端临时分享。
func (c *control) forwardStop() (any, error) {
	c.clearForward(true)
	return map[string]any{"stopped": true}, nil
}

// clearForward 停掉当前引擎并清理仅转发状态；revoke=true 时撤销远端 share。
func (c *control) clearForward(revoke bool) {
	c.fwdMu.Lock()
	fs := c.fwd
	timer := c.fwdTimer
	c.fwd = nil
	c.fwdTimer = nil
	c.fwdMu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	c.forwardManager().Stop()
	if revoke && fs != nil {
		c.revokeRemote(fs)
	}
}

// expireForward 仅当当前仍是这条 share 时到期收尾（防止旧 timer 误停新 share）。
func (c *control) expireForward(shareID string) {
	c.fwdMu.Lock()
	if c.fwd == nil || c.fwd.ShareID != shareID {
		c.fwdMu.Unlock()
		return
	}
	c.fwd = nil
	c.fwdTimer = nil
	c.fwdMu.Unlock()
	c.forwardManager().Stop()
}

// redeemTicket 用系统根证书试一次；失败且安装包带开发根 CA 时再用内置根重试。
// 返回实际成功的 CA（nil 表示系统根 / 公网证书）。
func (c *control) redeemTicket(ctx context.Context, server, ticket string) (redeemResp, []byte, error) {
	res, err := c.postRedeem(ctx, server, ticket, nil)
	if err == nil {
		return res, nil, nil
	}
	if len(c.caDefault) == 0 || !isCertTrustError(err) {
		return redeemResp{}, nil, err
	}
	res2, err2 := c.postRedeem(ctx, server, ticket, c.caDefault)
	if err2 == nil {
		return res2, c.caDefault, nil
	}
	return redeemResp{}, nil, err2
}

func isCertTrustError(err error) bool {
	if err == nil {
		return false
	}
	var ua x509.UnknownAuthorityError
	return errors.As(err, &ua)
}

func (c *control) postRedeem(ctx context.Context, server, ticket string, caPEM []byte) (redeemResp, error) {
	body, _ := json.Marshal(map[string]string{"ticket": ticket, "client": "app"})
	rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, http.MethodPost, server+"/v1/temp-shares/redeem", bytes.NewReader(body))
	if err != nil {
		return redeemResp{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	client, err := forwardHTTPClient(caPEM)
	if err != nil {
		return redeemResp{}, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return redeemResp{}, fmt.Errorf("兑换临时分享失败: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &e)
		if e.Error.Message != "" {
			return redeemResp{}, fmt.Errorf("兑换临时分享失败: %s", e.Error.Message)
		}
		return redeemResp{}, fmt.Errorf("兑换临时分享失败: HTTP %d", resp.StatusCode)
	}
	var out redeemResp
	if err := json.Unmarshal(raw, &out); err != nil {
		return redeemResp{}, errors.New("服务器返回的临时分享响应无法解析")
	}
	return out, nil
}

// revokeRemote 调 POST /v1/temp-shares/{id}/stop（Bearer agent_token）；失败忽略，因为
// 服务器端 share 也会按 TTL 自动过期。
func (c *control) revokeRemote(fs *forwardSession) {
	if fs == nil || fs.Server == "" || fs.ShareID == "" || fs.Token == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		fs.Server+"/v1/temp-shares/"+url.PathEscape(fs.ShareID)+"/stop", strings.NewReader("{}"))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+fs.Token)
	client, err := forwardHTTPClient(fs.CAPEM)
	if err != nil {
		return
	}
	resp, err := client.Do(req)
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
}

func forwardHTTPClient(caPEM []byte) (*http.Client, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if len(caPEM) > 0 {
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(caPEM) {
			return nil, errors.New("根 CA 解析失败")
		}
		cfg.RootCAs = pool
	}
	tr := &http.Transport{TLSClientConfig: cfg}
	if !allowPrivateForward {
		dialer := &net.Dialer{Timeout: 10 * time.Second}
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("解析服务器地址失败: %w", err)
			}
			for _, ip := range ips {
				if !isPublicUnicastIP(ip.IP) {
					return nil, errors.New("正式构建禁止临时转发拨号至回环或私网地址")
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		}
	}
	return &http.Client{
		Timeout:   20 * time.Second,
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}

// forwardCloudAddr 从服务器 URL 推导帧隧道地址：同一主机 + 8444（与网页登录同口径）。
func forwardCloudAddr(server string) (string, error) {
	u, err := url.Parse(server)
	if err != nil || u.Hostname() == "" {
		return "", fmt.Errorf("服务器地址不合法: %q", server)
	}
	return net.JoinHostPort(u.Hostname(), "8444"), nil
}
