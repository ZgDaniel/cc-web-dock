# CC-Web Dock Windows x64 一键安装脚本
# 用法示例：
#   .\install-windows.ps1
#   .\install-windows.ps1 -WithTerminal
#   .\install-windows.ps1 -Mirror https://ghfast.top/ -WithTerminal
#   .\install-windows.ps1 -InstallDir "D:\Tools\CCWebDock" -NoPath

[CmdletBinding()]
param(
    [string]$Repo = "ZgDaniel/cc-web-dock",
    [string]$Mirror = "",
    [switch]$WithTerminal,
    [string]$InstallDir = "$env:LOCALAPPDATA\CCWebDock",
    [switch]$NoPath
)

$ErrorActionPreference = "Stop"

# 1. 强制启用 TLS 1.2（兼容 Windows PowerShell 5.1）
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

if (-not [Environment]::Is64BitOperatingSystem) {
    throw "仅支持 64 位 Windows（x64）操作系统。"
}

function Normalize-RepoSlug {
    param([string]$Value)
    $clean = ([string]$Value).Trim()
    $clean = $clean -replace "^https?://github\.com/", ""
    $clean = $clean.Trim("/")
    if ([string]::IsNullOrWhiteSpace($clean) -or ($clean -notmatch "^[^/\s]+/[^/\s]+$")) {
        throw ("无效的 GitHub 仓库名：{0}（期望格式：owner/repo）" -f $Value)
    }
    return $clean
}

function Apply-MirrorUrl {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [string]$MirrorPrefix = ""
    )
    $m = ([string]$MirrorPrefix).Trim()
    if ([string]::IsNullOrWhiteSpace($m)) {
        return $Url
    }
    $base = $m.TrimEnd("/") + "/"
    return ($base + $Url)
}

function Invoke-FileDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Uri,
        [Parameter(Mandatory = $true)][string]$OutFile
    )
    $prevProgress = $ProgressPreference
    $ProgressPreference = "SilentlyContinue"
    try {
        Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -Headers @{
            "User-Agent" = "cc-web-dock-windows-installer"
        }
    } finally {
        $ProgressPreference = $prevProgress
    }
}

function Test-IsProtectedRelativePath {
    param(
        [Parameter(Mandatory = $true)][string]$RelativePath,
        [Parameter(Mandatory = $true)][string]$DestPath
    )
    $norm = $RelativePath.Replace("\", "/").TrimStart("/").ToLowerInvariant()
    if ([string]::IsNullOrWhiteSpace($norm)) { return $true }
    if ($norm -like "profiles/*" -or $norm -eq "profiles") { return $true }
    if ($norm -like "state/*" -or $norm -eq "state") { return $true }
    if ($norm -like "data/*" -or $norm -eq "data") { return $true }
    if ($norm -like ".update-backups/*" -or $norm -eq ".update-backups") { return $true }
    if ($norm -like "terminal/settings/*" -or $norm -eq "terminal/settings") {
        if (Test-Path -LiteralPath $DestPath) { return $true }
    }
    if (($norm -eq "config.json" -or $norm -eq "launcher.config.ini") -and (Test-Path -LiteralPath $DestPath)) {
        return $true
    }
    return $false
}

function Add-DirToUserPath {
    param([Parameter(Mandatory = $true)][string]$Dir)
    $target = $Dir.Trim().TrimEnd("\")
    if ([string]::IsNullOrWhiteSpace($target)) { return $false }

    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @()
    if (-not [string]::IsNullOrWhiteSpace($currentUserPath)) {
        foreach ($item in ($currentUserPath -split ";")) {
            $trimmed = $item.Trim()
            if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                $entries += $trimmed
            }
        }
    }

    $alreadyInUser = $false
    foreach ($entry in $entries) {
        if ($entry.TrimEnd("\").ToLowerInvariant() -eq $target.ToLowerInvariant()) {
            $alreadyInUser = $true
            break
        }
    }

    if (-not $alreadyInUser) {
        $entries += $target
        [Environment]::SetEnvironmentVariable("Path", ($entries -join ";"), "User")
    }

    # 同步加入当前终端进程 PATH，方便安装后直接使用
    $procEntries = @()
    if (-not [string]::IsNullOrWhiteSpace($env:Path)) {
        foreach ($item in ($env:Path -split ";")) {
            $trimmed = $item.Trim()
            if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
                $procEntries += $trimmed
            }
        }
    }
    $alreadyInProc = $false
    foreach ($entry in $procEntries) {
        if ($entry.TrimEnd("\").ToLowerInvariant() -eq $target.ToLowerInvariant()) {
            $alreadyInProc = $true
            break
        }
    }
    if (-not $alreadyInProc) {
        $env:Path = (($procEntries + $target) -join ";")
    }

    return (-not $alreadyInUser)
}

$cleanRepo = Normalize-RepoSlug -Value $Repo

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $InstallDir = Join-Path $env:LOCALAPPDATA "CCWebDock"
    } else {
        $InstallDir = Join-Path $env:USERPROFILE "AppData\Local\CCWebDock"
    }
}
if (-not [System.IO.Path]::IsPathRooted($InstallDir)) {
    $InstallDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $InstallDir))
} else {
    $InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
}
$InstallDir = $InstallDir.TrimEnd("\")

$assetKey = if ($WithTerminal) { "wt" } else { "standard" }
$editionLabel = if ($WithTerminal) { "便携终端版 (-wt)" } else { "标准版 (standard)" }

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-web-dock-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
    # 2. 拉取最新版本清单 latest.json
    $rawManifestUrl = "https://github.com/$cleanRepo/releases/latest/download/latest.json"
    $manifestUrl = Apply-MirrorUrl -Url $rawManifestUrl -MirrorPrefix $Mirror
    $manifestPath = Join-Path $tmpDir "latest.json"

    Write-Host ("[cc-web-dock] 正在获取发行清单：{0}" -f $manifestUrl)
    Invoke-FileDownload -Uri $manifestUrl -OutFile $manifestPath

    $manifestText = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
    $manifest = $manifestText | ConvertFrom-Json
    if ($null -eq $manifest -or $null -eq $manifest.assets) {
        throw "发行清单 latest.json 格式无效，缺少 assets 字段。"
    }

    $version = [string]$manifest.version
    if ([string]::IsNullOrWhiteSpace($version)) {
        throw "发行清单 latest.json 缺少 version 字段。"
    }

    # 3. 选取 assets.wt 或 assets.standard 并下载到临时目录
    $assetProp = $manifest.assets.PSObject.Properties[$assetKey]
    if ($null -eq $assetProp -or $null -eq $assetProp.Value) {
        throw ("latest.json 中未找到资产字段：assets.{0}" -f $assetKey)
    }
    $asset = $assetProp.Value
    $assetUrl = ([string]$asset.url).Trim()
    $assetName = if (-not [string]::IsNullOrWhiteSpace([string]$asset.name)) { [string]$asset.name } else { "package.zip" }
    $expectedSha = ([string]$asset.sha256).Trim().ToLowerInvariant()

    if ([string]::IsNullOrWhiteSpace($assetUrl)) {
        throw ("latest.json 中 assets.{0}.url 为空。" -f $assetKey)
    }
    if ([string]::IsNullOrWhiteSpace($expectedSha) -or ($expectedSha -notmatch "^[0-9a-f]{64}$")) {
        throw ("latest.json 中 assets.{0}.sha256 缺失或格式无效。" -f $assetKey)
    }

    $downloadUrl = Apply-MirrorUrl -Url $assetUrl -MirrorPrefix $Mirror
    $zipPath = Join-Path $tmpDir $assetName

    Write-Host ("[cc-web-dock] 正在下载 v{0} {1}（{2}）..." -f $version, $editionLabel, $assetName)
    Invoke-FileDownload -Uri $downloadUrl -OutFile $zipPath

    # 4. 强制校验 SHA-256（忽略大小写逐字符比对）
    Write-Host "[cc-web-dock] 正在校验安装包 SHA-256..."
    $actualSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
    if ($actualSha -cne $expectedSha) {
        if (Test-Path -LiteralPath $zipPath) {
            Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        }
        throw ("SHA-256 校验失败，已删除临时安装包！期望：{0}，实际：{1}" -f $expectedSha, $actualSha)
    }
    Write-Host ("[cc-web-dock] SHA-256 校验通过：{0}" -f $actualSha)

    # 5. 解压到临时目录并安全写入目标目录（保护已有用户配置与数据目录）
    $extractDir = Join-Path $tmpDir "unpacked"
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
    Write-Host "[cc-web-dock] 正在解压安装包..."
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force

    # 若目标目录已有运行中的旧守护进程，先平滑请求停止以防文件句柄占用
    $existingExe = Join-Path $InstallDir "claudedock.exe"
    if (Test-Path -LiteralPath $existingExe) {
        Write-Host "[cc-web-dock] 检测到已有安装，正在尝试停止旧后台守护进程..."
        try {
            & $existingExe daemon stop 2>$null | Out-Null
            Start-Sleep -Milliseconds 600
        } catch {
            # 忽略停止失败，继续执行安装
        }
    }

    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    $sourceRoot = $extractDir
    $topItems = @(Get-ChildItem -LiteralPath $extractDir -Force)
    if ($topItems.Count -eq 1 -and $topItems[0].PSIsContainer -and (Test-Path -LiteralPath (Join-Path $topItems[0].FullName "claudedock.exe"))) {
        $sourceRoot = $topItems[0].FullName
    }
    $sourceRootFull = [System.IO.Path]::GetFullPath($sourceRoot).TrimEnd("\")

    $allFiles = @(Get-ChildItem -LiteralPath $sourceRoot -Recurse -File -Force)
    $copiedCount = 0
    $skippedCount = 0

    foreach ($file in $allFiles) {
        $fullName = [System.IO.Path]::GetFullPath($file.FullName)
        if ($fullName.Length -le ($sourceRootFull.Length + 1)) { continue }
        $rel = $fullName.Substring($sourceRootFull.Length + 1)
        $destPath = Join-Path $InstallDir $rel

        if (Test-IsProtectedRelativePath -RelativePath $rel -DestPath $destPath) {
            $skippedCount++
            continue
        }

        $destParent = Split-Path -Path $destPath -Parent
        if (-not [string]::IsNullOrWhiteSpace($destParent) -and -not (Test-Path -LiteralPath $destParent)) {
            New-Item -ItemType Directory -Path $destParent -Force | Out-Null
        }

        try {
            Copy-Item -LiteralPath $file.FullName -Destination $destPath -Force
            $copiedCount++
        } catch {
            throw ("写入文件失败：{0}。若 claudedock.exe 或便携终端正在运行，请先关闭相关窗口后重试。详情：{1}" -f $destPath, $_.Exception.Message)
        }
    }

    # 首次安装时，若不存在 config.json 但包含 config.json.example，则自动复制一份初始配置
    $cfgPath = Join-Path $InstallDir "config.json"
    $cfgExamplePath = Join-Path $InstallDir "config.json.example"
    if ((-not (Test-Path -LiteralPath $cfgPath)) -and (Test-Path -LiteralPath $cfgExamplePath)) {
        Copy-Item -LiteralPath $cfgExamplePath -Destination $cfgPath -Force
    }

    # 6. 按需幂等写入当前用户 PATH
    $pathStatus = "已按 -NoPath 参数跳过"
    if (-not $NoPath) {
        $added = Add-DirToUserPath -Dir $InstallDir
        if ($added) {
            $pathStatus = "已加入当前用户 PATH（新开终端生效）"
        } else {
            $pathStatus = "当前用户 PATH 中已包含该目录（未重复写入）"
        }
    }

    Write-Host ""
    Write-Host ("[cc-web-dock] 安装完成！版本：v{0}（{1}）" -f $version, $editionLabel)
    Write-Host ("[cc-web-dock] 安装目录：{0}（写入 {1} 个文件，保留已有用户文件 {2} 处）" -f $InstallDir, $copiedCount, $skippedCount)
    Write-Host ("[cc-web-dock] 环境变量：{0}" -f $pathStatus)
    Write-Host ""
    Write-Host "后续步骤："
    Write-Host ("  1. 双击运行 {0}，或在新终端中直接运行 claudedock 进入交互菜单；" -f (Join-Path $InstallDir "start.bat"))
    Write-Host "  2. 在菜单中按 [h] 配置远程 Hub 地址与设备令牌（可选按 [2] 配置国内更新镜像）；"
    Write-Host "  3. 按 [a] 添加常用工作目录，按 [e] 切换默认引擎（Claude Code / agy），按 [q] 扫码完成手机配对。"
} finally {
    # 7. 无论成功或失败均清理临时目录
    if (Test-Path -LiteralPath $tmpDir) {
        Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
