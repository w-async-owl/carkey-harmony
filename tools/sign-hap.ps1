<#
  Sign an already-built UNSIGNED HAP with the SDK's hap-sign-tool.jar, then
  optionally install it with hdc.  No DevEco UI needed.

  You need the four material files (normally under %USERPROFILE%\.ohos\config):
    .p12   keystore            -> -StoreFile  (password: -StorePwd / -KeyPwd)
    .cer   app certificate     -> -Cert       (must be the cert inside the profile)
    .p7b   signed profile      -> -Profile    (bundle-name must match the app)

  examples
    # sign only
    .\tools\sign-hap.ps1 -Hap entry\build\default\outputs\default\entry-default-unsigned.hap `
        -StoreFile C:\Users\<you>\.ohos\config\default_xxx.p12 -StorePwd <password> `
        -Cert C:\Users\<you>\.ohos\config\default_xxx.cer `
        -Profile C:\Users\<you>\.ohos\config\default_xxx.p7b

    # sign + install over the existing app (works only if the cert is unchanged)
    .\tools\sign-hap.ps1 ... -Install

  notes
    - keyAlias for DevEco auto-generated material is 'debugKey'.
    - 'localSign' mode requires the .cer to be exactly the one embedded in the .p7b,
      otherwise: "client certificate is not the same as the one in profile".
    - the device UDID must be listed in the profile (debug profile), otherwise
      install fails with 9568289 / "device is not in the profile".
#>
param(
  [Parameter(Mandatory = $true)][string]$Hap,
  [string]$Out = '',
  [Parameter(Mandatory = $true)][string]$StoreFile,
  [Parameter(Mandatory = $true)][string]$StorePwd,
  [string]$KeyPwd = '',
  [string]$KeyAlias = 'debugKey',
  [Parameter(Mandatory = $true)][string]$Cert,
  [Parameter(Mandatory = $true)][string]$Profile,
  [string]$Device = '',
  [string]$DevEcoRoot = '',
  [switch]$Install
)

if ([string]::IsNullOrWhiteSpace($DevEcoRoot)) {
  $candidates = @(
    $env:DEVECO_HOME,
    (Join-Path $env:ProgramFiles 'Huawei\DevEco Studio')
  )
  $DevEcoRoot = $candidates | Where-Object {
    $_ -and (Test-Path (Join-Path $_ 'sdk\default\openharmony\toolchains\lib\hap-sign-tool.jar'))
  } | Select-Object -First 1
}
if ([string]::IsNullOrWhiteSpace($DevEcoRoot)) {
  Write-Host 'missing DevEco Studio root; pass -DevEcoRoot <path>' -ForegroundColor Red
  exit 1
}
$devRoot = $DevEcoRoot
$java    = Join-Path $devRoot 'jbr\bin\java.exe'
$jar     = Join-Path $devRoot 'sdk\default\openharmony\toolchains\lib\hap-sign-tool.jar'
$hdc     = Join-Path $devRoot 'sdk\default\openharmony\toolchains\hdc.exe'

foreach ($f in @($Hap, $StoreFile, $Cert, $Profile)) {
  if (-not (Test-Path $f)) { Write-Host "missing file: $f" -ForegroundColor Red; exit 1 }
}
if (-not (Test-Path $java)) { Write-Host "missing java: $java" -ForegroundColor Red; exit 1 }
if (-not (Test-Path $jar))  { Write-Host "missing hap-sign-tool: $jar" -ForegroundColor Red; exit 1 }

if ([string]::IsNullOrWhiteSpace($Out)) {
  if ($Hap -match '-unsigned\.hap$') {
    $Out = $Hap -replace '-unsigned\.hap$', '-signed.hap'
  } else {
    $Out = [System.IO.Path]::ChangeExtension($Hap, $null) + '-signed.hap'
  }
}
if ([string]::IsNullOrWhiteSpace($KeyPwd)) { $KeyPwd = $StorePwd }

Write-Host "signing $Hap -> $Out" -ForegroundColor Cyan
& $java -jar $jar sign-app -mode localSign `
  -keystoreFile $StoreFile -keystorePwd $StorePwd `
  -keyAlias $KeyAlias -keyPwd $KeyPwd `
  -signAlg SHA256withECDSA `
  -profileFile $Profile `
  -appCertFile $Cert `
  -inFile $Hap -outFile $Out
if ($LASTEXITCODE -ne 0) {
  Write-Host "sign-app failed (rc=$LASTEXITCODE)" -ForegroundColor Red
  exit $LASTEXITCODE
}
Write-Host "signed OK: $Out" -ForegroundColor Green

if ($Install) {
  if (-not (Test-Path $hdc)) { Write-Host "missing hdc: $hdc" -ForegroundColor Red; exit 1 }
  $hdcArgs = @()
  if (-not [string]::IsNullOrWhiteSpace($Device)) { $hdcArgs += @('-t', $Device) }
  $hdcArgs += @('install', '-r', $Out)
  Write-Host ("hdc " + ($hdcArgs -join ' ')) -ForegroundColor Cyan
  & $hdc @hdcArgs
  Write-Host "install rc=$LASTEXITCODE" -ForegroundColor $(if ($LASTEXITCODE -eq 0) { 'Green' } else { 'Red' })
}
