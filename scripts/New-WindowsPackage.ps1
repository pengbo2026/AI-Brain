# Package only the files required to build and run a fresh Windows installation.
# Run with PowerShell 7 on the development machine.
#requires -Version 7.0
param(
    [string]$Destination = (Join-Path $PSScriptRoot '..\..\_管理\分享包'),
    [switch]$Installer
)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$destinationPath = [IO.Path]::GetFullPath($Destination)
$stage = Join-Path ([IO.Path]::GetTempPath()) ('brain-release-' + [guid]::NewGuid().ToString('N'))
$bundle = Join-Path $stage 'AI-Brain'
$app = Join-Path $bundle 'app'
$version = (Get-Content -Raw -LiteralPath "$source/package.json" | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw '请检查 package.json 版本号。' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tag = "v$version-$stamp"
[IO.Directory]::CreateDirectory($app) | Out-Null

function Write-BundleText([string]$Path, [string]$Text, [bool]$Bom = $false) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path)) | Out-Null
    [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($Bom))
}

function Copy-Source([string]$Relative) {
    $file = Get-Item -LiteralPath (Join-Path $source $Relative) -Force
    if ($file.LinkType -or $file.PSIsContainer) { throw "只支持普通文件 $Relative" }
    $target = Join-Path $app $Relative
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    if ($file.Extension -in '.jpg','.png','.gz') {
        [IO.File]::Copy($file.FullName, $target)
        return
    }
    $text = [IO.File]::ReadAllText($file.FullName)
    switch ($Relative) {
        'windows-agent/host.mjs' {
            $text = $text.Replace("directory('CODEX_HOME')", "directory('BRAIN_CODEX_PATH')")
            $text = $text.Replace("'http://127.0.0.1:4173/api/think/agent/bridge'", "'http://127.0.0.1:' + directory('BRAIN_PORT') + '/api/think/agent/bridge'")
        }
        'windows-agent/actions.mjs' {
            $text = $text.Replace('signal,{input:JSON.stringify(args)}', 'signal,{input:JSON.stringify(args),env:{BRAIN_OCR_PORT:process.env.BRAIN_OCR_PORT}}')
        }
        'windows-agent/desktop.ps1' {
            $text = $text.Replace("'http://127.0.0.1:4175/ocr'", '"http://127.0.0.1:$env:BRAIN_OCR_PORT/ocr"')
        }
    }
    Write-BundleText $target $text
}

try {
    $required = @(
        'Dockerfile','.dockerignore','package.json','package-lock.json','scripts/ensure-embedding-model.mjs',
        'database/Dockerfile','database/pgvector-v0.8.7.tar.gz','database/init/001_core_schema.sql',
        'database/init/002_agent_analysis.sql','database/init/003_analysis_segment_progress.sql','database/init/004_cognition_extraction.sql',
        'database/init/005_structured_relations.sql',
        'server.mjs','database.mjs','bulk-delete.mjs','analysis-agent-client.mjs','codex-analysis-screen.mjs','codex-file-sources.mjs','codex-session.mjs','session-view.mjs',
        'operation-log.mjs','conversation-analysis.mjs','library-intent.mjs',
        'cognition-workflow.mjs','embedding.mjs','entry-fields.mjs','file-parser-client.mjs','model-providers.mjs',
        'agent-bridge.mjs','agent-tasks.mjs','agent-tools.mjs','recap-workflow.mjs','think-chat.mjs','think-data.mjs','think-model.mjs',
        'windows-agent/package.json','windows-agent/package-lock.json','windows-agent/actions.mjs','windows-agent/browser.mjs',
        'windows-agent/host.mjs','windows-agent/update.mjs','windows-agent/stdio.mjs','windows-agent/confirm.ps1','windows-agent/desktop.ps1',
        'cognition_agent/package.json','cognition_agent/package-lock.json','cognition_agent/Dockerfile','cognition_agent/.dockerignore',
        'cognition_agent/server.mjs','cognition_agent/contract.mjs'
    )
    foreach ($service in 'file_parser','analysis_agent','media_transcriber','image_ocr') {
        $required += "$service/Dockerfile", "$service/.dockerignore", "$service/server.py"
        if ($service -ne 'analysis_agent') { $required += "$service/requirements.txt" }
        if ($service -eq 'file_parser') { $required += "$service/test_parser.py" } else { $required += "$service/test_server.py" }
    }
    foreach ($file in $required) { Copy-Source $file }
    foreach ($file in Get-ChildItem -LiteralPath "$source/public" -File -Recurse) {
        $path = [IO.Path]::GetRelativePath($source,$file.FullName).Replace('\','/')
        if ($path -notmatch '^public/([\w-]+\.(css|mjs)|index\.html|winter-(alpine|evergreen)\.jpg|ledger-pixels\.png|winter-headers/[a-z-]+\.jpg)$') {
            throw "请先核对新增的页面资源 $path"
        }
        Copy-Source $path
    }

    # Keep Compose health checks and dependency order, without resolving this machine's variables.
    $raw = docker compose --env-file "$source/.env.example" -f "$source/docker-compose.yml" config --no-interpolate --no-path-resolution --format json
    if ($LASTEXITCODE -ne 0) { throw '无法读取 Docker Compose 模板。' }
    $services = ($raw | ConvertFrom-Json -AsHashtable).services
    foreach ($name in $services.Keys) {
        $service = $services[$name]
        $service.Remove('container_name')
        $service.Remove('networks')
        if ($service.build) {
            $service.image = 'ai-brain-share-' + $name + ':' + $tag
            $service.pull_policy = 'never'
        }
        if ($name -notin 'ai-brain','image-ocr') { $service.Remove('ports') }
        foreach ($mount in $service.volumes) {
            if ($mount.source.StartsWith('${AI_INFRA_DATA_DIR}')) {
                $mount.type = 'bind'
                $mount.Remove('volume')
            }
        }
    }
    $services.ollama.image = 'ollama/ollama:0.40.19'
    $brain = $services.'ai-brain'
    $init = $services.'ollama-model-init'
    $init.Remove('build')
    $init.healthcheck = @{disable=$true}
    $init.image = $brain.image
    $brain.ports = @('127.0.0.1:${BRAIN_PORT}:${BRAIN_PORT}')
    $brain.environment.AI_BRAIN_DISTRIBUTION = 'windows'
    $brain.environment.PORT = '${BRAIN_PORT}'
    $brain.healthcheck.test[-1] = $brain.healthcheck.test[-1].Replace(':4173/', ':${BRAIN_PORT}/')
    $services.'image-ocr'.ports = @('127.0.0.1:${BRAIN_OCR_PORT}:4175')
    foreach ($variable in 'AI_INFRA_DATA_DIR','MOTIONHARNESS_WORKSPACE_DIR','VIDEO_WORKSPACE_DIR','Y_PLAN_WORKSPACE_DIR') {
        $brain.environment.Remove($variable)
    }
    $brain.environment.AI_BRAIN_CODEX_WORKSPACES = '/projects|/data/智库工作区'
    $brain.environment.AI_BRAIN_CODEX_WORKSPACE_MAP = '${BRAIN_WORKSPACE_MAP:-}'
    $brain.volumes = @(
        @{type='bind';source='${AI_INFRA_DATA_DIR}';target='/data'},
        @{type='bind';source='${BRAIN_CODEX_PATH}';target='/codex';read_only=$true},
        @{type='bind';source='../项目材料';target='/projects';read_only=$true}
    )
    $brain.environment.DATABASE_URL = 'postgres://ai_infra:${BRAIN_DB_PASSWORD:?Missing local password}@database:5432/ai_infra'
    $services.database.environment.POSTGRES_PASSWORD = '${BRAIN_DB_PASSWORD:?Missing local password}'
    foreach ($service in $brain,$services.'cognition-agent') {
        $service.environment.COGNITION_MODEL_BASE_URL = ''
    }
    foreach ($service in $brain,$services.'analysis-agent') {
        $service.environment.ANALYSIS_MODEL_BASE_URL = ''
        $service.environment.ANALYSIS_ALLOW_CONTENT_EGRESS = '${BRAIN_ALLOW_ANALYSIS:-true}'
    }
    $services.'analysis-agent'.environment.ANALYSIS_ALLOWED_PROVIDER_HOST = ''
    Write-BundleText "$app/compose.yaml" (@{services=$services} | ConvertTo-Json -Depth 30)
    foreach ($action in @{'启动 AI Brain'='';'停止 AI Brain'='-Stop';'配置采集与分析'='-Configure'}.GetEnumerator()) {
        $bat = @('@echo off','cd /d "%~dp0"',('powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0app\launch.ps1" ' + $action.Value),'if errorlevel 1 pause','') -join "`r`n"
        Write-BundleText (Join-Path $bundle ($action.Key + '.bat')) $bat
    }
    Write-BundleText "$app/upgrade.ps1" ([IO.File]::ReadAllText("$PSScriptRoot/share/upgrade.ps1")) $true
    Write-BundleText "$app/launch.ps1" ([IO.File]::ReadAllText("$PSScriptRoot/share/launch.ps1")) $true
    Write-BundleText "$bundle/使用说明.txt" ([IO.File]::ReadAllText("$PSScriptRoot/share/使用说明.txt") -replace '\r?\n',"`r`n") $true
    $forbidden = 'C:[/\\]+Users[/\\]+(?![/\\]|\[\^ \]\+)|[A-Z]:[/\\]+(?!Program Files)[^\r\n]*[/\\]+_管理[/\\]|\b(?:sk-|github_pat_|gh[pousr]_)[\w-]{22,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres://[\w.-]+:[a-zA-Z0-9_-]{8,}@'
    foreach ($file in Get-ChildItem -LiteralPath $bundle -Recurse -Force -File) {
        if ($file.Name -match '^(\.env(\..*)?|.*_api_key|.*\.key|providers\.json|think-settings\.json)$') {
            throw "安装包中出现了本地配置文件 $($file.Name)"
        }
        if ($file.Extension -notin '.jpg','.png','.gz' -and [IO.File]::ReadAllText($file.FullName) -match $forbidden) {
            throw "分享包检测到本机配置或敏感内容，请检查 $($file.Name)"
        }
    }
    [IO.Directory]::CreateDirectory($destinationPath) | Out-Null
    $archive = Join-Path $destinationPath "AI-Brain-Windows-x64-$stamp.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($bundle, "$stage/bundle.zip", 'Optimal', $true, [Text.Encoding]::UTF8)
    if ($Installer) {
        $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
        $setup = Join-Path $stage 'AI-Brain-Setup-x64.exe'
        Write-BundleText "$stage\Version.cs" ('[assembly: System.Reflection.AssemblyVersion("' + $version + '.0")]')
        & $compiler /nologo /target:winexe /platform:x64 /optimize+ /debug- /codepage:65001 /utf8output /warnaserror `
            /reference:System.IO.Compression.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
            "/win32icon:$PSScriptRoot\installer\tree.ico" `
            "/win32manifest:$PSScriptRoot\installer\setup.manifest" "/resource:$stage\bundle.zip,AIBrain.zip" `
            "/out:$setup" "$PSScriptRoot\installer\Setup.cs" "$stage\Version.cs"
        if ($LASTEXITCODE -ne 0) { throw 'Windows 安装程序编译失败。' }
        $archive = Join-Path $destinationPath 'AI-Brain-Setup-x64.exe'
        $update = Join-Path $destinationPath 'AI-Brain-Update.zip'
        $release = [ordered]@{
            version = $version
            tag = "v$version"
            installer = @{ name='AI-Brain-Setup-x64.exe'; sha256=(Get-FileHash -LiteralPath $setup).Hash.ToLowerInvariant() }
            package = @{ name='AI-Brain-Update.zip'; sha256=(Get-FileHash -LiteralPath "$stage/bundle.zip").Hash.ToLowerInvariant() }
        }
        [IO.File]::Move("$stage/bundle.zip", $update, $true)
        [IO.File]::Move($setup, $archive, $true)
        Write-BundleText "$destinationPath/latest.json" ($release | ConvertTo-Json -Depth 4)
    } else {
        [IO.File]::Move("$stage/bundle.zip", $archive)
    }
    Get-Item -LiteralPath $archive | Select-Object FullName,Length
} finally {
    $root = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $actual = (Resolve-Path -LiteralPath $stage).Path
    if ([IO.Path]::GetFileName($actual) -match '^brain-release-[0-9a-f]{32}$' -and [IO.Path]::GetRelativePath($root, $actual) -eq [IO.Path]::GetFileName($actual)) {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
