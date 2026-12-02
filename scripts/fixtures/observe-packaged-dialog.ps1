param([int]$TargetProcess,[string]$FixtureFolder)
$ErrorActionPreference = 'Stop'
if ($FixtureFolder) {
    $expected=(Get-Item -LiteralPath $FixtureFolder)
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if (!$expected.PSIsContainer -or $expected.Name -ne 'case-folder' -or $expected.Parent.Name -notlike 'browser-chat-document-ui-*' -or $expected.Parent.Parent.FullName -ne $temp) {
        throw 'The expected folder must belong to a disposable document-analysis fixture.'
    }
}
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class OwnedFixtureDialog {
    delegate bool Visit(IntPtr handle, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint process);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr handle);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr handle);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr handle,uint message,IntPtr wparam,IntPtr lparam);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr handle,uint message,IntPtr wparam,string value,uint flags,uint timeout,out IntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr handle, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr handle, uint message, IntPtr capacity, StringBuilder buffer, uint flags, uint timeout, out IntPtr result);
    static string WindowClass(IntPtr handle) {
        var buffer = new StringBuilder(64);
        GetClassName(handle, buffer, buffer.Capacity);
        return buffer.ToString();
    }
    public static IntPtr FindFolder(uint target) {
        IntPtr found=IntPtr.Zero;
        Visit match=(hwnd,data)=>{
            uint process; GetWindowThreadProcessId(hwnd,out process);
            if(process!=target || !IsWindowVisible(hwnd) || WindowClass(hwnd)!="#32770")return true;
            var title=new StringBuilder(256); GetWindowText(hwnd,title,title.Capacity);
            if(title.ToString()!="Choose a Work source folder")return true;
            found=hwnd;return false;
        };
        EnumWindows((hwnd,data)=>{
            uint process; GetWindowThreadProcessId(hwnd,out process);
            if(process==target && match(hwnd,data))EnumChildWindows(hwnd,match,IntPtr.Zero);
            return found==IntPtr.Zero;
        },IntPtr.Zero);
        return found;
    }
    public static bool PickFolder(IntPtr dialog,string folder) {
        IntPtr edit=IntPtr.Zero,button=IntPtr.Zero;
        EnumChildWindows(dialog,(child,data)=>{
            if(!IsWindowVisible(child)||!IsWindowEnabled(child))return true;
            var cls=WindowClass(child);var id=GetDlgCtrlID(child);
            if(cls=="Edit"&&(id==1152||id==1148))edit=child;
            if(cls=="Button"&&id==1)button=child;
            return true;
        },IntPtr.Zero);
        if(edit==IntPtr.Zero||button==IntPtr.Zero)return false;
        IntPtr reply;
        if(SendMessageTimeout(edit,12,IntPtr.Zero,folder,2,1000,out reply)==IntPtr.Zero||reply==IntPtr.Zero)return false;
        return PostMessage(button,0xF5,IntPtr.Zero,IntPtr.Zero);
    }
    public static string Find(uint target) {
        string found = null;
        EnumWindows((handle, data) => {
            uint process;
            GetWindowThreadProcessId(handle, out process);
            if (process != target || !IsWindowVisible(handle) || WindowClass(handle) != "#32770") return true;
            var title = new StringBuilder(512);
            GetWindowText(handle, title, title.Capacity);
            var result = new StringBuilder(title.ToString());
            EnumChildWindows(handle, (child, state) => {
                if (WindowClass(child) == "Static") {
                    var text = new StringBuilder(2048); IntPtr ignored;
                    SendMessageTimeout(child, 13, (IntPtr)text.Capacity, text, 2, 150, out ignored);
                    if (text.Length > 0) result.AppendLine().Append(text);
                }
                return result.Length < 4096;
            }, IntPtr.Zero);
            found = result.ToString();
            return false;
        }, IntPtr.Zero);
        return found;
    }
}
'@
$owned = Get-Process -Id $TargetProcess -ErrorAction SilentlyContinue
while ($owned -and !$owned.HasExited) {
    $dialog = [OwnedFixtureDialog]::Find($TargetProcess)
    $folderHandle=if($FixtureFolder) { [OwnedFixtureDialog]::FindFolder($TargetProcess) } else { [IntPtr]::Zero }
    $expectedFolderDialog = $FixtureFolder -and ($dialog -split '[\r\n]')[0] -eq 'Choose a Work source folder'
    if ($expectedFolderDialog -or ($folderHandle -ne [IntPtr]::Zero -and !$dialog)) {
        $now = [datetime]::UtcNow
        if (!$folderSeenAt) { $folderSeenAt = $now }
        if ($handledFolder) {
            if (($now-$handledFolder).TotalSeconds -gt 8) { throw 'The fixture folder chooser stayed open after selection.' }
        } elseif (($now-$folderSeenAt).TotalSeconds -gt 8) {
            throw 'The fixture folder chooser did not become ready for selection.'
        } elseif ($folderHandle -ne [IntPtr]::Zero -and [OwnedFixtureDialog]::PickFolder($folderHandle,$expected.FullName)) {
            $handledFolder = $now
            [IO.File]::WriteAllText((Join-Path $expected.Parent.FullName 'folder-chooser-selected'),$expected.FullName)
        }
        Start-Sleep -Milliseconds 100
        continue
    }
    if ($null -ne $dialog) {
        [Console]::Out.Write((ConvertTo-Json -InputObject @{dialog=$dialog} -Compress))
        break
    }
    Start-Sleep -Milliseconds 150
}
