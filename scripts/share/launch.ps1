# Windows PowerShell 5.1 and PowerShell 7
param([switch]$Stop, [switch]$Configure, [switch]$PrepareOnly, [switch]$NoBrowser,
      [switch]$FromSetup, [switch]$UpgradeStart, [switch]$InstallDocker, [switch]$Shortcut,
      [switch]$ConnectCodex, [switch]$SkipCodex, [string]$CodexHome,
      [ValidateRange(1024,65535)][int]$Port=4173, [ValidateRange(1024,65535)][int]$OcrPort=4175)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $root 'data'
$settings = Join-Path $PSScriptRoot '.env'
$utf8 = [Text.UTF8Encoding]::new($false)
if ($FromSetup) { [Console]::OutputEncoding = $utf8 }

function Find-FreePort([int]$Preferred, [int]$Other = 0) {
    foreach ($candidate in $Preferred, 0) {
        if ($candidate -and $candidate -eq $Other) { continue }
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $candidate)
        $listener.ExclusiveAddressUse = $true
        try {
            $listener.Start()
            if ($listener.LocalEndpoint.Port -ne $Other) { return $listener.LocalEndpoint.Port }
        } catch [Net.Sockets.SocketException] {
            if (!$candidate) { throw }
        } finally { $listener.Stop() }
    }
    throw '本机暂时没有可用端口，请稍后重试。'
}

function Save-Settings($values) {
    $entries = foreach ($item in $values.GetEnumerator()) { $item.Key + '=' + $item.Value }
    $temp = $settings + '.' + [guid]::NewGuid().ToString('N')
    try {
        [IO.File]::WriteAllLines($temp, [string[]]$entries, $utf8)
        if (![IO.File]::Exists($settings)) {
            [IO.File]::Move($temp, $settings)
            return
        }
        # A Windows reader may hold .env briefly while Compose starts the services.
        for ($attempt = 0; ; $attempt++) {
            try {
                [IO.File]::Replace($temp, $settings, [System.Management.Automation.Language.NullString]::Value)
                return
            } catch [IO.IOException] {
                if ($attempt -ge 24 -or ($_.Exception.HResult -band 0xffff) -notin 32,33) { throw }
                Start-Sleep -Milliseconds 200
            }
        }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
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
    $config.Remove('BRAIN_SETUP')
    Save-Settings $config
}
function Invoke-Compose {
    & $docker compose --project-name $config.BRAIN_PROJECT --env-file .env -f compose.yaml @composeExtra @args
    if ($LASTEXITCODE -ne 0) { throw 'Docker 操作未完成。请根据上面的提示检查网络、磁盘空间和端口，然后再次双击启动文件。' }
}
function Get-OllamaImage([string]$image) {
    Write-Host '[AI Brain] 正在下载 Ollama 服务镜像'
    & $docker pull $image
    if ($LASTEXITCODE -eq 0) { return }
    if ($image -ne 'ollama/ollama:0.40.19') { throw 'Ollama 下载失败，请检查 Docker 网络。' }
    # Use only the pinned digest of the same multi-platform image when Docker Hub is unavailable.
    $mirror = 'docker.m.daocloud.io/ollama/ollama@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4'
    Write-Host '[AI Brain] Docker Hub 下载失败，正在通过 DaoCloud 按固定摘要获取同一版本'
    & $docker pull $mirror
    if ($LASTEXITCODE -ne 0) { throw 'Ollama 镜像下载失败，请检查网络后继续部署。' }
    & $docker tag $mirror $image
    if ($LASTEXITCODE -ne 0) { throw '无法设置 Ollama 镜像标签，请检查 Docker。' }
}
function Get-DockerCli {
    $locations = @(
        (Join-Path $root 'Docker\Desktop'),
        (Join-Path $env:ProgramFiles 'Docker\Docker'),
        (Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop')
    )
    foreach ($location in $locations) {
        $path = Join-Path $location 'resources\bin\docker.exe'
        if ([IO.File]::Exists($path)) { return $path }
    }
    $command = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
}

function Install-DockerDesktop {
    $dockerRoot = Join-Path $root 'Docker'
    [IO.Directory]::CreateDirectory($dockerRoot) | Out-Null
    $installer = Join-Path $dockerRoot 'Docker Desktop Installer.exe'
    $url = 'https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe'
    Write-Host '[AI Brain] 正在获取 Docker Desktop 官方安装程序'
    if (![IO.File]::Exists($installer) -or (Get-AuthenticodeSignature -LiteralPath $installer).Status -ne 'Valid') {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $client = [Net.WebClient]::new()
        try { $client.DownloadFile($url, $installer) } finally { $client.Dispose() }
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -notmatch '^Docker,? Inc\.?$') {
        throw '无法验证 Docker 官方数字签名，请检查网络后重新下载。'
    }
    Write-Host '[AI Brain] 请完成 Docker 安装窗口中的系统确认'
    $arguments = 'install --backend=wsl-2 --installation-dir="' + $dockerRoot + '\Desktop" --wsl-default-data-root="' + $dockerRoot + '\WSL"'
    $wizard = Start-Process -FilePath $installer -ArgumentList $arguments -PassThru -Wait
    if ($wizard.ExitCode -in 1641,3010) { throw 'Docker 需要重启 Windows。请在重启后运行安装目录中的「启动 AI Brain.bat」。' }
    if ($wizard.ExitCode -ne 0) { throw "Docker 安装已取消或未完成，返回码 $($wizard.ExitCode)。请检查 WSL 2 与虚拟化设置。" }
}

function Connect-Docker {
    Write-Host '[AI Brain] 检查本机 Docker 环境'
    $script:docker = Get-DockerCli
    if (!$docker -and $InstallDocker -and !$Stop) {
        Install-DockerDesktop
        $script:docker = Get-DockerCli
    }
    if (!$docker) { throw '请安装 Docker Desktop 并开启 Linux 容器，然后重新启动。下载地址见使用说明。' }
    $bin = Split-Path -Parent $docker
    $env:PATH = $bin + ';' + $env:PATH
    $context = & $docker context inspect --format '{{.Endpoints.docker.Host}}'
    if ($LASTEXITCODE -ne 0 -or $context -notlike 'npipe://*' -or ($env:DOCKER_HOST -and $env:DOCKER_HOST -notlike 'npipe://*')) {
        throw '当前 Docker 未指向本机，请切回本机 Docker Desktop 的 Linux 容器环境。'
    }
    for ($i = 0; $i -le 75; $i++) {
        try { $os = & $docker info --format '{{.OSType}}' 2>$null } catch { $os = '' }
        if ($os -eq 'linux') { break }
        if ($os -eq 'windows') { throw '请从 Docker Desktop 菜单切换至 Linux 容器，再继续部署。' }
        if ($i -eq 0) {
            $desktop = Join-Path (Split-Path -Parent (Split-Path -Parent $bin)) 'Docker Desktop.exe'
            if ($Stop -or ![IO.File]::Exists($desktop)) { throw '请启动本机 Docker Desktop 后重试。' }
            Write-Host '[AI Brain] 等待 Docker 启动，请完成首次使用提示'
            Start-Process -FilePath $desktop -WindowStyle Hidden
        }
        Start-Sleep -Seconds 3
    }
    if ($os -ne 'linux') { throw 'Docker 仍未就绪。请打开 Docker Desktop，完成首次使用提示或按系统要求重启后再试。' }
    Write-Host '[AI Brain] 验证服务配置和安装目录'
    Invoke-Compose config --quiet
}
function Install-Companion {
    $tools = Join-Path $PSScriptRoot 'windows-agent'
    $node = Join-Path $tools 'node_modules\node-win-x64\bin\node.exe'
    $marker = Join-Path $tools 'node_modules\.ready'
    $version = (Get-FileHash -LiteralPath (Join-Path $tools 'package-lock.json')).Hash
    if (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $marker) -or [IO.File]::ReadAllText($marker) -ne $version) {
        Write-Host '[AI Brain] 正在准备 Windows 本机操作工具'
        $image = (Get-Content -Raw -Encoding UTF8 -LiteralPath 'compose.yaml' | ConvertFrom-Json).services.'ai-brain'.image
        # npm runs under Linux and installs the pinned Windows x64 runtime. No install scripts run.
        & $docker run --rm -w /work --mount "type=bind,source=$tools,target=/work" $image npm ci --force --ignore-scripts --omit=dev --no-bin-links --no-audit --no-fund
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $node)) { throw '网页可继续使用。Windows 工具下载失败，请检查 npm 网络后再次启动。' }
        [IO.File]::WriteAllText($marker, $version, $utf8)
    }
    if ($FromSetup) {
        Start-Process -FilePath $node -ArgumentList 'host.mjs' -WorkingDirectory $tools -WindowStyle Hidden
        for ($i = 0; $i -lt 15; $i++) {
            try {
                $agent = Invoke-RestMethod -Uri "$url/api/think/agent/settings" -TimeoutSec 3
                if ($agent.host.online) { Write-Host 'Windows 本机工具已连接。'; return }
            } catch { }
            Start-Sleep -Seconds 1
        }
        throw '网页已就绪。Windows 本机工具连接超时，请使用「启动 AI Brain.bat」查看详细提示。'
    }
    Write-Host '使用电脑操作时请保留此窗口。关闭窗口后网页仍可使用。'
    & $node (Join-Path $tools 'host.mjs')
    if ($LASTEXITCODE -ne 0) { throw '本机执行器启动失败，请查看上方提示。' }
}

try {
    if (!$UpgradeStart -and [IO.File]::Exists((Join-Path $root '.upgrade-pending'))) { throw '升级尚未结束。若曾断电或中断，请重新打开安装器恢复。' }
    if ($ConnectCodex -and $SkipCodex) { throw '请指定一种接入方式。' }
    if (!(Test-Path -LiteralPath $settings)) {
        if ($Stop) { exit 0 }
        if (Test-Path -LiteralPath "$data\_管理\postgres_data\PG_VERSION") { throw '检测到已有数据库，请先从备份还原 app\.env，防止旧库与新密码不匹配。' }
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        $bytes = New-Object byte[] 32
        $random.GetBytes($bytes)
        $random.Dispose()
        $Port = Find-FreePort $Port
        $OcrPort = Find-FreePort $OcrPort $Port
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
        Save-Settings $config
    }
    $config = [ordered]@{}
    foreach ($line in [IO.File]::ReadAllLines($settings)) {
        if ($line -match '^([A-Z_]+)=(.+)$') { $config[$Matches[1]] = $Matches[2] }
    }
    if ($config.BRAIN_PROJECT -notmatch '^ai-brain-[a-f0-9]{10}$' -or $config.BRAIN_DB_PASSWORD -notmatch '^[A-F0-9]{64}$' -or $config.AI_INFRA_DATA_DIR -ne '../data') { throw '配置文件损坏，请从备份恢复 app\.env。' }
    if (!$Stop -and !$PrepareOnly -and !$UpgradeStart) {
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
    if ($Shortcut -and !$Stop) {
        try {
            $linkPath = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'AI Brain.lnk'
            if (![IO.File]::Exists($linkPath)) {
                $link = (New-Object -ComObject WScript.Shell).CreateShortcut($linkPath)
                $link.TargetPath = Join-Path $root '启动 AI Brain.bat'
                $link.WorkingDirectory = $root
                $link.Save()
            }
        } catch { Write-Warning '桌面快捷方式创建失败，仍可通过安装目录中的启动文件打开。' }
    }
    # Compose reads the installation's own .env. Do not pass the database password to other programs.
    foreach ($key in $config.Keys) {
        if ($key -eq 'AI_INFRA_DATA_DIR' -or $key.StartsWith('BRAIN_')) {
            [Environment]::SetEnvironmentVariable($key, $null, 'Process')
        }
    }
    $env:BRAIN_OCR_PORT = $config.BRAIN_OCR_PORT
    $installPath = $root.Replace('\','/')
    $env:BRAIN_WORKSPACE_MAP = "$installPath/项目材料=>/projects|$installPath/data/智库工作区=>/data/智库工作区"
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
    $services = (Get-Content -Raw -LiteralPath 'compose.yaml' -Encoding UTF8 | ConvertFrom-Json).services
    $local = @(& $docker image ls --format '{{.Repository}}:{{.Tag}}')
    if ($services.ollama.image -notin $local) { Get-OllamaImage $services.ollama.image }
    if ($services.PSObject.Properties.Value | Where-Object { $_.build -and $_.image -notin $local }) {
        Write-Host '[AI Brain] 正在联网构建服务镜像'
        Invoke-Compose build
    }
    Write-Host '[AI Brain] 正在启动服务并准备 BGE-M3 向量模型'
    Invoke-Compose up -d --no-build
    Write-Host '[AI Brain] 检查数据库、向量模型和分析服务'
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
    if (!$NoBrowser) { Start-Process $url }
    if ($UpgradeStart) { Install-Companion; exit 0 }
    if ($config.BRAIN_SYNC_PENDING) { Write-Host '[AI Brain] 正在配置本机会话采集' }
    try { Start-SessionSync } catch { Write-Warning "首次采集未完成。请检查采集运行记录后重新启动。$($_.Exception.Message)" }
    Install-Companion
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
