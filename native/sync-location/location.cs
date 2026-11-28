using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

class Location {
  static JavaScriptSerializer json = new JavaScriptSerializer();
  [StructLayout(LayoutKind.Sequential)] struct FileInfo { public uint attr; public System.Runtime.InteropServices.ComTypes.FILETIME created,access,write; public uint volume,sizeHigh,sizeLow,links,idHigh,idLow; }
  [StructLayout(LayoutKind.Explicit,Size=24)] struct FileId { [FieldOffset(0)] public uint size; [FieldOffset(4)] public uint type; [FieldOffset(8)] public long id; }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct RootInfo {
    public long fileId; public ushort hydrationPrimary,hydrationModifier,populationPrimary,populationModifier;
    public uint inSync,hardLink,status;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=256)] public string name;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=256)] public string version;
    public uint identityLength;
    [MarshalAs(UnmanagedType.ByValArray,SizeConst=1)] public byte[] identity;
  }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file,out FileInfo info);
  [DllImport("kernel32.dll",SetLastError=true)] static extern SafeFileHandle OpenFileById(SafeFileHandle volume,ref FileId id,uint access,uint share,IntPtr security,uint flags);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandle(SafeFileHandle file,StringBuilder path,uint length,uint flags);
  [DllImport("CldApi.dll",CharSet=CharSet.Unicode)] static extern int CfGetSyncRootInfoByPath(string path,int kind,IntPtr buffer,uint length,out uint returned);
  static SafeFileHandle Open(string path) { return CreateFile(path,0,7,IntPtr.Zero,3,0x02000000,IntPtr.Zero); }
  static string Hash(byte[] bytes) { using (var hash=SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-","").ToLowerInvariant(); }
  static object Provider(string path,uint volume) {
    IntPtr buffer=Marshal.AllocHGlobal(65536);
    try {
      uint length; int result=CfGetSyncRootInfoByPath(path,1,buffer,65536,out length);
      if (result<0) return new { kind="unknown", detail="Windows did not identify a registered Cloud Files root at this location. Cloud upload is unverified." };
      RootInfo info=(RootInfo)Marshal.PtrToStructure(buffer,typeof(RootInfo));
      int offset=(int)Marshal.OffsetOf(typeof(RootInfo),"identity");
      if (info.identityLength>65536-offset || length<offset+info.identityLength) throw new Exception("Invalid Cloud Files response");
      byte[] identity=new byte[info.identityLength]; Marshal.Copy(IntPtr.Add(buffer,offset),identity,0,identity.Length);
      string stamp=volume.ToString("x8")+":"+info.fileId.ToString("x16")+":"+info.name+":"+Convert.ToBase64String(identity);
      return new { kind="registered", identity=Hash(Encoding.UTF8.GetBytes(stamp)), name=info.name, status=info.status.ToString(), detail="Registered Windows Cloud Files root. Registration does not prove upload or delivery." };
    } catch (Exception) { return new { kind="unknown", detail="Windows Cloud Files registration could not be queried. Cloud upload is unverified." }; }
    finally { Marshal.FreeHGlobal(buffer); }
  }
  static object Inspect(string path) {
    if (!Directory.Exists(path)) throw new Exception("The folder is unavailable");
    using (SafeFileHandle handle=Open(path)) {
      FileInfo info;
      if (handle.IsInvalid || !GetFileInformationByHandle(handle,out info)) throw new Exception("The folder identity cannot be read");
      string reference=Convert.ToBase64String(Encoding.UTF8.GetBytes(json.Serialize(new { volume=Path.GetPathRoot(path), serial=info.volume.ToString("x8"), id=(((ulong)info.idHigh<<32)|info.idLow).ToString("x16") })));
      return new { path=Path.GetFullPath(path), reference=reference, provider=Provider(path,info.volume) };
    }
  }
  static string Resolve(string reference) {
    var values=json.Deserialize<Dictionary<string,string>>(Encoding.UTF8.GetString(Convert.FromBase64String(reference)));
    using (SafeFileHandle volume=Open(values["volume"])) {
      FileInfo volumeInfo;
      if (volume.IsInvalid || !GetFileInformationByHandle(volume,out volumeInfo) || volumeInfo.volume.ToString("x8")!=values["serial"]) throw new Exception("The original volume is unavailable");
      FileId id=new FileId {size=24,type=0,id=unchecked((long)Convert.ToUInt64(values["id"],16))};
      using (SafeFileHandle folder=OpenFileById(volume,ref id,0,7,IntPtr.Zero,0x02000000)) {
        if (folder.IsInvalid) throw new Exception("The saved folder reference cannot be resolved");
        StringBuilder path=new StringBuilder(32768); uint length=GetFinalPathNameByHandle(folder,path,32768,0);
        if (length==0 || length>=32768) throw new Exception("The saved path cannot be resolved");
        string result=path.ToString(); return result.StartsWith("\\\\?\\UNC\\") ? "\\\\"+result.Substring(8) : result.StartsWith("\\\\?\\") ? result.Substring(4) : result;
      }
    }
  }
  static void Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try { if (args.Length!=2) throw new Exception("Expected operation and value"); string path=args[0]=="resolve" ? Resolve(args[1]) : args[0]=="inspect" ? args[1] : null; if(path==null) throw new Exception("Unknown operation"); Console.WriteLine(json.Serialize(Inspect(path))); }
    catch(Exception error) { Console.WriteLine(json.Serialize(new {error=error.Message})); }
  }
}
