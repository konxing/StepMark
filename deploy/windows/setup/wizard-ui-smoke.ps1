param(
    [Parameter(Mandatory)][string]$ReleaseRoot,
    [Parameter(Mandatory)][string]$Screenshots,
    [switch]$Extended,
    [int]$ExpectedDpi = 0,
    [switch]$Upgrade,
    [string]$TestExecutable,
    [string]$PostgreSqlInstaller
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($ReleaseRoot)
if ($PostgreSqlInstaller -and (!$Extended -or !(Test-Path -LiteralPath $PostgreSqlInstaller -PathType Leaf))) {
    throw 'Pass an existing vendor installer for the read-only check in the extended run.'
}
if (!$env:STEPMARK_ISOLATED_SCRATCH_ROOT -or !(Test-Path -LiteralPath (Join-Path $env:STEPMARK_ISOLATED_SCRATCH_ROOT 'data\PG_VERSION'))) {
    throw 'Run inside the isolated PostgreSQL fixture.'
}
$db = [uri]$env:DATABASE_URL
if ($db.Host -ne '127.0.0.1' -or $db.AbsolutePath -ne '/postgres' -or $db.Port -eq 5432) { throw 'Fixture database identity mismatch.' }
if (!(Test-Path -LiteralPath (Join-Path $root 'stepmark-setup.json'))) { throw 'Missing pinned full package.' }
if (Test-Path -LiteralPath (Join-Path $root 'config\.env')) { throw 'Use a fresh fixture copy.' }
if (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue) { throw 'Port 8080 is occupied.' }
$isolatedDatabase = $env:DATABASE_URL
$isolatedDirect = $env:DIRECT_URL
if ($Upgrade) {
    if ($Extended -or !(Test-Path -LiteralPath $TestExecutable -PathType Leaf) -or $isolatedDatabase -ne $isolatedDirect) {
        throw 'Upgrade verification requires the isolated test executable and is a separate wizard run.'
    }
    $fixture = Join-Path $env:STEPMARK_ISOLATED_SCRATCH_ROOT 'wizard-upgrade-release'
    if (Test-Path -LiteralPath $fixture) { throw 'The upgrade fixture is not empty.' }
    & (Join-Path $env:WINDIR 'System32\robocopy.exe') $root $fixture /E /MT:2 /NFL /NDL /NJS /NJH /NP /R:1 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw 'Cannot copy the release to the isolated upgrade directory.' }
    $root = $fixture
    & $TestExecutable --prepare-wizard-upgrade $root
    if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare historical database and config for the wizard.' }
}
$adminUser, $adminPassword = $db.UserInfo.Split(':', 2)
foreach ($variable in 'DATABASE_URL','DIRECT_URL','RATE_LIMIT_SECRET','AI_ASSISTANT_DIGEST_SECRET','APP_ORIGIN','STEPMARK_INGRESS_MODE','RESEARCH_NATIVE_SHA256','RESEARCH_NATIVE_BINARY','HABIT_FIT_NATIVE_MANIFEST','STEPMARK_NATIVE_RESOURCE_HOST','STEPMARK_NATIVE_RESOURCE_HOST_SHA256') {
    Remove-Item "Env:$variable" -ErrorAction SilentlyContinue
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class SetupWindowCapture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
  public static IntPtr EnabledPopup(IntPtr owner) {
    IntPtr popup = GetWindow(owner, 6);
    return popup == owner ? IntPtr.Zero : popup;
  }
  public static bool InvokeDialogButton(IntPtr dialog, int id) {
    IntPtr button = GetDlgItem(dialog, id);
    IntPtr ignored;
    return button != IntPtr.Zero && IsWindowEnabled(button) &&
      SendMessageTimeout(button, 0x00F5, IntPtr.Zero, null, 2, 5000, out ignored) != IntPtr.Zero;
  }
  public static bool ReplaceSuggestedFileName(IntPtr dialog, string suggestion, string path) {
    IntPtr selected = IntPtr.Zero;
    EnumChildWindows(dialog, (hwnd, state) => {
      var name = new StringBuilder(80);
      GetClassName(hwnd, name, name.Capacity);
      if (!IsWindowEnabled(hwnd) || !String.Equals(name.ToString(), "Edit", StringComparison.OrdinalIgnoreCase)) return true;
      var text = new StringBuilder(128);
      IntPtr result;
      SendMessageTimeout(hwnd, 0x000D, (IntPtr)text.Capacity, text, 2, 1500, out result);
      if (text.ToString() != suggestion && text.ToString() != System.IO.Path.GetFileNameWithoutExtension(suggestion)) return true;
      selected = hwnd;
      return false;
    }, IntPtr.Zero);
    IntPtr written;
    return selected != IntPtr.Zero && SendMessageTimeout(selected, 0x000C, IntPtr.Zero, new StringBuilder(path), 2, 1500, out written) != IntPtr.Zero && written != IntPtr.Zero;
  }
  private delegate bool WindowIterator(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowIterator each, IntPtr state);
  [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr arg, StringBuilder text, uint flags, uint timeout, out IntPtr result);
  public static bool InvokeClassicButton(IntPtr parent, string caption) {
    IntPtr selected = IntPtr.Zero;
    EnumChildWindows(parent, (hwnd, state) => {
      var name = new StringBuilder(128);
      GetClassName(hwnd, name, name.Capacity);
      if (!IsWindowEnabled(hwnd) || name.ToString().IndexOf("BUTTON", StringComparison.OrdinalIgnoreCase) < 0) return true;
      var label = new StringBuilder(128);
      IntPtr result;
      SendMessageTimeout(hwnd, 0x000D, (IntPtr)label.Capacity, label, 2, 1500, out result);
      if (label.ToString().Replace("&", "") != caption) return true;
      selected = hwnd;
      return false;
    }, IntPtr.Zero);
    if (selected == IntPtr.Zero) return false;
    SetForegroundWindow(parent);
    IntPtr status;
    return SendMessageTimeout(selected, 0x00F5, IntPtr.Zero, null, 2, 5000, out status) != IntPtr.Zero;
  }
}
'@
[void][SetupWindowCapture]::SetProcessDPIAware()
New-Item -ItemType Directory -Force -Path $Screenshots | Out-Null
$program = Join-Path $root 'StepMark-Setup.exe'
$manager = $null
$wizard = $null
$portOccupant = $null
$aiProxy = $null
$fixtureEmail = 'fixture@example.test'
$fixturePassword = 'OnlySynthetic!1234'
$script:window = $null
$scope = [System.Windows.Automation.TreeScope]::Descendants
# A fresh release can spend more than two minutes on per-file Windows I/O at low concurrency.
$releaseCheckAttempts = 1400
function Wait-Window($process) {
    for ($i = 0; $i -lt 150; $i++) {
        $process.Refresh()
        if ($process.HasExited) { throw "Window process exited $($process.ExitCode)" }
        if ($process.MainWindowHandle -ne [IntPtr]::Zero) {
            return [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
        }
        Start-Sleep -Milliseconds 200
    }
    throw 'Window failed to appear.'
}
function Find-Control([string]$name, $inWindow = $script:window, [int]$tries = 100, $type = $null) {
    $filter = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $name)
    if ($type) {
        $filter = [System.Windows.Automation.AndCondition]::new($filter, [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type))
    }
    for ($i = 0; $i -lt $tries; $i++) {
        $item = $inWindow.FindFirst($scope, $filter)
        if ($item) { return $item }
        Start-Sleep -Milliseconds 180
    }
    throw "Missing control $name."
}
function Click-Control([string]$name, $inWindow = $script:window) {
    $element = Find-Control $name $inWindow 120 ([System.Windows.Automation.ControlType]::Button)
    for ($i = 0; !$element.Current.IsEnabled -and $i -lt 480; $i++) { Start-Sleep -Milliseconds 250 }
    if (!$element.Current.IsEnabled) { throw "Disabled control $name." }
    try { $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
    catch { throw "Cannot invoke button $name" }
}
function Set-Field([string]$name,[string]$value) {
    (Find-Control $name $script:window 100 ([System.Windows.Automation.ControlType]::Edit)).GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($value)
}
function Set-Combo([string]$name,[string]$value) {
    $control = Find-Control $name $script:window 100 ([System.Windows.Automation.ControlType]::ComboBox)
    for ($i = 0; !$control.Current.IsEnabled -and $i -lt 40; $i++) { Start-Sleep -Milliseconds 125 }
    if (!$control.Current.IsEnabled) { throw "Disabled list $name." }
    $control.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
    $item = Find-Control $value $control
    $item.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    $control.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Collapse()
}
function Set-Check([string]$name) {
    $toggle = (Find-Control $name $script:window 100 ([System.Windows.Automation.ControlType]::CheckBox)).GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if ($toggle.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { $toggle.Toggle() }
}
function File-Hash([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [Convert]::ToBase64String($sha.ComputeHash($stream)) }
    finally { $sha.Dispose(); $stream.Dispose() }
}
function Wait-SetupDialog([string]$expectedName = '') {
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    $owner = [IntPtr]$script:window.Current.NativeWindowHandle
    do {
        $popup = [SetupWindowCapture]::EnabledPopup($owner)
        if ($popup -ne [IntPtr]::Zero) {
            $element = [System.Windows.Automation.AutomationElement]::FromHandle($popup)
            if ($element -and $element.Current.ProcessId -eq $wizard.Id -and (!$expectedName -or $element.Current.Name -eq $expectedName)) { return $element }
        }
        Start-Sleep -Milliseconds 120
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Expected Setup dialog was unavailable ($expectedName)."
}
function Assert-AtMinimumSize {
    $id = [IntPtr]$script:window.Current.NativeWindowHandle
    $dpi = [SetupWindowCapture]::GetDpiForWindow($id)
    if ($ExpectedDpi -and $dpi -ne $ExpectedDpi) { throw "Expected native window DPI $ExpectedDpi, found $dpi." }
    $width = [int][Math]::Ceiling(800 * $dpi / 96)
    $height = [int][Math]::Ceiling(600 * $dpi / 96)
    if (!$dpi -or ![SetupWindowCapture]::SetWindowPos($id, [IntPtr]::Zero, 0, 0, $width, $height, 0x0016)) { throw 'Cannot resize Setup.' }
    Start-Sleep -Milliseconds 250
    $actual = $script:window.Current.BoundingRectangle
    if ([Math]::Abs($actual.Width - $width) -gt 24 -or [Math]::Abs($actual.Height - $height) -gt 24) {
        throw "Unexpected minimum-size window bounds $($actual.Width) x $($actual.Height) at $dpi DPI."
    }
    foreach ($label in '返回','继续','取消') {
        $button = Find-Control $label $script:window 100 ([System.Windows.Automation.ControlType]::Button)
        if ($button.Current.IsOffscreen -or !$actual.Contains($button.Current.BoundingRectangle)) { throw "Footer action $label was clipped." }
    }
    Write-Output "PASS minimum 800 x 600 DIP wizard layout at native $dpi DPI."
}
function Assert-DatabaseFailures {
    Set-Field '管理员密码' 'DeliberatelyWrongSynthetic29!'
    Click-Control '测试并检查数据库'
    [void](Find-Control '数据库认证失败。请检查账号、密码和实例的认证设置。')
    Capture '11-db-authentication-failure'
    Set-Field '管理员密码' ([uri]::UnescapeDataString($adminPassword))

    $pgDirectory = [IO.Path]::GetFullPath($env:STEPMARK_ISOLATED_SCRATCH_ROOT)
    $data = Join-Path $pgDirectory 'data'
    $pidFile = Get-Content -LiteralPath (Join-Path $data 'postmaster.pid')
    if (!(Split-Path -Leaf $pgDirectory).StartsWith('stepmark-v32-pg-') -or [IO.Path]::GetFullPath($pidFile[1]) -ne $data -or [int]$pidFile[3] -ne $db.Port) {
        throw 'The PostgreSQL instance to stop did not match the isolated test fixture.'
    }
    $pgCtl = Join-Path $script:pgBin 'pg_ctl.exe'
    $packageNode = Join-Path $root 'runtime\node\node.exe'
    $quietChild = 'const [file,...args]=process.argv.slice(1); const r=require(''node:child_process'').spawnSync(file,args,{stdio:''ignore'',windowsHide:true,timeout:20000}); process.exit(r.status===0?0:1)'
    $stopped = $false
    try {
        & $packageNode -e $quietChild $pgCtl -D $data -m fast -w -t 15 stop
        if ($LASTEXITCODE -ne 0) { throw 'Cannot stop isolated PostgreSQL.' }
        $stopped = $true
        Click-Control '测试并检查数据库'
        [void](Find-Control '无法连接目标 PostgreSQL。请检查服务状态、主机和端口。')
        Capture '12-db-offline'
    } finally {
        if ($stopped) {
            & $packageNode -e $quietChild $pgCtl -D $data -l (Join-Path $pgDirectory 'postgres.log') -w -t 15 start
            if ($LASTEXITCODE -ne 0) { throw 'Cannot restart isolated PostgreSQL.' }
        }
    }
    Write-Output 'PASS GUI distinguishes bad authentication and a stopped isolated PostgreSQL instance.'
}
function Assert-OccupiedPort {
    $script:portOccupant = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 8080)
    $script:portOccupant.ExclusiveAddressUse = $true
    $script:portOccupant.Start()
    try {
        Click-Control '启动服务'
        [void](Find-Control '服务管理器未确认本机 Web 和 Worker 就绪。请查看管理器状态和 8080 端口占用。（PORT_IN_USE）' $script:window $releaseCheckAttempts)
        $client = [Net.Sockets.TcpClient]::new()
        try {
            $client.Connect([Net.IPAddress]::Loopback, 8080)
            if (!$script:portOccupant.Pending()) { throw 'The fixture listener no longer owns port 8080.' }
            $script:portOccupant.AcceptTcpClient().Dispose()
        } finally { $client.Dispose() }
        Capture '13-port-occupied'
        $refused = Get-Process 'StepMark-Server-Manager' | Where-Object Path -eq (Join-Path $root 'StepMark-Server-Manager.exe') | Select-Object -First 1
        if (!$refused) { throw 'The fixture manager was missing.' }
        [void]$refused.CloseMainWindow()
        if (!$refused.WaitForExit(6000)) { throw 'The fixture manager kept running after rejected startup.' }
    } finally { $script:portOccupant.Stop() }
    Write-Output 'PASS GUI port conflict kept the unrelated loopback listener intact.'
}
function Assert-AiDeclineAndSwitch {
    Set-Combo '工作台服务商' 'DeepSeek'
    Set-Field '工作台 API Key' 'synthetic_key_stepmark_decline_7001'
    Click-Control '测试工作台连接'
    $question = Wait-SetupDialog '确认测试 AI 连接'
    if (![SetupWindowCapture]::InvokeDialogButton([IntPtr]$question.Current.NativeWindowHandle, 7)) { throw 'Cannot refuse the paid request.' }
    Set-Combo '工作台服务商' '通义千问'
    Click-Control '测试工作台连接'
    [void](Find-Control '请为工作台输入目标服务商的 API Key 和模型 ID。更换服务商时须重新输入 Key。（AI_FIELDS）')
    Capture '14-provider-switch-requires-new-key'
    if ($script:aiProxy.Pending()) { throw 'An AI request reached the fixture proxy despite declining consent.' }
    Set-Combo '习惯分析服务商' 'Kimi'
    Set-Field '工作台 API 地址' 'https://workbench.example.com/v1'
    Set-Field '习惯分析 API 地址' 'https://habits.example.org/api/v1/chat/completions/'
    [void](Find-Control '实际请求地址  ·  https://workbench.example.com/v1/chat/completions')
    [void](Find-Control '实际请求地址  ·  https://habits.example.org/api/v1/chat/completions')
    $hostField = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '允许的域名')
    if ($script:window.FindFirst($scope, $hostField)) { throw 'The obsolete host input is still present.' }
    Capture '14a-independent-ai-addresses'
    Set-Combo '工作台服务商' '保留已有设置'
    Set-Combo '习惯分析服务商' '保留已有设置'
    Write-Output 'PASS AI consent declined, no proxy connection, switched provider required a new key.'
}
function Assert-DesktopPreviewPrompt {
    $descriptor = Join-Path $root 'client\stepmark-client.json'
    if (!(Test-Path -LiteralPath $descriptor -PathType Leaf)) { return }
    $metadata = Get-Content -LiteralPath $descriptor -Raw | ConvertFrom-Json
    $existing = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'StepMark\stepmark-desktop.exe'
    if ((Test-Path -LiteralPath $existing -PathType Leaf) -and
        (Get-FileHash -LiteralPath $existing -Algorithm SHA256).Hash -eq $metadata.executableSha256) {
        throw 'Use a fixture account without the matching desktop binary to test the confirmation only.'
    }
    Click-Control '打开客户端'
    $dialog = Wait-SetupDialog '安装 StepMark 客户端'
    $description = $dialog.FindAll($scope, [System.Windows.Automation.Condition]::TrueCondition) |
        Where-Object { $_.Current.Name -like "安装随包的本机客户端 $($metadata.productVersion)？*" }
    if (!$description) { throw 'Desktop installer consent did not describe the pinned desktop version.' }
    if (![SetupWindowCapture]::InvokeDialogButton([IntPtr]$dialog.Current.NativeWindowHandle, 7)) { throw 'Cannot decline the desktop installer.' }
    Write-Output 'PASS matching desktop installer displayed explicit version and consent, then was declined.'
}
function Read-LocalJson($client, [string]$route, [int]$expectedStatus, $payload = $null) {
    if ($null -eq $payload) {
        $response = $client.GetAsync($route).GetAwaiter().GetResult()
    } else {
        $body = [Net.Http.StringContent]::new(($payload | ConvertTo-Json -Compress), [Text.Encoding]::UTF8, 'application/json')
        try { $response = $client.PostAsync($route, $body).GetAwaiter().GetResult() }
        finally { $body.Dispose() }
    }
    try {
        if ([int]$response.StatusCode -ne $expectedStatus) { throw "Unexpected HTTP status $([int]$response.StatusCode) for $route." }
        return ($response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json)
    } finally { $response.Dispose() }
}
function Assert-LocalWebUseWithAiDisabled {
    $listener = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 8080 -State Listen)
    if ($listener.Count -ne 1 -or (Get-Process -Id $listener[0].OwningProcess).Path -ne (Join-Path $root 'runtime\node\node.exe')) {
        throw 'Unexpected fixture HTTP listener owner.'
    }
    $connection = @(Get-Content -LiteralPath (Join-Path $root 'config\.env') | Where-Object { $_ -like 'DATABASE_URL=*' })
    if ($connection.Count -ne 1) { throw 'Unexpected fixture database configuration.' }
    $target = [uri]$connection[0].Substring('DATABASE_URL='.Length).Trim('"')
    if ($target.Host -ne '127.0.0.1' -or $target.Port -ne $db.Port -or $target.AbsolutePath -ne '/setup_gui_fixture') {
        throw 'Unexpected database target for the fixture HTTP requests.'
    }

    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $origin = 'http://127.0.0.1:8080'
    try {
        $client.BaseAddress = [uri]$origin
        $client.DefaultRequestHeaders.Add('Origin', $origin)
        $client.Timeout = [TimeSpan]::FromSeconds(12)
        $login = Read-LocalJson $client '/api/v1/auth/login' 200 @{email = $fixtureEmail; password = $fixturePassword}
        $profile = Read-LocalJson $client '/api/v1/me' 200
        if (!$login.ok -or !$profile.user.id -or $profile.user.email -ne $fixtureEmail -or $profile.user.kind -ne 'WEB') {
            throw 'The new local account did not create the expected web session.'
        }
        $assistant = Read-LocalJson $client '/api/v1/assistant' 200
        if ($assistant.configured -ne $false -or $assistant.userId -ne $profile.user.id) { throw 'Expected AI to be explicitly unavailable for the fixture.' }
        $refusal = Read-LocalJson $client '/api/v1/assistant' 503 @{
            message = 'Synthetic local setup validation'; requestId = [Guid]::NewGuid().ToString()
            localDate = [DateTime]::UtcNow.ToString('yyyy-MM-dd'); consentToAI = $true
        }
        if ($refusal.error.code -ne 'ASSISTANT_NOT_CONFIGURED') { throw 'The disabled AI route did not reject the synthetic request.' }
        $title = 'Setup smoke check'
        $created = Read-LocalJson $client '/api/v1/habits' 201 @{title = $title; action = 'Record one manual practice'}
        $listed = Read-LocalJson $client '/api/v1/habits' 200
        if (!$created.habit.id -or !$listed.habits.Where({ $_.id -eq $created.habit.id -and $_.title -eq $title })) {
            throw 'The manual habit was not persisted for the new account.'
        }
        if ($script:aiProxy.Pending()) { throw 'The disabled AI route reached the fixture proxy.' }
    } finally { $client.Dispose() }
    Write-Output 'PASS installed account signed in, recorded and read a habit, and disabled AI rejected the synthetic request without using the proxy.'
}
function Assert-DiagnosticExport {
    $savePath = Join-Path $env:STEPMARK_ISOLATED_SCRATCH_ROOT 'wizard-diagnostics.json'
    Click-Control '导出诊断'
    $dialog = Wait-SetupDialog
    $hwnd = [IntPtr]$dialog.Current.NativeWindowHandle
    $editType = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $changed = $false
    foreach ($edit in $dialog.FindAll($scope, $editType)) {
        $pattern = $null
        if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -and
            $pattern.Current.Value -in @('StepMark-Setup-Diagnostics.json','StepMark-Setup-Diagnostics')) {
            $pattern.SetValue($savePath)
            $changed = $true
            break
        }
    }
    if (!$changed -and ![SetupWindowCapture]::ReplaceSuggestedFileName($hwnd, 'StepMark-Setup-Diagnostics.json', $savePath)) { throw 'The expected diagnostic filename editor was not available.' }
    if (![SetupWindowCapture]::InvokeDialogButton($hwnd, 1)) { throw 'Cannot save the diagnostic fixture.' }
    for ($n = 0; $n -lt 100 -and !(Test-Path -LiteralPath $savePath); $n++) { Start-Sleep -Milliseconds 100 }
    $serialized = Get-Content -LiteralPath $savePath -Raw
    $value = $serialized | ConvertFrom-Json
    if ($value.version -ne 1 -or !$value.checks -or (($value.PSObject.Properties.Name | Sort-Object) -join ',') -ne 'checks,mode,setup,version') {
        throw 'Unexpected diagnostic bundle shape.'
    }
    if ($value.checks | Where-Object { (($_.PSObject.Properties.Name | Sort-Object) -join ',') -ne 'code,state,step' }) {
        throw 'A diagnostic check contained extra fields.'
    }
    if ($serialized -match 'postgres(?:ql)?://|synthetic_key_stepmark|fixture@example\.test|Fixture%Complex|OnlySynthetic|DeliberatelyWrongSynthetic|stepmark-v32-pg-' -or $serialized.Contains($adminPassword)) {
        throw 'Diagnostic fixture contained secrets or personal-path data.'
    }
    Write-Output 'PASS diagnostic export contained only structured statuses and no fixture secrets.'
}
function Select-InstallerFixture([string]$path) {
    Click-Control '核对已下载的安装包'
    $dialog = Wait-SetupDialog '选择 EDB 安装包'
    $handle = [IntPtr]$dialog.Current.NativeWindowHandle
    $suggestion = 'postgresql-17.12-1-windows-x64.exe'
    $changed = $false
    for ($attempt = 0; !$changed -and $attempt -lt 12; $attempt++) {
        $changed = [SetupWindowCapture]::ReplaceSuggestedFileName($handle, $suggestion, $path)
        if (!$changed) { Start-Sleep -Milliseconds 100 }
    }
    if (!$changed) {
        $editKind = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
        foreach ($edit in $dialog.FindAll($scope, $editKind)) {
            $pattern = $null
            if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -and $pattern.Current.Value -eq $suggestion) {
                $pattern.SetValue($path)
                $changed = $true
                break
            }
        }
    }
    if (!$changed) { throw 'The installer filename editor was not available.' }
    if (![SetupWindowCapture]::InvokeDialogButton($handle, 1)) { throw 'Cannot select the installer fixture.' }
}
function Assert-InstallerGuidance {
    $guide = Find-Control '环境安装指引'
    $state = $null
    if ($guide.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$state) -and
        $state.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) { $state.Expand() }
    [void](Find-Control '官方安装包为 PostgreSQL 17.12-1 Windows x64，约 397 MiB，由 EnterpriseDB Corporation 发布。安装需要 Windows 管理员授权。')
    Select-InstallerFixture $program
    [void](Find-Control '文件大小或 SHA-256 不匹配。请重新下载 PostgreSQL 17.12-1 Windows x64 安装包。（PG_INSTALLER_HASH）')
    Capture '17-postgresql-installer-rejected'
    Write-Output 'PASS PostgreSQL guide rejected a different local executable without running it.'
    if ($PostgreSqlInstaller) {
        Select-InstallerFixture ([IO.Path]::GetFullPath($PostgreSqlInstaller))
        [void](Find-Control '安装包的 SHA-256 和 EnterpriseDB Corporation 签名均已核对。可在文件资源管理器中打开安装包。' $script:window 330)
        Capture '18-postgresql-installer-verified'
        Write-Output 'PASS PostgreSQL guide verified the actual signed vendor installer without running it.'
    }
}
function Assert-WizardUpgrade {
    $configFile = Join-Path $root 'config\.env'
    $before = File-Hash $configFile
    $script:wizard = Start-Process -FilePath $program -WorkingDirectory $root -PassThru
    $script:window = Wait-Window $wizard
    Click-Control '继续'
    [void](Find-Control '随包 Node.js 24.14.1 x64。已验证的发布包无需编译工具。' $script:window $releaseCheckAttempts)
    Click-Control '管理已有安装'
    [void](Find-Control '已有 StepMark 数据库需要升级。请先停止写入并确认备份。可点「继续」检查数据库配置。（DB_UPGRADE）')
    if ((File-Hash $configFile) -ne $before) { throw 'Management changed the configuration of a database awaiting migration.' }
    Write-Output 'PASS the existing-install management entry required the upgrade plan for the historical database.'
    Click-Control '继续'
    Click-Control '继续'
    [void](Find-Control '工作台服务商')
    Click-Control '继续'
    [void](Find-Control '已有库升级前的备份' $script:window $releaseCheckAttempts)
    Set-Check '确认这个目标库及备份位置，并允许在校验备份后执行迁移。'
    Set-Check '确认在所选目录和数据库执行上述计划。'
    $apply = Find-Control '确认并执行' $script:window 100 ([System.Windows.Automation.ControlType]::Button)
    Set-Field '备份位置' (Join-Path $env:STEPMARK_ISOLATED_SCRATCH_ROOT 'missing-path')
    [void](Find-Control '请选择已存在的本机备份文件夹。')
    if ($apply.Current.IsEnabled) { throw 'The wizard accepted a nonexistent backup directory.' }
    $backup = Join-Path $env:STEPMARK_ISOLATED_SCRATCH_ROOT 'wizard-backups'
    New-Item -ItemType Directory -Path $backup -ErrorAction Stop | Out-Null
    Set-Field '备份位置' $backup
    $textKind = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
    $amount = $script:window.FindAll($scope, $textKind) | Where-Object { $_.Current.Name -like '所选磁盘可用 *，备份至少需要 *' }
    if (!$amount -or !$apply.Current.IsEnabled) { throw 'The wizard did not show actual disk space and enable the approved upgrade.' }
    (Find-Control '备份位置' $script:window 100 ([System.Windows.Automation.ControlType]::Edit)).SetFocus()
    Capture '15-upgrade-backup-space'
    Click-Control '确认并执行'
    [void](Find-Control '安装已就绪' $script:window $releaseCheckAttempts)
    Capture '16-upgrade-complete'
    if ((File-Hash $configFile) -ne $before) { throw 'Upgrading the database rewrote the retained configuration.' }
    if (@(Get-ChildItem -LiteralPath $backup -Recurse -File -Filter 'database.dump').Count -ne 1) { throw 'Expected exactly one real upgrade archive.' }
    Click-Control '关闭'
    if (!$wizard.WaitForExit(6000)) { throw 'The upgrade wizard did not close.' }

    $script:wizard = Start-Process -FilePath $program -WorkingDirectory $root -PassThru
    $script:window = Wait-Window $wizard
    Click-Control '继续'
    [void](Find-Control '随包 Node.js 24.14.1 x64。已验证的发布包无需编译工具。' $script:window $releaseCheckAttempts)
    Click-Control '管理已有安装'
    [void](Find-Control '安装已就绪')
    Capture '19-manage-existing-ready'
    if ((File-Hash $configFile) -ne $before) { throw 'Management did not preserve the upgraded configuration.' }
    Click-Control '关闭'
    if (!$wizard.WaitForExit(6000)) { throw 'The reopened wizard did not close.' }

    $env:DATABASE_URL = $isolatedDatabase
    $env:DIRECT_URL = $isolatedDirect
    & $TestExecutable --verify-wizard-upgrade $root
    if ($LASTEXITCODE -ne 0) { throw 'The historical database failed its post-upgrade verification.' }
    Write-Output 'PASS graphical upgrade, one backup, direct read-only management after reopening, and retained data and configuration.'
}
function Capture([string]$name) {
    Start-Sleep -Milliseconds 250
    $bounds = $script:window.Current.BoundingRectangle
    $bitmap = [Drawing.Bitmap]::new([int]$bounds.Width,[int]$bounds.Height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $hwnd = [IntPtr]$script:window.Current.NativeWindowHandle
    $hdc = $graphics.GetHdc()
    try { $printed = [SetupWindowCapture]::PrintWindow($hwnd,$hdc,2) }
    finally { $graphics.ReleaseHdc($hdc) }
    if (!$printed -or $bitmap.GetPixel(300,300).A -eq 0 -or $bitmap.GetPixel(300,300).ToArgb() -eq [Drawing.Color]::Black.ToArgb()) {
        [void][SetupWindowCapture]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 200
        $graphics.CopyFromScreen([int]$bounds.X,[int]$bounds.Y,0,0,$bitmap.Size)
    }
    try { $bitmap.Save((Join-Path $Screenshots "$name.png"),[Drawing.Imaging.ImageFormat]::Png) }
    finally { $graphics.Dispose(); $bitmap.Dispose() }
}

try {
    if ($Upgrade) { Assert-WizardUpgrade; return }
    if ($Extended) {
        $script:pgBin = if ($env:PG_BIN) { $env:PG_BIN } else { Split-Path -Parent (Get-Command pg_ctl.exe -CommandType Application -ErrorAction Stop).Source }
        Get-ChildItem Env: | Where-Object Name -match '^AI_(ASSISTANT|HABIT)_(PROVIDER|API_KEY|MODEL|ENDPOINT|ALLOWED_HOST)$|^DEEPSEEK_API_KEY$' |
            ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
        $script:aiProxy = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $script:aiProxy.Start()
        $env:HTTPS_PROXY = 'http://127.0.0.1:' + $script:aiProxy.LocalEndpoint.Port
        $env:HTTP_PROXY = $env:HTTPS_PROXY
        $env:NO_PROXY = '127.0.0.1,localhost'
        $env:PATH = Join-Path $env:WINDIR 'System32'
        Remove-Item Env:DOTNET_ROOT,Env:DOTNET_ROOT_X64 -ErrorAction SilentlyContinue
    }
    $wizard = Start-Process -FilePath $program -WorkingDirectory $root -PassThru
    $script:window = Wait-Window $wizard
    [void](Find-Control '安装和管理 StepMark')
    Capture '01-welcome'
    [void][SetupWindowCapture]::SetForegroundWindow([IntPtr]$script:window.Current.NativeWindowHandle)
    $folder = Find-Control 'StepMark 文件夹' $script:window 100 ([System.Windows.Automation.ControlType]::Edit)
    $folder.SetFocus()
    if (!$folder.Current.HasKeyboardFocus) { throw 'Wizard folder keyboard focus was unavailable.' }
    [Windows.Forms.SendKeys]::SendWait('{TAB}')
    $browse = Find-Control '浏览文件夹' $script:window 100 ([System.Windows.Automation.ControlType]::Button)
    if (!$browse.Current.HasKeyboardFocus) { throw 'Tab did not move to the browse action.' }
    $continue = Find-Control '继续' $script:window 100 ([System.Windows.Automation.ControlType]::Button)
    $continue.SetFocus()
    if (!$continue.Current.HasKeyboardFocus) { throw 'Wizard continue keyboard focus was unavailable.' }
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    [void](Find-Control '环境检查' $script:window)
    [void](Find-Control '随包 Node.js 24.14.1 x64。已验证的发布包无需编译工具。' $script:window $releaseCheckAttempts)
    Capture '02-environment'
    if ($Extended) { Assert-InstallerGuidance }
    Click-Control '继续'
    [void](Find-Control '数据库与本机登录')
    if ($Extended) { Assert-AtMinimumSize }
    Capture '03-database'
    Set-Field '端口' '0'
    Click-Control '测试并检查数据库'
    [void](Find-Control '数据库地址、库名、账号或密码格式有误。（DB_URL_INVALID）')
    Capture '04-recoverable-input-error'
    Set-Field '端口' ([string]$db.Port)
    Set-Field '数据库名' 'setup_gui_fixture'
    Set-Field '应用运行角色' 'setup_gui_app'
    Set-Field '应用角色密码' 'Fixture%Complex#Pw_26'
    Set-Field 'PostgreSQL 管理员' $adminUser
    Set-Field '管理员密码' ([uri]::UnescapeDataString($adminPassword))
    Set-Field '登录邮箱' $fixtureEmail
    Set-Field '登录密码' $fixturePassword
    if ($Extended) { Assert-DatabaseFailures }
    Click-Control '继续'
    [void](Find-Control '工作台服务商')
    Set-Combo '工作台服务商' '暂不配置 AI'
    Capture '05-ai'
    Click-Control '继续'
    [void](Find-Control '确认安装计划' $script:window $releaseCheckAttempts)
    Set-Check '确认在所选目录和数据库执行上述计划。'
    Capture '06-plan'
    Click-Control '确认并执行'
    [void](Find-Control '正在执行安装')
    Capture '07-progress'
    [void](Find-Control '安装已就绪' $script:window $releaseCheckAttempts)
    Capture '08-complete'
    if ($Extended) { Assert-OccupiedPort }
    else {
        $before = File-Hash (Join-Path $root 'config\.env')
        Click-Control '关闭'
        if (!$wizard.WaitForExit(6000)) { throw 'First-install wizard did not close.' }
        $wizard = Start-Process -FilePath $program -WorkingDirectory $root -PassThru
        $script:window = Wait-Window $wizard
        Click-Control '继续'
        [void](Find-Control '随包 Node.js 24.14.1 x64。已验证的发布包无需编译工具。' $script:window $releaseCheckAttempts)
        Click-Control '管理已有安装'
        [void](Find-Control '安装已就绪')
        if ((File-Hash (Join-Path $root 'config\.env')) -ne $before) { throw 'Opening management changed the installed configuration.' }
    }
    Click-Control '启动服务'
    [void](Find-Control '本机 Web 与 Worker 已就绪' $script:window $releaseCheckAttempts)
    Capture '08a-owned-service-ready'
    $manager = Get-Process 'StepMark-Server-Manager' | Where-Object Path -eq (Join-Path $root 'StepMark-Server-Manager.exe') | Select-Object -First 1
    if (!$manager) { throw 'No manager from selected root.' }
    $health = Invoke-RestMethod 'http://127.0.0.1:8080/api/health' -TimeoutSec 5
    if ($health.service -ne 'stepmark-web' -or $health.status -ne 'ok') { throw 'Unexpected localhost health result.' }
    if (!$Extended) { Write-Output 'PASS the existing-install management page started real Web and Worker without rewriting settings.' }
    if ($Extended) {
        Assert-LocalWebUseWithAiDisabled
        Assert-DesktopPreviewPrompt
        Assert-DiagnosticExport
    }
    Click-Control '关闭'
    if (!$wizard.WaitForExit(6000)) { throw 'Wizard did not close after handoff.' }
    $health = Invoke-RestMethod 'http://127.0.0.1:8080/api/health' -TimeoutSec 5
    if ($health.status -ne 'ok') { throw 'Manager did not retain ownership after closing wizard.' }
    Write-Output 'PASS graphical first install and actual Web + Worker handoff.'
    $before = File-Hash (Join-Path $root 'config\.env')
    $wizard = Start-Process -FilePath $program -WorkingDirectory $root -PassThru
    $script:window = Wait-Window $wizard
    Click-Control '继续'
    [void](Find-Control '随包 Node.js 24.14.1 x64。已验证的发布包无需编译工具。' $script:window $releaseCheckAttempts)
    if ($Extended) {
        Click-Control '更改已有安装的 AI'
        [void](Find-Control '工作台服务商')
        Assert-AiDeclineAndSwitch
        Click-Control '继续'
        [void](Find-Control '完成检查' $script:window $releaseCheckAttempts)
        Click-Control '完成检查'
    } else { Click-Control '管理已有安装' }
    [void](Find-Control '安装已就绪' $script:window $releaseCheckAttempts)
    Capture '09-rerun-no-writes'
    $after = File-Hash (Join-Path $root 'config\.env')
    if ($before -ne $after) { throw 'Second run unexpectedly rewrote config.' }
    $health = Invoke-RestMethod 'http://127.0.0.1:8080/api/health' -TimeoutSec 5
    if ($health.status -ne 'ok' -or $manager.HasExited) { throw 'The original service manager did not retain ownership.' }
    Write-Output 'PASS graphical second check while service stayed running and configuration hash was unchanged.'
    Click-Control '关闭'
    $managerWindow = Wait-Window $manager
    if (![SetupWindowCapture]::InvokeClassicButton([IntPtr]$managerWindow.Current.NativeWindowHandle, '停止')) {
        Click-Control '停止' $managerWindow
    }
    for ($i = 0; $i -lt 60 -and (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
    if (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue) { throw 'Manager did not stop service.' }
    [void]$manager.CloseMainWindow()
    Write-Output 'PASS WPF first install, error recovery, service handoff and second-run integrity.'
} catch {
    if ($script:window) { try { Capture 'wizard-unexpected-state' } catch {} }
    throw
} finally {
    if ($portOccupant) { $portOccupant.Stop() }
    if ($aiProxy) { $aiProxy.Stop() }
    if ($wizard -and !$wizard.HasExited) {
        [void]$wizard.CloseMainWindow()
        if (!$wizard.WaitForExit(3000)) { $wizard.Kill() }
    }
    if (!$manager) { $manager = Get-Process 'StepMark-Server-Manager' -ErrorAction SilentlyContinue | Where-Object Path -eq (Join-Path $root 'StepMark-Server-Manager.exe') | Select-Object -First 1 }
    if ($manager -and !$manager.HasExited) {
        [void]$manager.CloseMainWindow()
        if (!$manager.WaitForExit(3000)) { $manager.Kill() }
    }
}
