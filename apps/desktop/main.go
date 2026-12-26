// imtree 桌面壳(Windows)= Wails v2 + 后端 pkg/imtreeclient 引擎 + 同一份 Web 界面。
//
// 设计边界(DESIGN-FRONTEND §1、§10.6):
//  - 界面:直接复用 apps/web 的构建产物(嵌入,不重写第二套 UI);
//  - 控制面:与浏览器相同的协议核心(聊天/云盘/服务清单),跑在本进程里的 WebView 中;
//  - 数据面:引擎独立 device_id + 独立 L2 会话(不得与聊天会话共用 refresh,否则触发全端吊销);
//  - 引擎:复用后端 `imtree/pkg/imtreeclient`,不重写转发逻辑(go.mod 用 replace 指向本地后端克隆)。
package main

import (
	"embed"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

func hasArg(flag string) bool {
	for _, a := range os.Args[1:] {
		if a == flag {
			return true
		}
	}
	return false
}

// 前端产物在打包前由 scripts/desktop-build.sh 从 apps/web/dist 拷到 frontend/dist。
//
//go:embed all:frontend/dist
var assets embed.FS

func main() {
	app := NewApp()
	err := wails.Run(&options.App{
		Title:     "imtree",
		// 尺寸是 DIP:150% 缩放的 1920x1080 屏上,1280x860 会被放大成 1920x1290 物理像素,
		// 比屏幕还高 200px(实测底部被裁)。默认最大化,窗口尺寸只作为"未最大化"时的下限。
		WindowStartState:  options.Maximised,
		Width:             1180,
		Height:            760,
		MinWidth:          960,
		MinHeight:         640,
		StartHidden:       hasArg("--minimized"),
		// 保持 false:Wails Windows 实现里 HideWindowOnClose=true 会跳过 OnBeforeClose;
		// 关闭最小化到托盘由 app.beforeClose 统一控制。
		HideWindowOnClose: false,
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		// 骨架无品牌色(DESIGN achromatic-ledger):窗口底色用地面色,避免白闪
		BackgroundColour: &options.RGBA{R: 242, G: 244, B: 246, A: 1},
		OnStartup:        app.startup,
		OnBeforeClose:    app.beforeClose,
		OnShutdown:       app.shutdown,
		SingleInstanceLock: &options.SingleInstanceLock{
			UniqueId:               "com.imtree.desktop",
			OnSecondInstanceLaunch: app.onSecondInstance,
		},
		Bind: []interface{}{
			app,
		},
	})
	if err != nil {
		println("imtree 桌面壳启动失败:", err.Error())
	}
}
