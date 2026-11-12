@echo off
REM 把 imtree 的自签根证书装进"当前用户 → 受信任的根证书颁发机构"。
REM
REM 为什么要在 Windows 上双击一次:Windows 对"添加受信任根"会弹一个安全确认框,
REM 从 WSL 里非交互调用 certutil 会卡在那个框上(实测超时,rc=124),必须有人在桌面上点"是"。
REM
REM 用法:双击本文件(默认找同目录的 root_ca.crt),或 trust-ca.cmd <证书路径>
setlocal
set "CA=%~1"
if "%CA%"=="" set "CA=%~dp0root_ca.crt"
if not exist "%CA%" (
  echo 找不到证书: %CA%
  echo 用法: trust-ca.cmd ^<path\to\root_ca.crt^>
  pause
  exit /b 1
)
echo 即将把下列证书装进当前用户的受信任根存储:
echo   %CA%
echo.
certutil -user -addstore Root "%CA%"
if errorlevel 1 (
  echo.
  echo 安装失败。可以改用"图形界面"方式:双击证书文件 ^> 安装证书 ^> 当前用户 ^> 受信任的根证书颁发机构
) else (
  echo.
  echo 完成。之后 imtree 桌面端就可以连接这张 CA 签发的 HTTPS 后端。
)
pause
