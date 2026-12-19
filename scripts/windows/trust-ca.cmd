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
echo === 证书文件 SHA-256 指纹 ===
certutil -hashfile "%CA%" SHA256
echo.
echo === 证书主体与有效期 ===
powershell -NoProfile -Command "try { $c = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('%CA%'); Write-Host ('Subject : ' + $c.Subject); Write-Host ('Issuer  : ' + $c.Issuer); Write-Host ('NotAfter: ' + $c.NotAfter); Write-Host ('SHA256  : ' + $c.GetCertHashString('SHA256')) } catch { exit 1 }" 2>nul
if errorlevel 1 (
  certutil -dump "%CA%" | findstr /I "Subject: Issuer: NotAfter: Cert Hash"
)
echo.
choice /C YN /M "请核对上方证书指纹，确认导入受信任根存储"
if errorlevel 2 (
  echo 已取消导入。
  pause
  exit /b 0
)
certutil -user -addstore Root "%CA%"
if errorlevel 1 (
  echo.
  echo 安装失败。可以改用"图形界面"方式:双击证书文件 ^> 安装证书 ^> 当前用户 ^> 受信任的根证书颁发机构
) else (
  echo.
  echo 完成。之后 imtree 桌面端就可以连接这张 CA 签发的 HTTPS 后端。
)
pause
