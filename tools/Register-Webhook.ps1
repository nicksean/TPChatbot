# Run locally in PowerShell 7. No credentials are accepted on the command line.
#Requires -Version 7.0
$ErrorActionPreference = "Stop"
function Register-PrivateBotWebhook {
    $origin = (Read-Host "Worker origin (https://name.account.workers.dev)").Trim().TrimEnd("/")
    if ($origin -cnotmatch '^https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$') {
        throw "Expected the production workers.dev origin without any path"
    }
    Write-Host "Target: $origin/webhook"
    if ((Read-Host "Check the Worker belongs to your account. Type YES to register") -cne 'YES') { return }
    $botToken = Read-Host "BOT_TOKEN" -MaskInput
    $secret = Read-Host "WEBHOOK_SECRET" -MaskInput
    if ($botToken -cnotmatch '^[1-9][0-9]*:[a-zA-Z0-9_-]{20,}$' -or
        $secret -cnotmatch '^[a-zA-Z0-9_-]{32,256}$') { throw "Invalid token format" }
    $body = @{
        url = "$origin/webhook"
        secret_token = $secret
        allowed_updates = @("message","callback_query")
        drop_pending_updates = $false
        max_connections = 4
    } | ConvertTo-Json -Compress
    $base = "https://api.telegram.org/bot$botToken"
    try {
        $opts = @{ Method="Post"; TimeoutSec=15; MaximumRedirection=0; Verbose=$false; Debug=$false }
        $result = Invoke-RestMethod @opts -Uri "$base/setWebhook" -ContentType "application/json" -Body $body
        if (!$result.ok) { throw "Registration failed" }
        $info = Invoke-RestMethod @opts -Uri "$base/getWebhookInfo"
        if (!$info.ok -or $info.result.url -cne "$origin/webhook") { throw "Check failed" }
        Write-Host "Registration verified. Pending updates:" $info.result.pending_update_count
    } catch {
        Write-Host "Could not confirm registration. Check the credentials and connection." -ForegroundColor Red
        exit 1
    }
}
Register-PrivateBotWebhook
