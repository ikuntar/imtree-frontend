//go:build windows

package main

import (
	_ "embed"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

//go:embed build/windows/icon.ico
var trayIconICO []byte

const (
	wmDestroy     = 0x0002
	wmClose       = 0x0010
	wmQuit        = 0x0012
	wmCommand     = 0x0111
	wmUser        = 0x0400
	wmTrayIcon    = wmUser + 1
	wmLButtonUp   = 0x0202
	wmLButtonDbl  = 0x0203
	wmRButtonUp   = 0x0205
	wmContextMenu = 0x007B

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	mfString    = 0x00000000
	mfGrayed    = 0x00000001
	mfDisabled  = 0x00000002
	mfSeparator = 0x00000800

	tpmRightButton = 0x0002
	tpmBottomAlign = 0x0020
	tpmReturnCmd   = 0x0100

	imageIcon      = 1
	lrLoadFromFile = 0x00000010
	lrDefaultSize  = 0x00000040
	idiApplication = 32512
	swRestore      = 9

	menuIDOpen = 1001
	menuIDQuit = 1002
)

var (
	modUser32   = windows.NewLazySystemDLL("user32.dll")
	modShell32  = windows.NewLazySystemDLL("shell32.dll")
	modKernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procRegisterClassExW     = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW      = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow        = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW       = modUser32.NewProc("DefWindowProcW")
	procGetMessageW          = modUser32.NewProc("GetMessageW")
	procTranslateMessage     = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW     = modUser32.NewProc("DispatchMessageW")
	procPostMessageW         = modUser32.NewProc("PostMessageW")
	procPostQuitMessage      = modUser32.NewProc("PostQuitMessage")
	procRegisterWindowMsgW   = modUser32.NewProc("RegisterWindowMessageW")
	procCreatePopupMenu      = modUser32.NewProc("CreatePopupMenu")
	procDestroyMenu          = modUser32.NewProc("DestroyMenu")
	procAppendMenuW          = modUser32.NewProc("AppendMenuW")
	procTrackPopupMenu       = modUser32.NewProc("TrackPopupMenu")
	procGetCursorPos         = modUser32.NewProc("GetCursorPos")
	procSetForegroundWindow  = modUser32.NewProc("SetForegroundWindow")
	procFindWindowW          = modUser32.NewProc("FindWindowW")
	procShowWindow           = modUser32.NewProc("ShowWindow")
	procIsIconic             = modUser32.NewProc("IsIconic")
	procLoadImageW           = modUser32.NewProc("LoadImageW")
	procLoadIconW            = modUser32.NewProc("LoadIconW")
	procDestroyIcon          = modUser32.NewProc("DestroyIcon")
	procShellNotifyIconW     = modShell32.NewProc("Shell_NotifyIconW")
	procGetModuleHandleW     = modKernel32.NewProc("GetModuleHandleW")
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     windows.Handle
	hIcon         windows.Handle
	hCursor       windows.Handle
	hbrBackground windows.Handle
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       windows.Handle
}

type point struct {
	x, y int32
}

type winMsg struct {
	hwnd    windows.Handle
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             windows.Handle
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            windows.Handle
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         windows.GUID
	hBalloonIcon     windows.Handle
}

type trayController struct {
	mu             sync.Mutex
	hwnd           windows.Handle
	hIcon          windows.Handle
	customIcon     bool
	taskbarCreated uint32
	onOpen         func()
	onQuit         func()
	stopped        bool
	done           chan struct{}
}

var (
	activeTrayMu sync.Mutex
	activeTray   *trayController
)

func startTray(onOpen, onQuit func()) *trayController {
	tc := &trayController{
		onOpen: onOpen,
		onQuit: onQuit,
		done:   make(chan struct{}),
	}
	activeTrayMu.Lock()
	activeTray = tc
	activeTrayMu.Unlock()

	go tc.run()
	return tc
}

func (tc *trayController) stop() {
	tc.mu.Lock()
	if tc.stopped {
		tc.mu.Unlock()
		return
	}
	tc.stopped = true
	hwnd := tc.hwnd
	tc.mu.Unlock()

	if hwnd != 0 {
		procPostMessageW.Call(uintptr(hwnd), wmClose, 0, 0)
	}
	<-tc.done
}

func (tc *trayController) run() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(tc.done)

	hInst, _, _ := procGetModuleHandleW.Call(0)
	className, _ := windows.UTF16PtrFromString("ImtreeTrayWindowClass")
	tbMsgName, _ := windows.UTF16PtrFromString("TaskbarCreated")
	tbMsg, _, _ := procRegisterWindowMsgW.Call(uintptr(unsafe.Pointer(tbMsgName)))
	tc.taskbarCreated = uint32(tbMsg)

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     windows.Handle(hInst),
		lpszClassName: className,
	}
	procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwndRaw, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(className)),
		0,
		0, 0, 0, 0,
		0, 0,
		hInst,
		0,
	)
	if hwndRaw == 0 {
		return
	}
	hwnd := windows.Handle(hwndRaw)
	hIcon, custom := loadTrayIcon()

	tc.mu.Lock()
	if tc.stopped {
		tc.mu.Unlock()
		if custom && hIcon != 0 {
			procDestroyIcon.Call(uintptr(hIcon))
		}
		procDestroyWindow.Call(uintptr(hwnd))
		return
	}
	tc.hwnd = hwnd
	tc.hIcon = hIcon
	tc.customIcon = custom
	tc.mu.Unlock()

	tc.addIcon()

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

	tc.deleteIcon()
	if tc.customIcon && tc.hIcon != 0 {
		procDestroyIcon.Call(uintptr(tc.hIcon))
	}
	activeTrayMu.Lock()
	if activeTray == tc {
		activeTray = nil
	}
	activeTrayMu.Unlock()
}

func (tc *trayController) iconData() notifyIconDataW {
	var nid notifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = tc.hwnd
	nid.uID = 1
	nid.uFlags = nifMessage | nifIcon | nifTip
	nid.uCallbackMessage = wmTrayIcon
	nid.hIcon = tc.hIcon
	tip, _ := windows.UTF16FromString("imtree")
	copy(nid.szTip[:], tip)
	return nid
}

func (tc *trayController) addIcon() {
	nid := tc.iconData()
	procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
}

func (tc *trayController) deleteIcon() {
	nid := tc.iconData()
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
}

func (tc *trayController) showMenu() {
	hMenu, _, _ := procCreatePopupMenu.Call()
	if hMenu == 0 {
		return
	}
	defer procDestroyMenu.Call(hMenu)

	openText, _ := windows.UTF16PtrFromString("打开 imtree")
	statusText, _ := windows.UTF16PtrFromString("imtree 后台运行中")
	quitText, _ := windows.UTF16PtrFromString("退出 imtree")

	procAppendMenuW.Call(hMenu, mfString, menuIDOpen, uintptr(unsafe.Pointer(openText)))
	procAppendMenuW.Call(hMenu, mfString|mfGrayed|mfDisabled, 0, uintptr(unsafe.Pointer(statusText)))
	procAppendMenuW.Call(hMenu, mfSeparator, 0, 0)
	procAppendMenuW.Call(hMenu, mfString, menuIDQuit, uintptr(unsafe.Pointer(quitText)))

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(uintptr(tc.hwnd))

	cmd, _, _ := procTrackPopupMenu.Call(
		hMenu,
		tpmRightButton|tpmBottomAlign|tpmReturnCmd,
		uintptr(pt.x),
		uintptr(pt.y),
		0,
		uintptr(tc.hwnd),
		0,
	)
	procPostMessageW.Call(uintptr(tc.hwnd), 0, 0, 0)
	switch int(cmd) {
	case menuIDOpen:
		if tc.onOpen != nil {
			go tc.onOpen()
		}
	case menuIDQuit:
		if tc.onQuit != nil {
			go tc.onQuit()
		}
	}
}

func trayWndProc(hwnd windows.Handle, msg uint32, wParam, lParam uintptr) uintptr {
	activeTrayMu.Lock()
	tc := activeTray
	activeTrayMu.Unlock()

	if tc != nil && tc.taskbarCreated != 0 && msg == tc.taskbarCreated {
		tc.addIcon()
		return 0
	}

	switch msg {
	case wmTrayIcon:
		if tc != nil {
			switch uint32(lParam & 0xffff) {
			case wmLButtonUp, wmLButtonDbl:
				if tc.onOpen != nil {
					go tc.onOpen()
				}
			case wmRButtonUp, wmContextMenu:
				tc.showMenu()
			}
		}
		return 0
	case wmCommand:
		if tc != nil {
			switch int(wParam & 0xffff) {
			case menuIDOpen:
				if tc.onOpen != nil {
					go tc.onOpen()
				}
			case menuIDQuit:
				if tc.onQuit != nil {
					go tc.onQuit()
				}
			}
		}
		return 0
	case wmClose:
		procDestroyWindow.Call(uintptr(hwnd))
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(msg), wParam, lParam)
	return ret
}

func loadTrayIcon() (windows.Handle, bool) {
	if len(trayIconICO) > 0 {
		iconPath := filepath.Join(os.TempDir(), "imtree-tray-icon.ico")
		if err := os.WriteFile(iconPath, trayIconICO, 0o600); err == nil {
			p, _ := windows.UTF16PtrFromString(iconPath)
			h, _, _ := procLoadImageW.Call(0, uintptr(unsafe.Pointer(p)), imageIcon, 0, 0, lrLoadFromFile|lrDefaultSize)
			if h != 0 {
				return windows.Handle(h), true
			}
		}
	}
	h, _, _ := procLoadIconW.Call(0, idiApplication)
	return windows.Handle(h), false
}

func bringWindowToFront() {
	title, _ := windows.UTF16PtrFromString("imtree")
	hwnd, _, _ := procFindWindowW.Call(0, uintptr(unsafe.Pointer(title)))
	if hwnd == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	procSetForegroundWindow.Call(hwnd)
}
