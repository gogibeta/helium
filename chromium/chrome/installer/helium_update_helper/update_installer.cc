// Copyright 2026 The Helium Authors
// You can use, redistribute, and/or modify this source code under
// the terms of the GPL-3.0 license that can be found in the LICENSE file.

#include <windows.h>

#include <sddl.h>

#include <cstdint>
#include <vector>

#include "base/base_paths.h"
#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/path_service.h"
#include "base/process/launch.h"
#include "base/process/process.h"
#include "base/strings/strcat_win.h"
#include "base/strings/string_number_conversions_win.h"
#include "base/version.h"
#include "base/version_info/version_info.h"
#include "base/win/elevation_util.h"
#include "chrome/installer/helium_update_helper/helium_update_helper_internal.h"
#include "chrome/installer/util/helper.h"

namespace helium_updater {

namespace {

// Upper bound on the update payload we'll read into memory. The mini_installer
// is hundred to a few hundred MB; reject anything beyond 512 MiB as bogus.
constexpr int64_t kMaxPayloadBytes = int64_t{512} * 1024 * 1024;

base::FilePath InstalledChromeExe() {
  base::FilePath exe;
  if (!base::PathService::Get(base::FILE_EXE, &exe)) {
    return base::FilePath();
  }
  return exe.DirName().DirName().Append(FILE_PATH_LITERAL("chrome.exe"));
}

// Fork overlay (H-01a): staging area for the verified payload. The
// directory is created under the Windows Temp directory with a protected
// DACL granting access only to SYSTEM and built-in Administrators,
// so an unprivileged process cannot swap the verified bytes for a
// different binary (or plant a junction) between verification and
// launch. Cleanup runs on every exit path via the destructor.
struct StagedUpdate {
  base::FilePath dir;
  base::FilePath exe;

  ~StagedUpdate() {
    if (!exe.empty()) {
      base::DeleteFile(exe);
    }
    if (!dir.empty()) {
      base::DeletePathRecursively(dir);
    }
  }
};

bool StageVerifiedPayload(base::span<const uint8_t> bytes,
                          StagedUpdate* staged) {
  wchar_t windows_dir[MAX_PATH] = {};
  const UINT windows_dir_len = ::GetWindowsDirectoryW(windows_dir, MAX_PATH);
  if (windows_dir_len == 0 || windows_dir_len >= MAX_PATH) {
    return false;
  }
  const base::FilePath temp_dir =
      base::FilePath(std::wstring(windows_dir, windows_dir_len))
          .Append(FILE_PATH_LITERAL("Temp"));

  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!::ConvertStringSecurityDescriptorToSecurityDescriptorW(
          L"D:P(A;OICI;GA;;;SY)(A;OICI;GA;;;BA)", SDDL_REVISION_1,
          &descriptor, nullptr)) {
    return false;
  }
  SECURITY_ATTRIBUTES attributes = {sizeof(attributes)};
  attributes.lpSecurityDescriptor = descriptor;
  attributes.bInheritHandle = FALSE;

  const std::wstring base_name = base::StrCat(
      {L"HeliumUpdate-",
       base::NumberToWString(static_cast<int64_t>(::GetCurrentProcessId())),
       L"-",
       base::NumberToWString(static_cast<int64_t>(::GetTickCount64()))});
  bool created = false;
  for (int attempt = 0; attempt < 16 && !created; ++attempt) {
    const std::wstring name =
        attempt == 0 ? base_name
                     : base::StrCat({base_name, L"-",
                                     base::NumberToWString(attempt)});
    staged->dir = temp_dir.Append(name);
    if (::CreateDirectoryW(staged->dir.value().c_str(), &attributes)) {
      created = true;
    } else if (::GetLastError() != ERROR_ALREADY_EXISTS) {
      break;
    }
  }
  ::LocalFree(descriptor);
  if (!created) {
    // Fail closed: never fall back to executing the original path.
    // (A pre-created directory is never reused; it may carry an
    // attacker-chosen DACL.)
    staged->dir.clear();
    return false;
  }

  staged->exe = staged->dir.Append(FILE_PATH_LITERAL("mini_installer.exe"));
  base::File staged_file(staged->exe,
                         base::File::FLAG_CREATE | base::File::FLAG_WRITE);
  if (!staged_file.IsValid() || !staged_file.WriteAndCheck(0, bytes) ||
      !staged_file.Flush()) {
    return false;
  }
  staged_file.Close();
  return true;
}

}  // namespace

int ApplyUpdate(const base::FilePath& payload, const std::string& signature) {
  if (!IsAcceptablePayloadPath(payload)) {
    LogEvent(EVENTLOG_ERROR_TYPE,
             L"Payload path missing or not a local absolute path");
    return kBadArgs;
  }

  base::File file(payload, base::File::FLAG_OPEN | base::File::FLAG_READ |
                               base::File::FLAG_WIN_EXCLUSIVE_WRITE);
  if (!file.IsValid()) {
    LogEvent(EVENTLOG_ERROR_TYPE, L"Cannot open payload.");
    return kCannotOpenPayload;
  }

  const int64_t length = file.GetLength();
  if (length <= 0 || length > kMaxPayloadBytes) {
    LogEvent(EVENTLOG_ERROR_TYPE, L"Payload too large or unreadable.");
    return kCannotOpenPayload;
  }

  std::vector<uint8_t> bytes(static_cast<size_t>(length));
  if (!file.ReadAndCheck(0, base::span(bytes))) {
    LogEvent(EVENTLOG_ERROR_TYPE, L"Cannot read payload.");
    return kCannotOpenPayload;
  }

  if (!VerifyPayload(file.GetPlatformFile(), payload, bytes, signature)) {
    LogEvent(EVENTLOG_ERROR_TYPE,
             L"Payload failed verification; refusing to install.");
    return kVerificationFailed;
  }

  const base::FilePath browser_exe = InstalledChromeExe();
  base::FilePath helper_dir;
  const bool has_browser_exe = !browser_exe.empty();
  const bool has_helper_dir =
      base::PathService::Get(base::DIR_EXE, &helper_dir);
  const bool can_update =
      has_browser_exe && has_helper_dir &&
      installer::CanUpdateInstallation(
          browser_exe, helper_dir,
          base::Version(version_info::GetHeliumVersionNumber()),
          /*system_install=*/true);

  if (!can_update) {
    LogEvent(EVENTLOG_ERROR_TYPE,
             L"Installation no longer supports updates; refusing to install.");
    return kInstallFailed;
  }

  // Run the installer. The browser has exited, so this is a clean install
  // (new version dir + rename), no deferral. Execute the verified
  // in-memory bytes from a DACL-protected staging directory instead
  // of the original payload path (H-01a); `staged` deletes the copy
  // and directory on every exit path, including after WaitForExit.
  StagedUpdate staged;
  if (!StageVerifiedPayload(bytes, &staged)) {
    LogEvent(EVENTLOG_ERROR_TYPE,
             L"Cannot stage verified payload; refusing to install.");
    return kInstallLaunchFailed;
  }
  base::CommandLine command(staged.exe);
  command.AppendSwitch("system-level");
  command.AppendSwitch("do-not-launch-chrome");
  base::LaunchOptions options;
  options.start_hidden = true;
  base::Process installer = base::LaunchProcess(command, options);
  if (!installer.IsValid()) {
    LogEvent(EVENTLOG_ERROR_TYPE, L"Failed to launch installer.");
    return kInstallLaunchFailed;
  }

  int exit_code = -1;
  if (!installer.WaitForExit(&exit_code) || exit_code != 0) {
    LogEvent(EVENTLOG_ERROR_TYPE,
             base::StrCat({L"Installer reported failure, exit code ",
                           base::NumberToWString(exit_code)}));
    return kInstallFailed;
  }

  LogEvent(EVENTLOG_INFORMATION_TYPE, L"System update installed.");
  return kOk;
}

bool RelaunchBrowser() {
  const base::FilePath chrome_exe = InstalledChromeExe();
  if (chrome_exe.empty()) {
    return false;
  }
  const HRESULT hr = base::win::RunDeElevatedNoWait(chrome_exe.value(),
                                                    L"--restore-last-session");
  if (FAILED(hr)) {
    LogEvent(EVENTLOG_WARNING_TYPE, L"Relaunch via shell failed.");
    return false;
  }
  return true;
}

}  // namespace helium_updater
