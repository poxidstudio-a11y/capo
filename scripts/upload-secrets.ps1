# Unggah kunci tanda tangan APK ke GitHub Secrets repo ini. Jalankan SEKALI, dari folder capo-app:
#   powershell -ExecutionPolicy Bypass -File scripts\upload-secrets.ps1
# Butuh: gh sudah login (gh auth login) dan repo GitHub sudah dibuat.
# Isi kunci dibaca dari folder ..\..\kunci-android (di luar repo) dan tidak pernah ditulis ke repo.
$ErrorActionPreference = 'Stop'
$keyDir = Join-Path $PSScriptRoot '..\..\kunci-android'
$repo = gh repo view --json nameWithOwner -q .nameWithOwner
if (-not $repo) { throw 'Repo GitHub tidak ditemukan. Jalankan dari folder capo-app setelah repo dibuat.' }

$p12 = Join-Path $keyDir 'capo-release.p12'
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($p12))
$password = (Get-Content -Raw (Join-Path $keyDir 'keystore-password.txt')).Trim()
$alias = (Get-Content -Raw (Join-Path $keyDir 'key-alias.txt')).Trim()

gh secret set CAPO_KEYSTORE_BASE64 --repo $repo --body $b64
gh secret set CAPO_KEYSTORE_PASSWORD --repo $repo --body $password
gh secret set CAPO_KEY_ALIAS --repo $repo --body $alias
Write-Host "Selesai: 3 secret tersimpan di $repo. Simpan juga folder kunci-android di tempat aman (mis. Google Drive pribadi)."
