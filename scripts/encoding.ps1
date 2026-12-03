param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('encode', 'decode')]
  [string]$Action,
  [Parameter(Mandatory = $true)]
  [string]$TextBase64
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$gbk = [System.Text.Encoding]::GetEncoding(936)
$bytes = [Convert]::FromBase64String($TextBase64)

if ($Action -eq 'encode') {
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  [Convert]::ToBase64String($gbk.GetBytes($text))
} else {
  [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($gbk.GetString($bytes)))
}
