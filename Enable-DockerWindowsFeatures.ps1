$ErrorActionPreference = 'Stop'
$features = @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')

foreach ($feature in $features) {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State
    if ($state -ne 'Enabled') {
        Enable-WindowsOptionalFeature -Online -FeatureName $feature -All -NoRestart | Out-Null
    }
}

foreach ($feature in $features) {
    Get-WindowsOptionalFeature -Online -FeatureName $feature | Select-Object FeatureName, State
}
