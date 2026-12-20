# acp entry for PowerShell: `./acp.ps1 <args>` (or `.\acp.ps1 <args>`) from the repo root. Arguments go to bin/acp.mjs unchanged.
# Windows PowerShell 5.1 mangles an embedded double quote when it starts a native program; PowerShell 7.3+ ($PSNativeCommandArgumentPassing = 'Standard') passes them intact.
# For arguments with double quotes in 5.1, write the JSON to a file and use --input-file, or start PowerShell 7.
# ACP_NODE=<path to node> picks the Node to use (default: node on PATH).
$ErrorActionPreference = 'Stop'
$node = if ($env:ACP_NODE) { $env:ACP_NODE } else { 'node' }
$env:ACP_ENTRY = 'acp.ps1'
& $node (Join-Path $PSScriptRoot 'bin/acp.mjs') @args
exit $LASTEXITCODE
