#!/usr/bin/env python3
"""Apply the gogibeta fork overlay to a checkout of imputnet/helium.

Idempotent. Usage:
    python3 scripts/apply_fork_overlay.py [repo_root] [github_user]
    python3 scripts/apply_fork_overlay.py --gh-user gogibeta \
        [--strict-hardening] [--skip-hardening H-01a,M-04]

Tier 1 (mandatory, hard-fail on missing anchor):
  1. Remove the three password-manager-disable patches from
     patches/series, re-enabling Chromium's built-in password
     manager + autofill settings UI. Patch files stay in the tree
     so upstream syncs don't conflict; they are just not applied.
  2. Rewrite the settings-menu hunk of reorder-settings-menu.patch
     so it applies with the autofill menu item present (it assumed
     remove-autofill.patch had already deleted that item).
  3. Point kUpdateBaseUrl at the fork's GitHub Pages appcast host
     so auto-updates come from the fork, never official Helium.
  4. In the elevated update helper: when no Authenticode org is
     compiled in (unsigned fork builds), skip the Authenticode
     gate and require a valid Ed25519 signature. When an org IS
     configured, require trusted && org_matches && Ed25519
     (upstream accepted org match OR Ed25519, letting any
     org-signed binary bypass Ed25519 verification).

Tier 2 (security hardening, drift-resilient): hooks H-01a, H-01b,
M-01, M-02, M-03, M-04, L-01a. Each hook is isolated: if upstream
already fixed the issue it logs [SKIPPED -- already fixed
upstream]; if its anchor drifted it leaves the file(s) untouched,
logs the reason, and (unless --strict-hardening) does not block
the sync. Drifted hook IDs are written one per line to the file
named by env HARDENING_DRIFT_FILE when set. Zero new BUILD.gn
deps; added includes are std or //base only.

Fails loudly (exit 1) on any Tier 1 anchor change, so a sync can
never silently ship a build with the password manager still
disabled or updates pointing at official Helium. With
--strict-hardening, Tier 2 drift also exits 1.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import sys

REMOVE_PATCHES = [
    "helium/core/disable-password-manager.patch",
    "helium/settings/remove-autofill.patch",
    "helium/ui/remove-autofill-link-to-password-manager.patch",
]

UPSTREAM_UPDATE_URL = "https://updates.helium.computer/"
HELPERS_CC = "chromium/components/helium_services/helium_services_helpers.cc"
VERIFIER_CC = (
    "chromium/chrome/installer/helium_update_helper/payload_verifier.cc"
)
REORDER_PATCH = "patches/helium/settings/reorder-settings-menu.patch"

# --- Tier 1: reorder-settings-menu.patch settings-menu hunk -------
# Upstream hunk assumes remove-autofill.patch already deleted the
# autofill menu item, so its context jumps people -> privacy. With
# remove-autofill no longer applied the autofill item is present and
# the hunk fails. New hunk keeps the appearance insertion and adds
# the autofill block (exactly the lines remove-autofill.patch
# deletes) as context between the insertion and the privacy item.
REORDER_OLD_HUNK = """\
@@ -35,6 +35,13 @@ export function getHtml(this: SettingsMe
         <cr-ripple></cr-ripple>
       </a>
     `}
+    <a role="menuitem" id="appearance" href="/appearance"
+        ?hidden="${this.shouldHideMenuItem_(this.pageVisibility_?.appearance)}"
+        class="cr-nav-menu-item">
+      <cr-icon icon="settings:style"></cr-icon>
+      <span class="menu-label">$i18n{appearanceBehaviorPageTitle}</span>
+      <cr-ripple></cr-ripple>
+    </a>
     <a role="menuitem" id="privacy" href="/privacy"
         ?hidden="${this.shouldHideMenuItem_(this.pageVisibility_?.privacy)}"
         class="cr-nav-menu-item">
"""
REORDER_NEW_HUNK = """\
@@ -35,13 +35,20 @@ export function getHtml(this: SettingsMe
         <cr-ripple></cr-ripple>
       </a>
     `}
+    <a role="menuitem" id="appearance" href="/appearance"
+        ?hidden="${this.shouldHideMenuItem_(this.pageVisibility_?.appearance)}"
+        class="cr-nav-menu-item">
+      <cr-icon icon="settings:style"></cr-icon>
+      <span class="menu-label">$i18n{appearanceBehaviorPageTitle}</span>
+      <cr-ripple></cr-ripple>
+    </a>
     <a role="menuitem" id="autofill" href="/autofill"
         @click="${this.onAutofillClick_}" class="cr-nav-menu-item" ?hidden="${
             this.shouldHideMenuItem_(this.pageVisibility_?.yourSavedInfo)}">
       <cr-icon icon="settings:password-manager"></cr-icon>
       <span class="menu-label">$i18n{autofillPageTitle}</span>
       <cr-ripple></cr-ripple>
     </a>
     <a role="menuitem" id="privacy" href="/privacy"
         ?hidden="${this.shouldHideMenuItem_(this.pageVisibility_?.privacy)}"
         class="cr-nav-menu-item">
"""

# --- Tier 1: payload verifier -------------------------------------
VERIFIER_UPSTREAM_BODY = """\
  auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());
  if (!trusted) {
    return false;
  }

  // Either O= must match expectations, or the EdDSA signature check must pass.
  // This is to allow rotating either component (similarly to Sparkle on Mac).
  return org_matches || VerifyEdDSA(bytes, signature_b64);
"""
# Body left by the previous Tier-1-only overlay (org-empty early
# return above it, upstream OR logic below it).
VERIFIER_TIER1_OLD_TAIL = """\
  auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());
  if (!trusted) {
    return false;
  }

  // Either O= must match expectations, or the EdDSA signature check must pass.
  // This is to allow rotating either component (similarly to Sparkle on Mac).
  return org_matches || VerifyEdDSA(bytes, signature_b64);
"""
VERIFIER_STRICT_TAIL = """\
  auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());

  // Fork overlay: require BOTH a trusted Authenticode signature from
  // the expected organization AND a valid EdDSA signature. Upstream
  // accepted either one, letting any org-signed binary bypass the
  // Ed25519 check entirely.
  return trusted && org_matches && VerifyEdDSA(bytes, signature_b64);
"""
VERIFIER_ORG_EMPTY_GATE = """\
  // Fork overlay: no Authenticode org configured (unsigned fork
  // builds) -> skip the Authenticode gate entirely and require a
  // valid EdDSA signature. Ed25519 verification stays strict.
  if (HELIUM_AUTHENTICODE_ORG[0] == L'\\0') {
    return VerifyEdDSA(bytes, signature_b64);
  }

"""


def fail(msg: str) -> None:
    print(f"apply_fork_overlay: ERROR: {msg}", file=sys.stderr)
    raise SystemExit(1)


# ------------------------------------------------------------------
# Tier 1
# ------------------------------------------------------------------

def tier1_series(root: pathlib.Path) -> None:
    series_path = root / "patches" / "series"
    if not series_path.is_file():
        fail(f"missing {series_path}")
    lines = series_path.read_text(encoding="utf-8").splitlines()
    kept = []
    removed = []
    for line in lines:
        if line.strip() in REMOVE_PATCHES:
            removed.append(line.strip())
        else:
            kept.append(line)
    missing = [p for p in REMOVE_PATCHES if p not in removed]
    already = [p for p in REMOVE_PATCHES if p in removed]
    if missing and already:
        fail(f"partial state: removed={already} missing={missing}; "
             "upstream may have renamed a patch")
    if missing and not already:
        # Idempotent re-run is fine only if a previous run did it;
        # distinguish by checking the other overlay markers below.
        print("apply_fork_overlay: series already clean (idempotent re-run?)")
    series_path.write_text("\n".join(kept) + "\n", encoding="utf-8")
    print(f"apply_fork_overlay: removed from series: {removed}")

    # Verification scan: no *applied* patch may re-introduce the
    # password-manager kill switch.
    for entry in kept:
        entry = entry.strip()
        if not entry or entry.startswith("#"):
            continue
        patch_file = root / "patches" / entry
        if not patch_file.is_file():
            continue
        text = patch_file.read_text(encoding="utf-8", errors="replace")
        if "DisabledPasswordManagerPolicyHandler" in text:
            fail(f"applied patch {entry} re-introduces "
                 "DisabledPasswordManagerPolicyHandler")


def tier1_reorder_patch(root: pathlib.Path) -> None:
    patch_path = root / REORDER_PATCH
    if not patch_path.is_file():
        fail(f"missing {patch_path}")
    text = patch_path.read_text(encoding="utf-8")
    if REORDER_NEW_HUNK in text:
        print("apply_fork_overlay: reorder-settings-menu.patch already "
              "has autofill context (already-fixed)")
    elif REORDER_OLD_HUNK in text:
        patch_path.write_text(
            text.replace(REORDER_OLD_HUNK, REORDER_NEW_HUNK, 1),
            encoding="utf-8")
        print("apply_fork_overlay: reorder-settings-menu.patch hunk "
              "rewritten for autofill-present tree")
    else:
        fail("reorder-settings-menu.patch settings-menu hunk not found "
             "in either form; upstream changed it")


def tier1_update_url(root: pathlib.Path, gh_user: str) -> None:
    fork_update_url = f"https://{gh_user}.github.io/helium-windows/"
    helpers = root / HELPERS_CC
    if not helpers.is_file():
        fail(f"missing {helpers}")
    text = helpers.read_text(encoding="utf-8")
    if fork_update_url in text:
        print("apply_fork_overlay: kUpdateBaseUrl already fork URL")
    elif UPSTREAM_UPDATE_URL in text:
        helpers.write_text(
            text.replace(UPSTREAM_UPDATE_URL, fork_update_url),
            encoding="utf-8")
        print(f"apply_fork_overlay: kUpdateBaseUrl -> {fork_update_url}")
    else:
        fail("kUpdateBaseUrl upstream URL not found; upstream changed it")


def tier1_verifier(root: pathlib.Path) -> None:
    verifier = root / VERIFIER_CC
    if not verifier.is_file():
        fail(f"missing {verifier}")
    text = verifier.read_text(encoding="utf-8")
    has_gate = "HELIUM_AUTHENTICODE_ORG[0]" in text
    has_strict = "trusted && org_matches && VerifyEdDSA" in text
    if has_gate and has_strict:
        print("apply_fork_overlay: payload verifier already patched "
              "(Ed25519-strict, AND logic)")
        return
    if has_gate and VERIFIER_TIER1_OLD_TAIL in text:
        # Upgrade a tree patched by the previous Tier-1-only overlay:
        # keep the org-empty gate, close the OR bypass below it.
        verifier.write_text(
            text.replace(VERIFIER_TIER1_OLD_TAIL, VERIFIER_STRICT_TAIL, 1),
            encoding="utf-8")
        print("apply_fork_overlay: payload verifier upgraded "
              "(OR bypass closed: trusted && org && Ed25519)")
        return
    if not has_gate and VERIFIER_UPSTREAM_BODY in text:
        verifier.write_text(
            text.replace(VERIFIER_UPSTREAM_BODY,
                         VERIFIER_ORG_EMPTY_GATE + VERIFIER_STRICT_TAIL, 1),
            encoding="utf-8")
        print("apply_fork_overlay: payload verifier patched "
              "(Ed25519-strict when no Authenticode org; "
              "trusted && org && Ed25519 otherwise)")
        return
    fail("VerifyPayload body not found in any known form; "
         "upstream changed it")


# ------------------------------------------------------------------
# Tier 2 framework
# ------------------------------------------------------------------

class Drift(Exception):
    """Anchor drift: leave the hook's files untouched, log, move on."""


def read_file(root: pathlib.Path, rel: str) -> str:
    path = root / rel
    if not path.is_file():
        raise Drift(f"missing file {rel}")
    return path.read_text(encoding="utf-8")


def write_files(root: pathlib.Path, changes: dict[str, str]) -> None:
    for rel, text in changes.items():
        (root / rel).write_text(text, encoding="utf-8")


def replace_once(text: str, old: str, new: str, what: str) -> str:
    count = text.count(old)
    if count != 1:
        raise Drift(f"anchor for {what} found {count} times (expected 1)")
    return text.replace(old, new, 1)


def function_section(text: str, start_marker: str,
                     end_marker: str | None = None) -> str:
    start = text.find(start_marker)
    if start < 0:
        raise Drift(f"function anchor {start_marker!r} not found")
    if end_marker:
        end = text.find(end_marker, start)
        if end < 0:
            raise Drift(f"end anchor {end_marker!r} not found")
        return text[start:end]
    return text[start:]


EXTENSION_ID_HELPER = """\
// Fork overlay: standard Chromium extension IDs are 32 lowercase
// characters in [a-p] (same rule as crx_file::id_util::IdIsValid,
// duplicated here to avoid a new BUILD.gn dependency). Anything
// else must never reach a filesystem path or glob pattern.
bool IsValidExtensionId(std::string_view id) {
  if (id.size() != 32) {
    return false;
  }
  for (char c : id) {
    if (c < 'a' || c > 'p') {
      return false;
    }
  }
  return true;
}

"""


# --- H-01a: DACL-protected staging in the elevated helper ---------
UPDATE_INSTALLER_CC = (
    "chromium/chrome/installer/helium_update_helper/update_installer.cc"
)
H01A_HELPER = """\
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

int ApplyUpdate"""


def hook_h01a(root: pathlib.Path) -> tuple[str, str]:
    text = read_file(root, UPDATE_INSTALLER_CC)
    if "StageVerifiedPayload" in text or \
            "ConvertStringSecurityDescriptor" in text:
        return "skipped", "already fixed (staging present)"
    if "base::CommandLine command(payload)" not in text:
        return "skipped", ("already fixed upstream (payload no longer "
                           "launched directly)")
    text = replace_once(
        text, "#include <windows.h>\n",
        "#include <windows.h>\n\n#include <sddl.h>\n", "sddl.h include")
    text = replace_once(
        text, '#include "base/files/file.h"\n',
        '#include "base/files/file.h"\n#include "base/files/file_util.h"\n',
        "file_util.h include")
    text = replace_once(
        text, "}  // namespace\n\nint ApplyUpdate", H01A_HELPER,
        "staging helper insertion point")
    text = replace_once(
        text,
        """\
  // Run the installer. The browser has exited, so this is a clean install
  // (new version dir + rename), no deferral.
  base::CommandLine command(payload);
""",
        """\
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
""",
        "installer launch")
    write_files(root, {UPDATE_INSTALLER_CC: text})
    return "applied", "verified bytes staged in SYSTEM/Admin-only dir"


# --- H-01b + M-01: winsparkle_glue.cc -----------------------------
WINSPARKLE_GLUE_CC = "chromium/chrome/browser/win/winsparkle_glue.cc"


def hook_h01b(root: pathlib.Path) -> tuple[str, str]:
    text = read_file(root, WINSPARKLE_GLUE_CC)
    if 'L"--payload=\\""' not in text:
        return "skipped", "already fixed upstream (no raw quote concat)"
    if '#include "base/command_line.h"' not in text or \
            '#include "base/strings/string_number_conversions.h"' not in text:
        raise Drift("base/command_line.h or string_number_conversions.h "
                    "include missing")
    text = replace_once(
        text,
        """\
  const std::wstring params = L"--payload=\\"" + PendingSystemPayload() +
                              L"\\" --signature=\\"" + PendingSystemSignature() +
                              L"\\" --wait-pid=" +
                              base::NumberToWString(::GetCurrentProcessId());
""",
        """\
  // Fork overlay (H-01b): build the helper arguments with
  // base::CommandLine so payload/signature values are quoted and
  // escaped correctly instead of raw string concatenation.
  base::CommandLine helper_args(base::CommandLine::NO_PROGRAM);
  helper_args.AppendSwitchPath("payload",
                               base::FilePath(PendingSystemPayload()));
  helper_args.AppendSwitchNative(L"signature", PendingSystemSignature());
  helper_args.AppendSwitchASCII(
      "wait-pid", base::NumberToString(
          static_cast<int64_t>(::GetCurrentProcessId())));
  const std::wstring params = helper_args.GetArgumentsString();
""",
        "helper params construction")
    write_files(root, {WINSPARKLE_GLUE_CC: text})
    return "applied", "helper args via base::CommandLine"


def hook_m01(root: pathlib.Path) -> tuple[str, str]:
    text = read_file(root, WINSPARKLE_GLUE_CC)
    if "EscapeForHTML" in text:
        return "skipped", "already fixed upstream (EscapeForHTML present)"
    if '#include "base/strings/escape.h"' not in text:
        text = replace_once(
            text,
            '#include "base/strings/string_number_conversions.h"\n',
            '#include "base/strings/escape.h"\n'
            '#include "base/strings/string_number_conversions.h"\n',
            "escape.h include")
    text = replace_once(
        text,
        """\
    PostStatus(VersionUpdater::FAILED, /*progress=*/0,
               base::UTF8ToUTF16(message));
""",
        """\
    PostStatus(VersionUpdater::FAILED, /*progress=*/0,
               base::EscapeForHTML(base::UTF8ToUTF16(message)));
""",
        "OnUpdateError PostStatus")
    write_files(root, {WINSPARKLE_GLUE_CC: text})
    return "applied", "WinSparkle error text HTML-escaped"


# --- M-02: extension_id validation in the importer ----------------
CHROME_IMPORTER_UTILS_CC = "chromium/chrome/common/importer/chrome_importer_utils.cc"
EXTENSIONS_IMPORT_HELPERS_CC = (
    "chromium/chrome/browser/importer/extensions_import_helpers.cc"
)


def _m02_importer_utils(text: str) -> str | None:
    if "IsValidExtensionId" in text or "IdIsValid" in text:
        return None
    text = replace_once(
        text, "#include <optional>\n",
        "#include <optional>\n#include <string_view>\n",
        "string_view include (importer utils)")
    text = replace_once(
        text, "namespace {\n#if BUILDFLAG(ENABLE_EXTENSIONS)\n",
        "namespace {\n#if BUILDFLAG(ENABLE_EXTENSIONS)\n\n"
        + EXTENSION_ID_HELPER,
        "helper insertion point (importer utils)")
    text = replace_once(
        text,
        """\
  for (const auto [key, value] : extensions_list) {
    if (!value.is_dict()) {
""",
        """\
  for (const auto [key, value] : extensions_list) {
    if (!IsValidExtensionId(key)) {
      continue;
    }
    if (!value.is_dict()) {
""",
        "extensions_list loop")
    return text


def _m02_import_helpers(text: str) -> str | None:
    if "IsValidExtensionId" in text or "IdIsValid" in text:
        return None
    text = replace_once(
        text, "#include <optional>\n",
        "#include <optional>\n#include <string_view>\n",
        "string_view include (import helpers)")
    text = replace_once(
        text,
        """\
InstallExtensionFnForTesting* g_extension_installer_for_testing = nullptr;

}
""",
        """\
InstallExtensionFnForTesting* g_extension_installer_for_testing = nullptr;

"""
        + EXTENSION_ID_HELPER
        + """\
}
""",
        "helper insertion point (import helpers)")
    text = replace_once(
        text,
        """\
bool ImportLocalExtensionSettings(const std::string& extension_id,
                                  const base::FilePath& source_profile,
                                  const base::FilePath& target_profile) {
  auto source_store_factory =
""",
        """\
bool ImportLocalExtensionSettings(const std::string& extension_id,
                                  const base::FilePath& source_profile,
                                  const base::FilePath& target_profile) {
  if (!IsValidExtensionId(extension_id)) {
    return false;
  }
  auto source_store_factory =
""",
        "ImportLocalExtensionSettings head")
    text = replace_once(
        text,
        """\
bool ImportIndexedDBExtensionSettings(const std::string& extension_id,
                                      const base::FilePath& source_profile,
                                      const base::FilePath& target_profile) {
  constexpr char kIndexedDBDir[] = "IndexedDB";
""",
        """\
bool ImportIndexedDBExtensionSettings(const std::string& extension_id,
                                      const base::FilePath& source_profile,
                                      const base::FilePath& target_profile) {
  if (!IsValidExtensionId(extension_id)) {
    return false;
  }
  constexpr char kIndexedDBDir[] = "IndexedDB";
""",
        "ImportIndexedDBExtensionSettings head")
    return text


def hook_m02(root: pathlib.Path) -> tuple[str, str]:
    changes: dict[str, str] = {}
    new = _m02_importer_utils(read_file(root, CHROME_IMPORTER_UTILS_CC))
    if new is not None:
        changes[CHROME_IMPORTER_UTILS_CC] = new
    new = _m02_import_helpers(read_file(root, EXTENSIONS_IMPORT_HELPERS_CC))
    if new is not None:
        changes[EXTENSIONS_IMPORT_HELPERS_CC] = new
    if not changes:
        return "skipped", "already fixed upstream in both files"
    write_files(root, changes)
    return "applied", f"extension_id validated in {sorted(changes)}"


# --- M-03: HTTPS enforcement --------------------------------------
AUTOPUSH_DRIVER_CC = "chromium/chrome/browser/gcm/autopush_driver.cc"


def _m03_helpers(text: str) -> str | None:
    section = function_section(text, "GURL GetBrowserUpdateURL",
                               "\nconstexpr char kComponentServerUrl")
    if "GetValidUserOverridenURL" in section:
        return None
    return replace_once(
        text,
        """\
  const auto* command_line = base::CommandLine::ForCurrentProcess();
  std::string baseUrl(kUpdateBaseUrl);
  if (command_line->HasSwitch(helium::kUpdateServerUrlCommandLine)) {
    baseUrl =
        command_line->GetSwitchValueASCII(helium::kUpdateServerUrlCommandLine);
  }
  return GURL(baseUrl).Resolve(kUpdatePath);
""",
        """\
  const auto* command_line = base::CommandLine::ForCurrentProcess();
  std::string baseUrl(kUpdateBaseUrl);
  if (command_line->HasSwitch(helium::kUpdateServerUrlCommandLine)) {
    // Fork overlay (M-03): only accept a valid HTTPS (or localhost)
    // override; anything else falls back to the built-in feed URL.
    if (auto custom_url = GetValidUserOverridenURL(
            command_line->GetSwitchValueASCII(
                helium::kUpdateServerUrlCommandLine))) {
      return custom_url->Resolve(kUpdatePath);
    }
  }
  return GURL(baseUrl).Resolve(kUpdatePath);
""",
        "GetBrowserUpdateURL override handling")


def _m03_autopush(text: str) -> str | None:
    section = function_section(text, "void AutopushDriver::HandleRegister",
                               "void AutopushDriver::HandleUnregister")
    if 'SchemeIs("https")' in section or "SchemeIs(url::kHttpsScheme)" in section:
        return None
    return replace_once(
        text,
        """\
  const std::string* endpoint = message.FindString("pushEndpoint");
  if (message.FindInt("status") != 200 || !endpoint ||
      !GURL(*endpoint).is_valid()) {
""",
        """\
  const std::string* endpoint = message.FindString("pushEndpoint");
  const GURL endpoint_url = endpoint ? GURL(*endpoint) : GURL();
  if (message.FindInt("status") != 200 || !endpoint_url.is_valid() ||
      !endpoint_url.SchemeIs("https")) {
""",
        "HandleRegister endpoint validation")


def hook_m03(root: pathlib.Path) -> tuple[str, str]:
    changes: dict[str, str] = {}
    new = _m03_helpers(read_file(root, HELPERS_CC))
    if new is not None:
        changes[HELPERS_CC] = new
    new = _m03_autopush(read_file(root, AUTOPUSH_DRIVER_CC))
    if new is not None:
        changes[AUTOPUSH_DRIVER_CC] = new
    if not changes:
        return "skipped", "already fixed upstream in both files"
    write_files(root, changes)
    return "applied", f"HTTPS enforced in {sorted(changes)}"


# --- M-04: WebUI IPC guards + onboarding pref denylist ------------
ONBOARDING_HANDLER_CC = (
    "chromium/chrome/browser/ui/webui/onboarding/onboarding_handler.cc"
)
SERVICES_SCHEMA_HANDLER_CC = (
    "chromium/chrome/browser/ui/webui/settings/services_schema_handler.cc"
)
CRASH_REPORTING_HANDLER_CC = (
    "chromium/chrome/browser/ui/webui/settings/"
    "helium_crash_reporting_handler.cc"
)
CHECK_CALLBACK_1 = """\
  CHECK_EQ(1U, args.size());
  const auto& callback_id = args[0].GetString();
"""
GUARD_CALLBACK_1 = """\
  if (args.size() != 1U || !args[0].is_string()) {
    return;
  }
  const auto& callback_id = args[0].GetString();
"""


def _m04_onboarding(text: str) -> str | None:
    if "restricted preference" in text and \
            not re.search(r"CHECK_EQ\([^)]*args\.size\(\)", text):
        return None
    if not re.search(r"CHECK_EQ\([^)]*args\.size\(\)", text) and \
            "kHeliumServicesOrigin" in text:
        return None  # fixed upstream in some other form
    text = replace_once(
        text,
        '#include "chrome/browser/ui/webui/onboarding/onboarding_handler.h"\n',
        '#include "chrome/browser/ui/webui/onboarding/onboarding_handler.h"\n'
        "\n#include <string_view>\n",
        "string_view include (onboarding)")
    text = replace_once(
        text, "OnboardingMessageHandler::OnboardingMessageHandler(",
        "namespace {\n\n" + EXTENSION_ID_HELPER + "}  // namespace\n\n"
        "OnboardingMessageHandler::OnboardingMessageHandler(",
        "helper insertion point (onboarding)")
    # HandleGetExtensions / HandleGetPreferences / HandleGetProfileName
    # share this exact shape; all three get the same guard.
    count = text.count(CHECK_CALLBACK_1)
    if count != 3:
        raise Drift(f"onboarding callback CHECK anchor found {count} "
                    "times (expected 3)")
    text = text.replace(CHECK_CALLBACK_1, GUARD_CALLBACK_1)
    text = replace_once(
        text,
        """\
  CHECK_EQ(2U, args.size());
  const auto& callback_id = args[0].GetString();
  const auto& extension_id = args[1].GetString();
""",
        """\
  if (args.size() != 2U || !args[0].is_string() ||
      !args[1].is_string()) {
    return;
  }
  const auto& callback_id = args[0].GetString();
  const auto& extension_id = args[1].GetString();
  if (!IsValidExtensionId(extension_id)) {
    return RejectJavascriptCallback(callback_id, "invalid extension id");
  }
""",
        "HandleInstallExtension head")
    text = replace_once(
        text,
        """\
  CHECK_EQ(1U, args.size());
  std::u16string new_name = base::UTF8ToUTF16(args[0].GetString());
""",
        """\
  if (args.size() != 1U || !args[0].is_string()) {
    return;
  }
  std::u16string new_name = base::UTF8ToUTF16(args[0].GetString());
""",
        "HandleSetProfileName head")
    text = replace_once(
        text,
        """\
  const auto& callback_id = args[0].GetString();
  if (args.size() != 3) {
""",
        """\
  if (!args[0].is_string()) {
    return;
  }
  const auto& callback_id = args[0].GetString();
  if (args.size() != 3) {
""",
        "HandleSetPreference callback check")
    text = replace_once(
        text,
        """\
  const auto& pref_name = prefs::kHeliumPrefPrefix + args[1].GetString();
  auto* pref = pref_service_->FindPreference(pref_name);
""",
        """\
  const auto& pref_name = prefs::kHeliumPrefPrefix + args[1].GetString();
  // Fork overlay (M-04): onboarding must not rewrite the
  // server-endpoint override prefs. Denylist (not allowlist) so
  // future upstream onboarding toggles keep working.
  if (pref_name == prefs::kHeliumServicesOrigin ||
      pref_name == prefs::kHeliumPushServer) {
    return RejectJavascriptCallback(callback_id, "restricted preference");
  }
  auto* pref = pref_service_->FindPreference(pref_name);
""",
        "HandleSetPreference pref denylist")
    return text


def _m04_schema(text: str) -> str | None:
    if not re.search(r"CHECK_EQ\([^)]*args\.size\(\)", text):
        return None
    text = replace_once(text, CHECK_CALLBACK_1, GUARD_CALLBACK_1,
                        "HandleChangelogRequest head")
    text = replace_once(
        text,
        """\
  CHECK_EQ(1U, args.size());
  bool ignore_alerts = args[0].GetBool();
""",
        """\
  if (args.size() != 1U || !args[0].is_bool()) {
    return;
  }
  bool ignore_alerts = args[0].GetBool();
""",
        "HandleChangelogAcknowledgment head")
    return text


def _m04_crash(text: str) -> str | None:
    if not re.search(r"CHECK_EQ\([^)]*args\.size\(\)", text):
        return None
    text = replace_once(
        text,
        """\
  CHECK_EQ(args.size(), 1u);
  ResolveJavascriptCallback(args[0], CreateState());
""",
        """\
  if (args.size() != 1u || !args[0].is_string()) {
    return;
  }
  ResolveJavascriptCallback(args[0], CreateState());
""",
        "HandleGetState head")
    text = replace_once(
        text,
        """\
  CHECK_EQ(args.size(), 1u);

  const int mode = args[0].GetInt();
""",
        """\
  if (args.size() != 1u || !args[0].is_int()) {
    return;
  }

  const int mode = args[0].GetInt();
""",
        "HandleSetMode head")
    return text


def hook_m04(root: pathlib.Path) -> tuple[str, str]:
    changes: dict[str, str] = {}
    for rel, fn in ((ONBOARDING_HANDLER_CC, _m04_onboarding),
                    (SERVICES_SCHEMA_HANDLER_CC, _m04_schema),
                    (CRASH_REPORTING_HANDLER_CC, _m04_crash)):
        new = fn(read_file(root, rel))
        if new is not None:
            changes[rel] = new
    if not changes:
        return "skipped", "already fixed upstream in all three files"
    write_files(root, changes)
    return "applied", f"WebUI IPC guards in {sorted(changes)}"


# --- L-01a: safe tar extraction -----------------------------------
NAME_SUBSTITUTION_PY = "utils/name_substitution.py"


def hook_l01a(root: pathlib.Path) -> tuple[str, str]:
    text = read_file(root, NAME_SUBSTITUTION_PY)
    if "filter='fully_trusted'" not in text and \
            'filter="fully_trusted"' not in text:
        return "skipped", "already fixed upstream (no fully_trusted)"
    text = replace_once(text, "filter='fully_trusted'", "filter='data'",
                        "tar extractall filter")
    write_files(root, {NAME_SUBSTITUTION_PY: text})
    return "applied", "tar extractall filter='data'"


HOOKS = [
    ("H-01a", hook_h01a),
    ("H-01b", hook_h01b),
    ("M-01", hook_m01),
    ("M-02", hook_m02),
    ("M-03", hook_m03),
    ("M-04", hook_m04),
    ("L-01a", hook_l01a),
]


def run_tier2(root: pathlib.Path, skip: set[str],
              strict: bool) -> int:
    applied: list[str] = []
    skipped: list[str] = []
    drifted: list[str] = []
    canonical = {hook_id.upper(): hook_id for hook_id, _ in HOOKS}
    unknown_ids = sorted(s for s in skip if s.upper() not in canonical)
    skip = {canonical[s.upper()] for s in skip if s.upper() in canonical}
    for unknown in unknown_ids:
        print(f"apply_fork_overlay: WARNING: unknown --skip-hardening "
              f"ID {unknown!r} ignored")
    for hook_id, hook in HOOKS:
        if hook_id in skip:
            skipped.append(hook_id)
            print(f"apply_fork_overlay: [{hook_id}] SKIPPED -- "
                  "disabled via --skip-hardening")
            continue
        try:
            status, detail = hook(root)
        except Drift as exc:
            drifted.append(hook_id)
            print(f"apply_fork_overlay: [{hook_id}] DRIFTED -- {exc}; "
                  "file(s) left untouched")
            continue
        except Exception as exc:  # per-hook isolation, never block sync
            drifted.append(hook_id)
            print(f"apply_fork_overlay: [{hook_id}] DRIFTED -- "
                  f"unexpected {type(exc).__name__}: {exc}; "
                  "file(s) left untouched")
            continue
        if status == "applied":
            applied.append(hook_id)
            print(f"apply_fork_overlay: [{hook_id}] applied -- {detail}")
        else:
            skipped.append(hook_id)
            print(f"apply_fork_overlay: [{hook_id}] SKIPPED -- {detail}")

    print(f"apply_fork_overlay: hardening summary: "
          f"applied={applied} skipped={skipped} drifted={drifted}")
    drift_file = os.environ.get("HARDENING_DRIFT_FILE")
    if drift_file:
        pathlib.Path(drift_file).write_text(
            "".join(f"{hook_id}\n" for hook_id in drifted),
            encoding="utf-8")
        print(f"apply_fork_overlay: drifted IDs written to {drift_file}")
    if drifted and strict:
        print(f"apply_fork_overlay: ERROR: --strict-hardening and "
              f"drifted hooks {drifted}", file=sys.stderr)
        return 1
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Apply the fork overlay to a helium checkout.")
    parser.add_argument("root", nargs="?", default=".",
                        help="repo root (default: current directory)")
    parser.add_argument("gh_user_pos", nargs="?", default=None,
                        help="GitHub user (positional, legacy)")
    parser.add_argument("--gh-user", default=None,
                        help="GitHub user (overrides positional)")
    parser.add_argument("--strict-hardening", action="store_true",
                        help="exit 1 if any Tier 2 hook drifts")
    parser.add_argument("--skip-hardening", action="append", default=[],
                        metavar="ID,ID",
                        help="comma-separated Tier 2 hook IDs to skip; "
                             "may be repeated")
    args = parser.parse_args()

    root = pathlib.Path(args.root).resolve()
    gh_user = args.gh_user or args.gh_user_pos or "gogibeta"
    skip = {part.strip().upper()
            for chunk in args.skip_hardening
            for part in chunk.split(",") if part.strip()}

    tier1_series(root)
    tier1_reorder_patch(root)
    tier1_update_url(root, gh_user)
    tier1_verifier(root)

    rc = run_tier2(root, skip, args.strict_hardening)
    if rc == 0:
        print("apply_fork_overlay: OK")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
