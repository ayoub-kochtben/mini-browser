# Cree un raccourci "Mini Browser" (icone cliquable) sur le Bureau et dans le
# dossier du projet. Le raccourci lance Electron directement : pas de fenetre
# de console, pas besoin de passer par npm.
#
#   npm run shortcut
#
# Pour l'enlever : supprimer les deux fichiers .lnk indiques a la fin.

$ErrorActionPreference = 'Stop'

$projet   = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $projet 'node_modules\electron\dist\electron.exe'
$icone    = Join-Path $projet 'build\icon.ico'

if (-not (Test-Path $electron)) {
  Write-Error "Electron introuvable : $electron`nLance d'abord : npm install"
}
if (-not (Test-Path $icone)) {
  Write-Warning "Icone absente ($icone) - lance : python scripts/make-icon.py"
  $icone = $electron
}

$cibles = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Mini Browser.lnk'),
  (Join-Path $projet 'Mini Browser.lnk')
)

$shell = New-Object -ComObject WScript.Shell
foreach ($cible in $cibles) {
  $lnk = $shell.CreateShortcut($cible)
  $lnk.TargetPath       = $electron
  $lnk.Arguments        = '"' + $projet + '"'
  $lnk.WorkingDirectory = $projet
  $lnk.IconLocation     = $icone + ',0'
  $lnk.Description      = 'Mini Browser - navigateur avec proxy d''interception'
  $lnk.WindowStyle      = 1
  $lnk.Save()
  Write-Output "raccourci cree : $cible"
}
