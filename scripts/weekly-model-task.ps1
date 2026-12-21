param([ValidateSet('Run','Register','ConfigureKey')][string]$Mode='Run')
$ErrorActionPreference='Stop'
$project=Split-Path -Parent $PSScriptRoot
$dir=Join-Path $env:LOCALAPPDATA 'PsykChat\model-ranking'
$secret=Join-Path $dir 'benchmark-key.dpapi'
$policy=Join-Path $dir 'policy.json'
$runner=Join-Path $PSScriptRoot 'weekly-model-ranking.mjs'
$node='C:\nvm4w\nodejs\node.exe'
$name='PsykChat - Weekly Model Ranking'
$utf8=[Text.UTF8Encoding]::new($false)
$current=[Security.Principal.WindowsIdentity]::GetCurrent()
Set-Location -LiteralPath $project
if($Mode -eq 'Register'){
  if(!(Test-Path -LiteralPath $runner) -or !(Test-Path -LiteralPath $node)){throw 'Ranking runner or Node missing.'}
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $acl=New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetOwner($current.User)
  $acl.SetAccessRuleProtection($true,$false)
  foreach($i in @($current.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))){
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($i,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $dir -AclObject $acl
  if(!(Test-Path -LiteralPath $policy)){
    $p=@{approvedProviderTags=@('relace','relace/prime','azure');benchmarkCapNanos=50000000;pythonExecutable='C:\Python313\python.exe';embedding=@{model='openai/text-embedding-3-large';revision='openai/text-embedding-3-large';endpointTag='azure';providerName='Azure';prices=@{prompt=130;completion=0};maxCallsPerCase=12;maxInputTokens=480}}
    [IO.File]::WriteAllText($policy,($p|ConvertTo-Json -Depth 6),$utf8)
  }
  $exe=Join-Path $PSHOME 'powershell.exe'
  $argv='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "'+$PSCommandPath+'"'
  $old=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if($old -and ($old.Actions.Execute -ne $exe -or $old.Actions.Arguments -ne $argv)){throw 'An existing task has a different owner; not overwritten.'}
  if(!$old){
    $act=New-ScheduledTaskAction -Execute $exe -Argument $argv -WorkingDirectory $project
    $when=New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At ([DateTime]::Today.AddHours(10.5))
    $who=New-ScheduledTaskPrincipal -UserId $current.Name -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 7)
    Register-ScheduledTask -TaskName $name -Description 'PsykChat: weekly OpenRouter shortlist, capped synthetic benchmark and guarded promotion.' -Action $act -Trigger $when -Principal $who -Settings $settings | Out-Null
  }
  Get-ScheduledTaskInfo -TaskName $name | Select-Object LastRunTime,LastTaskResult,NextRunTime
  exit
}
if(!(Test-Path -LiteralPath $policy)){throw 'Install the weekly task before running it.'}
if($Mode -eq 'ConfigureKey'){
  $file=$env:PSYKCHAT_PRODUCTION_ENV_FILE
  if(!$file -or $file -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)' -or !(Test-Path -LiteralPath $file -PathType Leaf)){
    throw 'Configure PSYKCHAT_PRODUCTION_ENV_FILE with the absolute path to the active local environment file.'
  }
}
Remove-Item Env:PSYKCHAT_WEEKLY_OPENROUTER_API_KEY -ErrorAction SilentlyContinue
$secure=if($Mode -eq 'ConfigureKey'){Read-Host 'Chave OpenRouter dedicada (USD 0.05, Weekly, incluir BYOK)' -AsSecureString}elseif(Test-Path -LiteralPath $secret){Get-Content -LiteralPath $secret -Raw|ConvertTo-SecureString}else{$null}
$ptr=[IntPtr]::Zero
try{
  if($secure){
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    $env:PSYKCHAT_WEEKLY_OPENROUTER_API_KEY=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  }
  if($Mode -eq 'ConfigureKey'){
    $env:PSYKCHAT_WEEKLY_RANK_JS=$runner
    $check='import {pathToFileURL} from "node:url"; import {readFileSync} from "node:fs"; import {parseEnv} from "node:util"; const supplied=process.env.PSYKCHAT_WEEKLY_OPENROUTER_API_KEY; const prod=parseEnv(readFileSync(process.env.PSYKCHAT_PRODUCTION_ENV_FILE,"utf8")).OPENROUTER_API_KEY; const {verifyWeeklyKey}=await import(pathToFileURL(process.env.PSYKCHAT_WEEKLY_RANK_JS).href); process.exitCode=(supplied && prod && supplied!==prod && await verifyWeeklyKey(supplied,50_000_000).catch(()=>false))?0:1;'
    $check | & $node --input-type=module -
    if($LASTEXITCODE -ne 0){throw 'OpenRouter did not verify a weekly capped key with BYOK included.'}
    [IO.File]::WriteAllText($secret,($secure|ConvertFrom-SecureString),$utf8)
    Write-Output 'Chave semanal validada e protegida no Windows (DPAPI).'
    exit
  }
  $begin=Get-Date
  $output=& $node --disable-warning=ExperimentalWarning $runner --tick $policy
  if($LASTEXITCODE -ne 0){throw 'Weekly ranking did not return a verified result.'}
  $end=Get-Date
  $value=$output|Out-String|ConvertFrom-Json
  $dest=Join-Path $dir 'last-run.json'
  $tmp=$dest+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  $record=@{started=$begin.ToString('o');ended=$end.ToString('o');elapsedSeconds=[Math]::Round(($end-$begin).TotalSeconds,1);result=$value}
  [IO.File]::WriteAllText($tmp,($record|ConvertTo-Json -Depth 15),$utf8)
  if(Test-Path -LiteralPath $dest){[IO.File]::Replace($tmp,$dest,$null)}else{[IO.File]::Move($tmp,$dest)}
  $value | ConvertTo-Json -Depth 12
} finally {
  Remove-Item Env:PSYKCHAT_WEEKLY_OPENROUTER_API_KEY,Env:PSYKCHAT_WEEKLY_RANK_JS -ErrorAction SilentlyContinue
  if($ptr -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}
}