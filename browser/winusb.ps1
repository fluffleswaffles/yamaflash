param(
    [switch]$Uninstall,
    [switch]$RemoveNokiaDrivers
)

$ErrorActionPreference = "Stop"

$certSubject = "CN=yamaflash WinUSB"
$certFriendly = "yamaflash WinUSB"
$pnputil = Join-Path $env:SystemRoot "System32\pnputil.exe"
$infDir = Join-Path $env:SystemRoot "INF"
$workDir = Join-Path $env:SystemRoot "Temp\yamaflash-winusb"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run PowerShell as Administrator and try again."
}

if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) {
    throw "Run 64-bit Windows PowerShell (not PowerShell x86) as Administrator."
}

function Invoke-PnpUtil([string[]]$arguments) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $pnputil @arguments 2>&1 | Out-Null
        return $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prev
    }
}

function Remove-YamaFlashCerts {
    foreach ($storeName in @("My", "TrustedPublisher", "Root")) {
        $storePath = "Cert:\LocalMachine\$storeName"
        $certs = Get-ChildItem -Path $storePath -ErrorAction SilentlyContinue | Where-Object { $_.Subject -eq $certSubject }
        if ($certs) {
            foreach ($c in $certs) {
                $itemPath = "$storePath\$($c.Thumbprint)"
                if ($storeName -eq "My") {
                    Remove-Item -Path $itemPath -DeleteKey -Force -ErrorAction SilentlyContinue
                } else {
                    Remove-Item -Path $itemPath -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }
}

function Find-NokiaOemInfs {
    $result = @{
        Yama = @()
        Other = @()
    }
    $hits = Select-String -Path (Join-Path $infDir "oem*.inf") -Pattern "VID_0421" -List -ErrorAction SilentlyContinue
    if ($hits) {
        foreach ($h in $hits) {
            $text = Get-Content -Path $h.Path -Raw -ErrorAction SilentlyContinue
            if ($text -match '(?m)^ManufacturerName\s*=\s*"yamaflash"[ \t]*\r?$') {
                $result.Yama += [System.IO.Path]::GetFileName($h.Path)
            } else {
                $result.Other += [System.IO.Path]::GetFileName($h.Path)
            }
        }
    }
    return $result
}

function Remove-OemInfs([string[]]$names) {
    foreach ($oem in $names) {
        Write-Host "Removing driver package $oem..."
        Invoke-PnpUtil @("/delete-driver", $oem, "/uninstall", "/force") | Out-Null
    }
}

$existing = Find-NokiaOemInfs

if ($Uninstall) {
    if ($existing.Yama.Count -gt 0) {
        Remove-OemInfs $existing.Yama
    }
    Remove-YamaFlashCerts
    if (Test-Path $workDir) {
        Remove-Item -Path $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host "Removed yamaflash WinUSB driver and certificate. Reconnect the phone to restore the default Windows driver." -ForegroundColor Green
    return
}

if (-not ("YamaFlashWinUsbNative" -as [type])) {
    $csharp = @'
using System;
using System.Runtime.InteropServices;

public static class YamaFlashWinUsbNative
{
    private const uint DIIRFLAG_FORCE_INF = 0x00000002u;

    [UnmanagedFunctionPointer(CallingConvention.Winapi, CharSet = CharSet.Unicode)]
    private delegate void CdfParseErrorCallback(uint dwErrorArea, uint dwErrorLocal, string pwszLine);

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CryptCATCDFOpen(string pwszFilePath, CdfParseErrorCallback pfnParseError);

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CryptCATCDFEnumCatAttributes(IntPtr pCDF, IntPtr pPrevAttr, CdfParseErrorCallback pfnParseError);

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CryptCATCDFEnumMembersByCDFTagEx(
        IntPtr pCDF,
        IntPtr pwszPrevCDFTag,
        CdfParseErrorCallback pfnParseError,
        ref IntPtr ppMember,
        [MarshalAs(UnmanagedType.Bool)] bool fContinueOnError,
        IntPtr pvReserved);

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CryptCATCDFEnumAttributesWithCDFTag(
        IntPtr pCDF,
        IntPtr pwszMemberTag,
        IntPtr pMember,
        IntPtr pPrevAttr,
        CdfParseErrorCallback pfnParseError);

    [DllImport("wintrust.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATCDFClose(IntPtr pCDF);

    [DllImport("newdev.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DiInstallDriverW(
        IntPtr hwndParent,
        string InfPath,
        uint Flags,
        [MarshalAs(UnmanagedType.Bool)] out bool NeedReboot);

    public static string LastParseError;
    public static bool LastNeedReboot;

    public static int BuildCatalogFromCdf(string cdfPath)
    {
        LastParseError = null;
        string lastError = null;
        CdfParseErrorCallback cb = delegate(uint area, uint code, string line)
        {
            lastError = string.Format("area=0x{0:X} code=0x{1:X} line={2}", area, code, line ?? "");
        };

        IntPtr cdf = CryptCATCDFOpen(cdfPath, cb);
        if (cdf == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            GC.KeepAlive(cb);
            LastParseError = lastError;
            return err != 0 ? err : -1;
        }

        int members = 0;
        try
        {
            IntPtr catAttr = IntPtr.Zero;
            do
            {
                catAttr = CryptCATCDFEnumCatAttributes(cdf, catAttr, cb);
            } while (catAttr != IntPtr.Zero);

            IntPtr memberTag = IntPtr.Zero;
            IntPtr memberPtr = IntPtr.Zero;
            while (true)
            {
                memberTag = CryptCATCDFEnumMembersByCDFTagEx(cdf, memberTag, cb, ref memberPtr, false, IntPtr.Zero);
                if (memberTag == IntPtr.Zero)
                {
                    break;
                }
                members++;
                IntPtr attr = IntPtr.Zero;
                do
                {
                    attr = CryptCATCDFEnumAttributesWithCDFTag(cdf, memberTag, memberPtr, attr, cb);
                } while (attr != IntPtr.Zero);
            }
        }
        finally
        {
            CryptCATCDFClose(cdf);
            GC.KeepAlive(cb);
        }

        LastParseError = lastError;
        return members > 0 ? 0 : -2;
    }

    public static int InstallInfForced(string infPath)
    {
        bool needReboot = false;
        LastNeedReboot = false;
        bool ok = DiInstallDriverW(IntPtr.Zero, infPath, DIIRFLAG_FORCE_INF, out needReboot);
        LastNeedReboot = needReboot;
        if (ok)
        {
            return 0;
        }
        int err = Marshal.GetLastWin32Error();
        return err != 0 ? err : -1;
    }
}
'@
    Add-Type -TypeDefinition $csharp -Language CSharp
}

$pids = [ordered]@{
    "0103" = "Nokia USB Boot 0103 (WinUSB)"
    "0104" = "Nokia USB Boot 0104 (WinUSB)"
    "0105" = "Nokia USB ADL Flash 0105 (WinUSB)"
    "0106" = "Nokia USB ROM 0106 (WinUSB)"
    "0500" = "Nokia Series 60 Service Mode (WinUSB)"
    "011D" = "Nokia N97 (WinUSB)"
    "01D0" = "Nokia E72 (WinUSB)"
    "0223" = "Nokia C6-01 (WinUSB)"
    "0302" = "Nokia N8 (WinUSB)"
    "0312" = "Nokia C7 (WinUSB)"
    "032F" = "Nokia E6 (WinUSB)"
    "0335" = "Nokia E7 (WinUSB)"
    "0380" = "Nokia E5 (WinUSB)"
    "03A7" = "Nokia C6-00 (WinUSB)"
    "03CD" = "Nokia 701 (WinUSB)"
    "0531" = "Nokia 603 (WinUSB)"
    "0592" = "Nokia 500 (WinUSB)"
    "05AB" = "Nokia 808 PureView (WinUSB)"
    "05C0" = "Nokia 700 (WinUSB)"
    "05D1" = "Nokia X7 (WinUSB)"
}

$usbEnumPath = "HKLM:\SYSTEM\CurrentControlSet\Enum\USB"
$usbKeys = Get-ChildItem -Path $usbEnumPath -ErrorAction SilentlyContinue
if ($usbKeys) {
    foreach ($key in $usbKeys) {
        if ($key.PSChildName -match '^VID_0421&PID_([0-9A-Fa-f]{4})$') {
            $foundPid = $Matches[1].ToUpperInvariant()
            if (-not $pids.Contains($foundPid)) {
                $pids[$foundPid] = "Nokia USB $foundPid (WinUSB)"
            }
        }
    }
}

if ($existing.Yama.Count -gt 0) {
    Remove-OemInfs $existing.Yama
}

if ($RemoveNokiaDrivers -and $existing.Other.Count -gt 0) {
    Remove-OemInfs $existing.Other
    $existing.Other = @()
}

$modelLines = New-Object System.Collections.Generic.List[string]
$stringLines = New-Object System.Collections.Generic.List[string]
foreach ($code in $pids.Keys) {
    $modelLines.Add("%Device.$code% = USB_Install, USB\VID_0421&PID_$code")
    $stringLines.Add("Device.$code = `"$($pids[$code])`"")
}
$modelsBlock = $modelLines -join "`r`n"
$stringsBlock = $stringLines -join "`r`n"

$infContent = @"
[Version]
Signature   = "`$Windows NT`$"
Class       = USBDevice
ClassGUID   = {88BAE032-5A81-49f0-BC3D-A4FF138216D6}
Provider    = %ManufacturerName%
CatalogFile = yamaflash-winusb.cat
DriverVer   = 01/01/2026,1.0.0.0
PnpLockdown = 1

[Manufacturer]
%ManufacturerName% = Standard,NTx86,NTamd64,NTarm64

[Standard.NTx86]
$modelsBlock

[Standard.NTamd64]
$modelsBlock

[Standard.NTarm64]
$modelsBlock

[USB_Install]
Include = winusb.inf
Needs   = WINUSB.NT

[USB_Install.Services]
Include = winusb.inf
Needs   = WINUSB.NT.Services

[USB_Install.HW]
AddReg = Dev_AddReg

[Dev_AddReg]
HKR,,DeviceInterfaceGUIDs,0x10000,"{9a4c5e8a-7f21-4d3b-9c0e-1b5f8e2a4d6c}"

[Strings]
ManufacturerName = "yamaflash"
$stringsBlock
"@
$infContent = $infContent -replace "\r?\n", "`r`n"

if (Test-Path $workDir) {
    Remove-Item -Path $workDir -Recurse -Force
}
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

$infPath = Join-Path $workDir "yamaflash-winusb.inf"
$catPath = Join-Path $workDir "yamaflash-winusb.cat"
$cdfPath = Join-Path $workDir "yamaflash-winusb.cdf"
$cerPath = Join-Path $workDir "yamaflash-winusb.cer"

$certThumb = $null
try {
    [System.IO.File]::WriteAllText($infPath, $infContent, [System.Text.Encoding]::ASCII)

    $cdfContent = @"
[CatalogHeader]
Name=$catPath
CatalogVersion=2
HashAlgorithms=SHA256
CATATTR1=0x10010001:OSAttr:2:6.1,2:6.2,2:6.3,2:10.0
CATATTR2=0x10010001:OS:7_X86,7_X64,8_X86,8_X64,10_X86,10_X64,10_ARM64

[CatalogFiles]
<HASH>inf=$infPath
<HASH>infATTR1=0x10010001:File:yamaflash-winusb.inf
<HASH>infATTR2=0x10010001:OSAttr:2:6.1,2:6.2,2:6.3,2:10.0
"@
    $cdfContent = $cdfContent -replace "\r?\n", "`r`n"
    [System.IO.File]::WriteAllText($cdfPath, $cdfContent, [System.Text.Encoding]::ASCII)

    Write-Host "Building catalog file..."
    $catRc = [YamaFlashWinUsbNative]::BuildCatalogFromCdf($cdfPath)
    $cdfErr = [YamaFlashWinUsbNative]::LastParseError
    if ($catRc -ne 0 -or -not (Test-Path $catPath) -or (Get-Item $catPath).Length -eq 0) {
        $detail = if ($cdfErr) { " ($cdfErr)" } else { "" }
        throw ("Failed to create catalog file (code 0x{0:X8}){1}." -f $catRc, $detail)
    }

    Write-Host "Creating local code-signing certificate..."
    Remove-YamaFlashCerts
    $cert = New-SelfSignedCertificate `
        -Type CodeSigningCert `
        -Subject $certSubject `
        -FriendlyName $certFriendly `
        -CertStoreLocation "Cert:\LocalMachine\My" `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -HashAlgorithm SHA256 `
        -NotAfter (Get-Date).AddYears(10)
    $certThumb = $cert.Thumbprint

    Export-Certificate -Cert $cert -FilePath $cerPath -Force | Out-Null
    Import-Certificate -FilePath $cerPath -CertStoreLocation "Cert:\LocalMachine\Root" | Out-Null
    Import-Certificate -FilePath $cerPath -CertStoreLocation "Cert:\LocalMachine\TrustedPublisher" | Out-Null

    Write-Host "Signing catalog file..."
    $sig = Set-AuthenticodeSignature -FilePath $catPath -Certificate $cert -HashAlgorithm SHA256
    if ($sig.Status -ne "Valid") {
        throw "Catalog signing failed: $($sig.Status) ($($sig.StatusMessage))"
    }

    Remove-Item -Path "Cert:\LocalMachine\My\$certThumb" -DeleteKey -Force
    $certThumb = $null

    Write-Host "Installing WinUSB driver package for $($pids.Count) Nokia USB IDs..."
    $installRc = [YamaFlashWinUsbNative]::InstallInfForced($infPath)
    $needReboot = [YamaFlashWinUsbNative]::LastNeedReboot
    if ($installRc -eq 259) {
        if ((Find-NokiaOemInfs).Yama.Count -eq 0) {
            $pnpRc = Invoke-PnpUtil @("/add-driver", $infPath)
            if ($pnpRc -ne 0 -and (Find-NokiaOemInfs).Yama.Count -eq 0) {
                throw ("Driver staging failed (pnputil exit code {0}). Check C:\Windows\INF\setupapi.dev.log for details." -f $pnpRc)
            }
        }
    } elseif ($installRc -ne 0) {
        throw ("Driver installation failed (Win32 error 0x{0:X8}). Check C:\Windows\INF\setupapi.dev.log for details." -f $installRc)
    }

    foreach ($bootPid in @("0103", "0104", "0105", "0106")) {
        $bootKeyPath = "$usbEnumPath\VID_0421&PID_$bootPid"
        if (Test-Path $bootKeyPath) {
            $instances = Get-ChildItem -Path $bootKeyPath -ErrorAction SilentlyContinue
            if ($instances) {
                foreach ($inst in $instances) {
                    $svc = (Get-ItemProperty -Path $inst.PSPath -Name "Service" -ErrorAction SilentlyContinue).Service
                    if ($svc -ne "WINUSB") {
                        $instanceId = "USB\VID_0421&PID_$bootPid\$($inst.PSChildName)"
                        Invoke-PnpUtil @("/remove-device", $instanceId) | Out-Null
                    }
                }
            }
        }
    }

    Write-Host "WinUSB driver pre-installed for Nokia normal mode and 0421:0106 boot mode." -ForegroundColor Green
    if ($needReboot) {
        Write-Host "Windows requested a reboot to finish updating a connected device." -ForegroundColor Yellow
    }

    try {
        $connected = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like "USB\VID_0421&PID_*" -and $_.InstanceId -notlike "*&MI_*" }
        if ($connected) {
            foreach ($dev in $connected) {
                Write-Host "Connected: $($dev.FriendlyName) [$($dev.InstanceId)] - status $($dev.Status)"
            }
        } else {
            Write-Host "No Nokia phone is currently connected. Boot mode (0421:0106) is now pre-installed. If normal mode still shows Access denied after plugging in, run this script once while the phone is connected in PC Suite mode." -ForegroundColor Yellow
        }
    } catch {
    }

    if ($existing.Other.Count -gt 0) {
        $list = $existing.Other -join ", "
        Write-Host ""
        Write-Host "Warning: existing Nokia driver packages found in Driver Store: $list" -ForegroundColor Yellow
        Write-Host "Nokia's signed drivers can take priority over WinUSB during the 3-second 0421:0106 boot window." -ForegroundColor Yellow
        Write-Host "If flashing still fails with Access denied, re-run with -RemoveNokiaDrivers or remove them with:" -ForegroundColor Yellow
        foreach ($oem in $existing.Other) {
            Write-Host "  pnputil /delete-driver $oem /uninstall /force" -ForegroundColor Yellow
        }
    }

    Write-Host ""
    Write-Host "Reconnect your phone and click Connect phone in Chrome."
}
finally {
    if ($certThumb -and (Test-Path "Cert:\LocalMachine\My\$certThumb")) {
        Remove-Item -Path "Cert:\LocalMachine\My\$certThumb" -DeleteKey -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path $workDir) {
        Remove-Item -Path $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
