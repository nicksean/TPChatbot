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
    $group = Read-Host "SUPERGROUP_ID" -MaskInput
    $admins = Read-Host "ADMIN_IDS" -MaskInput
    if ($group -cnotmatch '^-100[0-9]+$' -or [double]$group -lt -9007199254740991) { throw "E101 Invalid group ID" }
    if ($admins -cnotmatch '^[1-9][0-9]*(,[1-9][0-9]*)*$') { throw "E107 Invalid admin IDs" }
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
        $code = "E110"
        $me = Invoke-RestMethod @opts -Uri "$base/getMe"
        if (!$me.ok -or !$me.result.is_bot) { throw "Identity unavailable" }
        $code = "E109"
        if ([string]$me.result.id -cne $botToken.Split(':')[0]) { throw "Identity mismatch" }
        $code = "E103"
        $chat = Invoke-RestMethod @opts -Uri "$base/getChat" -Body @{chat_id=$group}
        if (!$chat.ok) { throw "Chat unavailable" }
        if ([string]$chat.result.id -cne $group) { $code = "E102"; throw "Wrong group" }
        if ($chat.result.type -cne "supergroup") { $code = "E104"; throw "Not a supergroup" }
        if (!$chat.result.is_forum) { $code = "E105"; throw "Topics disabled" }
        $code = "E106"
        $member = Invoke-RestMethod @opts -Uri "$base/getChatMember" -Body @{chat_id=$group;user_id=$me.result.id}
        if (!$member.ok -or $member.result.user.id -ne $me.result.id -or
            $member.result.status -cne "administrator" -or !$member.result.can_manage_topics) { throw "Topic rights" }
        $code = "E107"
        $list = Invoke-RestMethod @opts -Uri "$base/getChatAdministrators" -Body @{chat_id=$group}
        if (!$list.ok) { throw "No admin list" }
        $live = @($list.result | Where-Object {
            !$_.user.is_bot -and $_.status -cin @("creator","administrator")
        } | ForEach-Object { [string]$_.user.id })
        foreach ($id in $admins.Split(',')) {
            if ($id -cnotin $live) { throw "Admin mismatch" }
        }
        $code = "E209"
        $result = Invoke-RestMethod @opts -Uri "$base/setWebhook" -ContentType "application/json" -Body $body
        if (!$result.ok -or $result.result -ne $true) { throw "Registration failed" }
        $info = Invoke-RestMethod @opts -Uri "$base/getWebhookInfo"
        if (!$info.ok -or $info.result.url -cne "$origin/webhook") { throw "Check failed" }
        Write-Host "Registration verified. Pending updates:" $info.result.pending_update_count
    } catch {
        throw "$code Could not confirm the check or registration. See README for diagnostic codes."
    }
}
Register-PrivateBotWebhook
