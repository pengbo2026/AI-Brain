# Run from the verified installer's staging directory, outside the live program tree.
param([switch]$Recover)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$bundle = Split-Path -Parent $PSScriptRoot
$stage = Split-Path -Parent $bundle
if ((Split-Path -Leaf $stage) -notmatch '^\.update-[0-9a-f]{32}$') { throw '请从安装向导进行升级。' }
$root = Split-Path -Parent $stage
$app = Join-Path $root 'app'
$data = Join-Path $root 'data'
$pending = Join-Path $root '.upgrade-pending'
$archives = Join-Path $root '升级备份'
$backup = $null
$lock = $null
$stopped = $false
$oldRunning = $false
$docker = $null

function Check-Directory($path) {
    if ([IO.Directory]::Exists($path) -and ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {
        throw "请使用普通目录，检测到链接或挂载点 $path"
    }
}
function Read-Install($base) {
    $config = @{}
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $base '.env'))) {
        if ($line -match '^([A-Z_]+)=(.+)$') { $config[$Matches[1]] = $Matches[2] }
    }
    if ($config.BRAIN_PROJECT -notmatch '^ai-brain-[a-f0-9]{10}$' -or $config.AI_INFRA_DATA_DIR -ne '../data' -or
        $config.BRAIN_DB_PASSWORD -notmatch '^[0-9A-F]{64}$' -or !$config.BRAIN_PORT -or !$config.BRAIN_OCR_PORT) {
        throw '旧版配置不完整或使用了自定义存储路径，请保留原目录并核对 app\.env。'
    }
    foreach ($key in $config.Keys) {
        if ($key -like 'BRAIN_*' -or $key -eq 'AI_INFRA_DATA_DIR') { [Environment]::SetEnvironmentVariable($key,$null,'Process') }
    }
    return $config
}
function Check-ProjectOwner {
    $ids = & $docker ps -aq --filter "label=com.docker.compose.project=$($config.BRAIN_PROJECT)"
    if ($LASTEXITCODE) { throw '无法核对本机 Docker 项目。' }
    if (!$ids) { return }
    $labels = & $docker inspect --format '{{json .Config.Labels}}' @ids
    if ($LASTEXITCODE) { throw '无法核对容器的安装目录。' }
    foreach ($line in $labels) {
        $directory = ($line | ConvertFrom-Json).'com.docker.compose.project.working_dir'
        if ($directory -and $directory.Replace('/','\').TrimEnd('\') -ne $app) { throw '检测到另一目录正在使用相同的 Docker 项目，请选中原来的安装目录。' }
    }
}
function Invoke-Project($base) {
    $files = @('-f', (Join-Path $base 'compose.yaml'))
    $override = Join-Path $data '_管理\codex-mounts.json'
    if ($config.BRAIN_SESSION_ROOT -and $base -eq $app -and [IO.File]::Exists($override)) { $files += @('-f',$override) }
    & $docker compose --project-name $config.BRAIN_PROJECT --env-file (Join-Path $base '.env') @files @args
    if ($LASTEXITCODE -ne 0) { throw 'Docker 操作失败，请检查 Docker Desktop、网络和可用磁盘空间。' }
}
function Copy-Tree($source,$destination) {
    if ([IO.Directory]::Exists($destination)) { throw "目标已存在 $destination" }
    & "$env:SystemRoot\System32\robocopy.exe" $source $destination /E /XJ /COPY:DAT /DCOPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -gt 1) { throw "复制未完成，请检查磁盘空间和文件权限 $source" }
}
function Wait-Companion {
    # Old ZIP workers disconnect after 15 failed heartbeats. Only wait for this installation.
    $exe = Join-Path $app 'windows-agent\node_modules\node-win-x64\bin\node.exe'
    for ($i=0; $i -lt 50; $i++) {
        if (!(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })) { return }
        Start-Sleep -Seconds 1
    }
    throw '请先关闭此安装的 Windows 本机执行器，然后重新尝试。'
}
function Restart-Old {
    if (!$oldRunning) { return }
    Invoke-Project $app up -d --no-build
    $previous = (Get-Content -LiteralPath "$app\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $verified = $false
    for ($i = 0; $i -lt 30; $i++) {
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($config.BRAIN_PORT)/api/health" -TimeoutSec 8
            if ($health.database -eq 'ready' -and ($health.version -eq $previous -or (!$health.version -and $previous -eq '0.1.0'))) {
                $verified = $true
                break
            }
        } catch { }
        Start-Sleep -Seconds 2
    }
    if (!$verified) { throw '旧程序文件和数据已就位，运行版本或数据库仍未通过检查。请检查原镜像并重试恢复。' }
    $tools = Join-Path $app 'windows-agent'
    $node = Join-Path $tools 'node_modules\node-win-x64\bin\node.exe'
    if ([IO.File]::Exists($node)) {
        $env:BRAIN_OCR_PORT = $config.BRAIN_OCR_PORT
        Start-Process -FilePath $node -ArgumentList 'host.mjs' -WorkingDirectory $tools -WindowStyle Hidden
    }
}
function Restore-Previous {
    Write-Host '[AI Brain] 正在恢复升级前的程序和资料'
    $savedApp = Join-Path $backup 'app'
    $savedData = Join-Path $backup 'data'
    $failedApp = Join-Path $backup '未通过检查的程序'
    $failedData = Join-Path $backup '未通过检查的数据'
    if ([IO.Directory]::Exists($savedApp)) {
        if ([IO.Directory]::Exists($app)) {
            Invoke-Project $app down
            Wait-Companion
            [IO.Directory]::Move($app,$failedApp)
        }
        if ([IO.Directory]::Exists($failedApp) -and [IO.Directory]::Exists($savedData)) {
            if ([IO.Directory]::Exists($data)) { [IO.Directory]::Move($data,$failedData) }
            [IO.Directory]::Move($savedData,$data)
        }
        [IO.Directory]::Move($savedApp,$app)
    }
    Restart-Old
    [IO.File]::Delete($pending)
    Write-Host '[AI Brain] 已恢复原版本。可使用原来的启动文件打开。'
}
try {
    foreach ($dir in $root,$stage,$app,$data,$archives) { Check-Directory $dir }
    $lock = [IO.File]::Open((Join-Path $root '.upgrade-lock'),'OpenOrCreate','ReadWrite','None')
    foreach ($location in @("$root\Docker\Desktop", "$env:ProgramFiles\Docker\Docker", "$env:LOCALAPPDATA\Programs\DockerDesktop")) {
        $candidate = Join-Path $location 'resources\bin\docker.exe'
        if ([IO.File]::Exists($candidate)) { $docker = $candidate; break }
    }
    if (!$docker) { $docker = (Get-Command docker.exe -CommandType Application).Source }
    $endpoint = & $docker context inspect --format '{{.Endpoints.docker.Host}}'
    if ($endpoint -notlike 'npipe://*' -or ($env:DOCKER_HOST -and $env:DOCKER_HOST -notlike 'npipe://*') -or
        (& $docker info --format '{{.OSType}}') -ne 'linux') { throw '请先启动本机 Docker Desktop，切换到 Linux 容器。' }
    if ($Recover) {
        $id = [IO.File]::ReadAllText($pending)
        if ($id -notmatch '^\d{8}-\d{6}-[0-9a-f]{8}$') { throw '请检查升级备份目录。' }
        $backup = Join-Path $archives $id
        Check-Directory $backup
        $old = Join-Path $backup 'app'
        if (![IO.Directory]::Exists($old)) { $old = $app }
        $config = Read-Install $old
        Check-ProjectOwner
        $oldRunning = [IO.File]::Exists((Join-Path $backup 'was-running'))
        Restore-Previous
        exit 0
    }
    if ([IO.File]::Exists($pending)) { throw '请重新打开安装器，先恢复上一次中断的升级。' }
    $config = Read-Install $app
    Check-ProjectOwner
    $oldServices = (Get-Content -LiteralPath "$app\compose.yaml" -Raw -Encoding UTF8 | ConvertFrom-Json).services
    $newServices = (Get-Content -LiteralPath "$PSScriptRoot\compose.yaml" -Raw -Encoding UTF8 | ConvertFrom-Json).services
    $previousImages = $oldServices.PSObject.Properties.Value | ForEach-Object { $_.image }
    foreach ($service in $newServices.PSObject.Properties.Value) {
        if ($service.build -and $service.image -in $previousImages) { throw '新旧程序使用了相同的镜像标签，请重新打包后再升级。' }
    }
    $version = [version](Get-Content -Raw -Encoding UTF8 -LiteralPath "$app\package.json" | ConvertFrom-Json).version
    $next = [version](Get-Content -Raw -Encoding UTF8 -LiteralPath "$PSScriptRoot\package.json" | ConvertFrom-Json).version
    if ($version -ge $next) { throw "当前版本 $version 已达到或高于目标版本 $next。" }
    if ([IO.File]::ReadAllText("$data\_管理\postgres_data\PG_VERSION").Trim() -ne '17') { throw '当前安装包只支持 PostgreSQL 17。' }
    Write-Host "[AI Brain] 检查 v$version → v$next 的升级空间"
    $size = 0L
    foreach ($item in Get-ChildItem -LiteralPath $data -Force -Recurse) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "数据目录包含链接，请单独核对 $($item.FullName)" }
        if (!$item.PSIsContainer) { $size += $item.Length }
    }
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).AvailableFreeSpace -lt ($size + 512MB)) {
        throw ('安装盘至少需要 {0:N1} GB 可用空间以完整备份。' -f (($size + 512MB)/1GB))
    }
    Invoke-Project $app config --quiet
    Write-Host '[AI Brain] 提前构建新版镜像，原服务可继续使用'
    [IO.File]::Copy("$app\.env", "$PSScriptRoot\.env")
    Invoke-Project $PSScriptRoot build
    if ((Get-FileHash -LiteralPath "$app\.env").Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot\.env").Hash) { throw '构建期间配置发生变化，请重试。' }
    $modules = Join-Path $app 'windows-agent\node_modules'
    if ([IO.Directory]::Exists($modules) -and (Get-FileHash -LiteralPath "$app\windows-agent\package-lock.json").Hash -eq (Get-FileHash -LiteralPath "$PSScriptRoot\windows-agent\package-lock.json").Hash) {
        Copy-Tree $modules "$PSScriptRoot\windows-agent\node_modules"
    }
    $id = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0,8)
    $backup = Join-Path $archives $id
    [IO.Directory]::CreateDirectory($backup) | Out-Null
    $oldRunning = @(Invoke-Project $app ps -q --status running).Count -gt 0
    if ($oldRunning) { [IO.File]::WriteAllText("$backup\was-running",'1') }
    Write-Host '[AI Brain] 停止当前安装并备份数据库、资料和配置'
    Write-Host "备份位置 $backup"
    [IO.File]::WriteAllText($pending,$id)
    $stopped = $true
    Invoke-Project $app stop -t 20
    Wait-Companion
    if (@(Invoke-Project $app ps -q --status running).Count) { throw '原服务仍在运行，已中止备份。' }
    Copy-Tree $data "$backup\data"
    if ((Get-FileHash -LiteralPath "$app\.env").Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot\.env").Hash) { throw '备份期间配置发生变化，请重试。' }
    [IO.Directory]::Move($app,"$backup\app")
    [IO.Directory]::Move($PSScriptRoot,$app)
    Write-Host '[AI Brain] 启动新版并检查数据库、模型和本机执行器'
    & "$PSHOME\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$app\launch.ps1" -FromSetup -NoBrowser -UpgradeStart
    if ($LASTEXITCODE -ne 0) { throw '新版启动或健康检查失败。' }
    $url = 'http://127.0.0.1:' + $config.BRAIN_PORT
    $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 15
    if ($health.version -ne "$next" -or $health.database -ne 'ready' -or $health.schema -ne 'ready') { throw '版本或数据库结构校验未通过。' }
    [IO.File]::Delete($pending)
    $stopped = $false
    Write-Host "[AI Brain] 已升级至 v$next。请刷新网页。"
    Write-Host "原程序与数据快照保留在 $backup"
    Write-Host "网页地址 $url"
} catch {
    Write-Host $_.Exception.Message
    if ($stopped) {
        try { Restore-Previous } catch { Write-Host "恢复未完成。请重新打开安装器并选择原目录继续恢复。$($_.Exception.Message)" }
    }
    exit 1
} finally {
    if ($lock) { $lock.Dispose() }
}
