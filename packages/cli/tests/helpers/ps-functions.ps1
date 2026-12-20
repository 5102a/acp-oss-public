param(
  [Parameter(Mandatory=$true)][string]$ScriptPath,
  [Parameter(Mandatory=$true)][string]$Functions,
  [Parameter(Mandatory=$true)][string]$CasesFile,
  [switch]$WaitIdle
)
# Test driver: defines the named functions of a script (taken from its syntax tree; the script itself is not run, nothing talks to a Runtime or to the Task Scheduler)
# and evaluates each case's expression with $m = the case's `m` object (as ConvertFrom-Json makes it, like a /runtime/maintenance answer).
$ErrorActionPreference = 'Stop'
$errors = $null; $tokens = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) { throw ('parse errors in ' + $ScriptPath) }
foreach ($name in ($Functions -split ',')) {
  $found = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if (-not $found) { throw ('function not found: ' + $name) }
  . ([scriptblock]::Create($found.Extent.Text))
}
# Windows PowerShell 5.1 emits a JSON array as ONE object: keep it in a variable and enumerate that, never wrap the pipeline in @().
$cases = Get-Content -Raw -Encoding UTF8 $CasesFile | ConvertFrom-Json
$out = @()
foreach ($case in $cases) {
  $m = $case.m
  try { $value = Invoke-Expression $case.expr; $out += [pscustomobject]@{ ok = $true; value = $value } }
  catch { $out += [pscustomobject]@{ ok = $false; error = $_.Exception.Message } }
}
ConvertTo-Json -InputObject @($out) -Depth 6 -Compress
