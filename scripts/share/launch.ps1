# Windows PowerShell 5.1 and PowerShell 7
param([switch]$Stop, [switch]$Configure, [switch]$PrepareOnly, [switch]$NoBrowser,
      [switch]$ConnectCodex, [switch]$SkipCodex, [string]$CodexHome,
      [ValidateRange(1024,65535)][int]$Port=4173, [ValidateRange(1024,65535)][int]$OcrPort=4175)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $root 'data'
$settings = Join-Path $PSScriptRoot '.env'
$utf8 = [Text.UTF8Encoding]::new($false)

function Save-Settings($values) {
    $entries = foreach ($item in $values.GetEnumerator()) { $item.Key + '=' + $item.Value }
    $temp = $settings + '.' + [guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllLines($temp, [string[]]$entries, $utf8)
    if ([IO.File]::Exists($settings)) { [IO.File]::Replace($temp, $settings, [System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($temp, $settings) }
}
$composeExtra = @()
function Find-CodexRoot {
    if ($CodexHome) { $candidate = $CodexHome }
    elseif ($env:CODEX_HOME) { $candidate = $env:CODEX_HOME }
    else { $candidate = Join-Path $env:USERPROFILE '.codex' }
    if (!(Test-Path -LiteralPath $candidate -PathType Container)) { return }
    $folder = (Get-Item -LiteralPath $candidate -Force).FullName
    if ($folder -match '[#$''"\r\n]') { throw '此路径含有配置文件不支持的字符，请另外选择本机会话目录。' }
    foreach ($name in 'sessions','archived_sessions') {
        if (Test-Path -LiteralPath (Join-Path $folder $name) -PathType Container) { return $folder.Replace('\','/') }
    }
}
function Set-CodexSource([string]$folder) {
    if (!$folder) { throw '未找到 Codex 会话目录。请先在这台电脑完成一次 Codex 对话，或用 -CodexHome 指定实际包含 sessions 或 archived_sessions 的文件夹。' }
    $config.BRAIN_SESSION_ROOT = $folder
    $config.BRAIN_CODEX_PATH = '../codex'
    $config.BRAIN_SYNC_PENDING = 'connect'
}
function Set-SessionMounts {
    if (!$config.BRAIN_SESSION_ROOT -or $Stop) { return }
    $mounts = @()
    foreach ($name in 'sessions','archived_sessions') {
        $folder = $config.BRAIN_SESSION_ROOT + '/' + $name
        if (Test-Path -LiteralPath $folder -PathType Container) {
            [IO.Directory]::CreateDirectory((Join-Path $root "codex\$name")) | Out-Null
            $mounts += @{type='bind'; source=$folder; target="/codex/$name"; read_only=$true; bind=@{create_host_path=$false}}
        }
    }
    if (!$mounts.Count) { throw '已连接的 Codex 会话目录不可用。请检查原路径，或重新运行「配置采集与分析」。' }
    $override = @{services=@{'ai-brain'=@{volumes=$mounts}}} | ConvertTo-Json -Depth 8
    $mountFile = Join-Path $data '_管理\codex-mounts.json'
    [IO.File]::WriteAllText($mountFile, $override, $utf8)
    $script:composeExtra = @('-f', $mountFile)
}
function Start-SessionSync {
    if (!$config.BRAIN_SYNC_PENDING) { return }
    $syncUrl = "$url/api/codex-sync"
    $enable = $config.BRAIN_SYNC_PENDING -eq 'connect'
    $body = @{auto_enabled=$enable;include_recent=$enable} | ConvertTo-Json
    $sync = Invoke-RestMethod -Method Post -Uri "$syncUrl/settings" -ContentType 'application/json' -Body $body -TimeoutSec 20
    if ($sync.auto_enabled -ne $enable) { throw 'Codex 采集开关保存失败，请重新启动重试。' }
    if ($enable) {
        Write-Host 'Codex 自动采集已开启。正在补采近 7 天开始的会话，原始会话文件保存在本机信息库。'
        $today = [DateTime]::UtcNow.Date
        $range = @{start_date=$today.AddDays(-6).ToString('yyyy-MM-dd');end_date=$today.ToString('yyyy-MM-dd')} | ConvertTo-Json
        $run = Invoke-RestMethod -Method Post -Uri "$syncUrl/run" -ContentType 'application/json' -Body $range -TimeoutSec 3600
        $r = $run.result
        Write-Host "发现 $($r.found) 个会话文件，新增 $($r.collected)，更新 $($r.updated)，已登记 $($r.unchanged)，仍在写入 $($r.skipped_recent)，超限 $($r.skipped_large)，空会话 $($r.skipped_empty)，失败 $($r.failed)。"
        if ($r.failed) { throw '部分会话采集失败，查看「Codex 导入」采集运行记录，排除故障后重新启动。' }
        if (!$r.found) { Write-Warning '容器中未发现 JSONL 文件，请核对 Windows 登录用户和实际的 Codex 会话目录。' }
        elseif (!($r.collected + $r.updated + $r.unchanged)) { Write-Warning '本轮暂无可入库会话。需要较早的资料时，在「Codex 导入」按会话开始日期补采。' }
    }
    $config.Remove('BRAIN_SYNC_PENDING')
    Save-Settings $config
}
function Invoke-Compose {
    & $docker compose --project-name $config.BRAIN_PROJECT --env-file .env -f compose.yaml @composeExtra @args
    if ($LASTEXITCODE -ne 0) { throw 'Docker 操作未完成。请根据上面的提示检查网络、磁盘空间和端口，然后再次双击启动文件。' }
}
function Connect-Docker {
    $command = Get-Command docker.exe -ErrorAction SilentlyContinue
    if (-not $command) { throw '请先安装 Docker Desktop，启动后再试。安装地址见使用说明。' }
    $script:docker = $command.Source
    try { $os = & $docker info --format '{{.OSType}}' 2>$null } catch { $os = '' }
    if ($os -ne 'linux') { throw '请先打开 Docker Desktop，等 Linux 容器引擎启动完成后，再双击启动文件。' }
    Invoke-Compose config --quiet
}
function Install-Companion {
    Remove-Item Env:BRAIN_DB_PASSWORD -ErrorAction SilentlyContinue
    $tools = Join-Path $PSScriptRoot 'windows-agent'
    $node = Join-Path $tools 'node_modules\node-win-x64\bin\node.exe'
    $marker = Join-Path $tools 'node_modules\.ready'
    $version = (Get-FileHash -LiteralPath (Join-Path $tools 'package-lock.json')).Hash
    if (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $marker) -or [IO.File]::ReadAllText($marker) -ne $version) {
        Write-Host '正在准备 Windows 本机操作工具…'
        $image = (Get-Content -Raw -Encoding UTF8 -LiteralPath 'compose.yaml' | ConvertFrom-Json).services.'ai-brain'.image
        # npm runs under Linux and installs the pinned Windows x64 runtime. No install scripts run.
        & $docker run --rm -w /work --mount "type=bind,source=$tools,target=/work" $image npm ci --force --ignore-scripts --omit=dev --no-bin-links --no-audit --no-fund
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $node)) { throw '网页可继续使用。Windows 工具下载失败，请检查 npm 网络后再次启动。' }
        [IO.File]::WriteAllText($marker, $version, $utf8)
    }
    Write-Host '使用电脑操作时请保留此窗口。关闭窗口后网页仍可使用。'
    & $node (Join-Path $tools 'host.mjs')
    if ($LASTEXITCODE -ne 0) { throw '本机执行器启动失败，请查看上方提示。' }
}

try {
    if ($ConnectCodex -and $SkipCodex) { throw '请指定一种接入方式。' }
    if (!(Test-Path -LiteralPath $settings)) {
        if ($Stop) { exit 0 }
        if (Test-Path -LiteralPath "$data\_管理\postgres_data\PG_VERSION") { throw '检测到已有数据库，请先从备份还原 app\.env，防止旧库与新密码不匹配。' }
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        $bytes = New-Object byte[] 32
        $random.GetBytes($bytes)
        $random.Dispose()
        $config = [ordered]@{
            BRAIN_PROJECT = 'ai-brain-' + [guid]::NewGuid().ToString('N').Substring(0,10)
            BRAIN_DB_PASSWORD = [BitConverter]::ToString($bytes).Replace('-','')
            AI_INFRA_DATA_DIR = '../data'
            BRAIN_CODEX_PATH = '../codex'
            BRAIN_ALLOW_ANALYSIS = 'true'
            BRAIN_PORT = "$Port"
            BRAIN_OCR_PORT = "$OcrPort"
        }
        $config.BRAIN_SETUP = 'pending'
        $config.BRAIN_ALLOW_ANALYSIS = 'true'
        Save-Settings $config
    }
    $config = [ordered]@{}
    foreach ($line in [IO.File]::ReadAllLines($settings)) {
        if ($line -match '^([A-Z_]+)=(.+)$') { $config[$Matches[1]] = $Matches[2] }
    }
    if ($config.BRAIN_PROJECT -notmatch '^ai-brain-[a-f0-9]{10}$' -or $config.BRAIN_DB_PASSWORD -notmatch '^[A-F0-9]{64}$' -or $config.AI_INFRA_DATA_DIR -ne '../data') { throw '配置文件损坏，请从备份恢复 app\.env。' }
    if (!$Stop -and !$PrepareOnly) {
        if ($ConnectCodex) {
            Set-CodexSource (Find-CodexRoot)
            $config.Remove('BRAIN_SETUP')
            Save-Settings $config
        } elseif ($SkipCodex) {
            $config.Remove('BRAIN_SESSION_ROOT')
            $config.BRAIN_CODEX_PATH = '../codex'
            $config.BRAIN_SYNC_PENDING = 'disconnect'
            $config.Remove('BRAIN_SETUP')
            Save-Settings $config
        } elseif ($config.BRAIN_SETUP) {
            $folder = Find-CodexRoot
            if ($folder) {
                Set-CodexSource $folder
                Write-Host "已发现本机 Codex 会话目录 $folder，将只读接入并自动采集近 7 天与后续会话。"
            } else {
                Write-Warning '未发现默认 Codex 会话目录。部署助手应检查 CCSwitch 的 Codex 配置目录，并使用 -ConnectCodex -CodexHome 指定实际路径。'
            }
            Save-Settings $config
        } elseif ($Configure) {
            $folder = Find-CodexRoot
            if ($folder) {
                Write-Host "已发现 $folder。自动只读接入 sessions 和 archived_sessions，并开启近期及后续会话采集。"
                Set-CodexSource $folder
                $config.Remove('BRAIN_SETUP')
            } else {
                Write-Warning '未发现默认 Codex 会话目录。若 CCSwitch 配置了自定义 Codex 配置目录，请部署助手从 CCSwitch 的 Codex 设置中读取该路径，并使用 -ConnectCodex -CodexHome 参数接入。'
            }
            Save-Settings $config
        }
    }
    foreach ($key in $config.Keys) { [Environment]::SetEnvironmentVariable($key, $config[$key], 'Process') }
    if ($Stop) {
        Connect-Docker
        Invoke-Compose down
        Write-Host '服务已停止。资料保存在本机 data 目录。'
        exit 0
    }
    $keys = Join-Path $data '_管理\agent_secrets'
    foreach ($dir in 'codex','项目材料','data\智库工作区','data\_管理\postgres_data','data\_管理\ollama_models','data\_管理\ocr_models','data\_管理\asr_models') {
        [IO.Directory]::CreateDirectory((Join-Path $root $dir)) | Out-Null
    }
    foreach ($scope in 'analysis','cognition') {
        [IO.Directory]::CreateDirectory("$keys\providers\$scope") | Out-Null
        $path = Join-Path $keys ($scope + '_api_key')
        if (![IO.File]::Exists($path)) { [IO.File]::Open($path,'CreateNew').Dispose() }
    }
    Set-SessionMounts
    Connect-Docker
    if ($PrepareOnly) { exit 0 }
    $images = (Get-Content -Raw -LiteralPath 'compose.yaml' -Encoding UTF8 | ConvertFrom-Json).services.PSObject.Properties.Value
    $local = @(& $docker image ls --format '{{.Repository}}:{{.Tag}}')
    if ($images | Where-Object { $_.build -and $_.image -notin $local }) {
        Write-Host '首次安装需要联网下载并构建服务。请等待构建结束。'
        Invoke-Compose build
    }
    Write-Host '正在启动服务。首次启动会下载 BGE-M3 向量模型，耗时取决于网络。'
    Invoke-Compose up -d --no-build
    $url = 'http://127.0.0.1:' + $config.BRAIN_PORT
    $ready = $false
    for ($i = 0; $i -lt 90; $i++) {
        try {
            $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 6
            if ($health.database -eq 'ready' -and $health.embedding.status -eq 'ready' -and $health.analysis_agent.status -eq 'ready') { $ready = $true; break }
        } catch { }
        Start-Sleep -Seconds 2
    }
    if (!$ready) { throw '服务仍未就绪，请查看 Docker Desktop 中 AI Brain 的日志。' }
    Write-Host "AI Brain 已就绪  $url"
    try { Start-SessionSync } catch { Write-Warning "首次采集未完成。请检查采集运行记录后重新启动。$($_.Exception.Message)" }
    if (!$NoBrowser) { Start-Process $url }
    Install-Companion
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
