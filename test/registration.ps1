#Requires -Version 7.0
# Offline test doubles are local to this script. No HTTP requests are sent.
$ErrorActionPreference = "Stop"
function Read-Host {
    param([string]$Prompt,[switch]$MaskInput)
    switch -Wildcard ($Prompt) {
        'Worker origin*' { return 'https://tpchatbot.example.workers.dev' }
        'Check the Worker*' { return 'YES' }
        'BOT_TOKEN' { return ('555:' + 'X' * 32) }
        'WEBHOOK_SECRET' { return ('c' * 32) }
        'SUPERGROUP_ID' { return '-100123' }
        'ADMIN_IDS' { return '33' }
        default { throw "Unexpected prompt" }
    }
}
function Invoke-RestMethod {
    param($Uri,$Method,$TimeoutSec,$MaximumRedirection,$Body,$ContentType)
    $action = $Uri.Split('/')[-1]
    $script:methods += $action
    $result = switch ($action) {
        'getMe' { @{id=555;is_bot=$true} }
        'getChat' { @{id=-100123;type='supergroup';is_forum=$true} }
        'getChatMember' { @{user=@{id=555};status='administrator';can_manage_topics=$script:allowed} }
        'getChatAdministrators' { @{user=@{id=33;is_bot=$false};status='creator'} }
        'setWebhook' { $true }
        'getWebhookInfo' { @{url='https://tpchatbot.example.workers.dev/webhook';pending_update_count=0} }
        default { throw "Unexpected request" }
    }
    return @{ok=$true;result=$result}
}
foreach ($permission in @($false,$true)) {
    $script:allowed = $permission
    $script:methods = @()
    try {
        . "$PSScriptRoot/../tools/Register-Webhook.ps1"
        if (!$script:allowed) { throw "Missing topic rights did not stop installation" }
    } catch {
        if ($script:allowed -or $_.Exception.Message -notmatch "E106") { throw }
    }
    if (($script:methods -contains "setWebhook") -ne $script:allowed) { throw "Unexpected registration" }
}
Write-Output "PASS PowerShell offline preflight"
