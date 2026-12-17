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
M-01, M-02, M-03, M-04, L-01a, plus spec__2 extras P-01 (Memory
Saver kAggressive default), R-01 (Rust opt-out read-only guard)
and O-01 (Helium Orbit component extension in every profile,
assets copied from orbit-assets/ next to this script). Each hook is isolated: if upstream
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
import json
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
# Broken form shipped before run 49979329682: plain `if` on a string
# literal makes the Authenticode branch unreachable when the org is
# empty -> clang -Werror,-Wunreachable-code at VerifyAuthenticode.
# Kept only so tier1_verifier can recognise and upgrade such trees.
VERIFIER_ORG_EMPTY_GATE = """\
  // Fork overlay: no Authenticode org configured (unsigned fork
  // builds) -> skip the Authenticode gate entirely and require a
  // valid EdDSA signature. Ed25519 verification stays strict.
  if (HELIUM_AUTHENTICODE_ORG[0] == L'\\0') {
    return VerifyEdDSA(bytes, signature_b64);
  }

"""
# if constexpr discards the dead branch at compile time, so both the
# empty-org (unsigned fork) and org-configured builds are warning-free.
VERIFIER_NEW_BODY = """\
  // Fork overlay: no Authenticode org configured (unsigned fork
  // builds) -> skip the Authenticode gate entirely and require a
  // valid EdDSA signature. Ed25519 verification stays strict.
  // if constexpr: HELIUM_AUTHENTICODE_ORG is a string literal, so a
  // plain if makes the Authenticode branch unreachable when the org
  // is empty and -Werror,-Wunreachable-code kills the build
  // (run 49979329682 build-3, payload_verifier.cc:115).
  if constexpr (HELIUM_AUTHENTICODE_ORG[0] == L'\\0') {
    return VerifyEdDSA(bytes, signature_b64);
  } else {
    auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());

    // Fork overlay: require BOTH a trusted Authenticode signature from
    // the expected organization AND a valid EdDSA signature. Upstream
    // accepted either one, letting any org-signed binary bypass the
    // Ed25519 check entirely.
    return trusted && org_matches && VerifyEdDSA(bytes, signature_b64);
  }
"""
# With an empty org, if constexpr discards the only VerifyAuthenticode
# call site; [[maybe_unused]] keeps -Wunused-function quiet. Harmless
# when an org is configured and the function is used.
VERIFIER_AUTHENTICODE_DECL = "std::pair<bool, bool> VerifyAuthenticode(HANDLE file,"
VERIFIER_AUTHENTICODE_DECL_MAYBE_UNUSED = (
    "[[maybe_unused]] std::pair<bool, bool> "
    "VerifyAuthenticode(HANDLE file,")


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
    changed = False
    if VERIFIER_AUTHENTICODE_DECL_MAYBE_UNUSED not in text:
        if VERIFIER_AUTHENTICODE_DECL not in text:
            fail("VerifyAuthenticode declaration not found; "
                 "upstream changed it")
        text = text.replace(VERIFIER_AUTHENTICODE_DECL,
                            VERIFIER_AUTHENTICODE_DECL_MAYBE_UNUSED, 1)
        changed = True
    has_gate = "HELIUM_AUTHENTICODE_ORG[0]" in text
    has_strict = "trusted && org_matches && VerifyEdDSA" in text
    has_constexpr = "if constexpr (HELIUM_AUTHENTICODE_ORG[0]" in text
    if has_constexpr and has_strict:
        if changed:
            verifier.write_text(text, encoding="utf-8")
            print("apply_fork_overlay: payload verifier "
                  "[[maybe_unused]] added to VerifyAuthenticode")
        else:
            print("apply_fork_overlay: payload verifier already patched "
                  "(if constexpr gate, Ed25519-strict, AND logic)")
        return
    if has_gate and (VERIFIER_ORG_EMPTY_GATE + VERIFIER_STRICT_TAIL) in text:
        # Upgrade the broken plain-if form (unreachable-code error
        # when the org is empty) to the if constexpr form.
        verifier.write_text(
            text.replace(VERIFIER_ORG_EMPTY_GATE + VERIFIER_STRICT_TAIL,
                         VERIFIER_NEW_BODY, 1),
            encoding="utf-8")
        print("apply_fork_overlay: payload verifier upgraded "
              "(plain-if gate -> if constexpr, AND logic kept)")
        return
    if has_gate and (VERIFIER_ORG_EMPTY_GATE + VERIFIER_TIER1_OLD_TAIL) in text:
        # Upgrade a tree patched by the previous Tier-1-only overlay:
        # close the OR bypass and use the if constexpr gate.
        verifier.write_text(
            text.replace(VERIFIER_ORG_EMPTY_GATE + VERIFIER_TIER1_OLD_TAIL,
                         VERIFIER_NEW_BODY, 1),
            encoding="utf-8")
        print("apply_fork_overlay: payload verifier upgraded "
              "(OR bypass closed, if constexpr gate)")
        return
    if not has_gate and VERIFIER_UPSTREAM_BODY in text:
        verifier.write_text(
            text.replace(VERIFIER_UPSTREAM_BODY, VERIFIER_NEW_BODY, 1),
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
  helper_args.AppendSwitchNative("signature", PendingSystemSignature());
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


# --- P-01: Memory Saver aggressiveness kMedium -> kAggressive -----
MEMORY_SAVING_PATCH = "patches/helium/core/memory-saving-by-default.patch"
P01_OLD_PATCH = """\
--- a/components/performance_manager/user_tuning/prefs.cc
+++ b/components/performance_manager/user_tuning/prefs.cc
@@ -32,7 +32,7 @@ void RegisterLocalStatePrefs(PrefRegistr
       kMemorySaverModeTimeBeforeDiscardInMinutes,
       kDefaultMemorySaverModeTimeBeforeDiscardInMinutes);
   registry->RegisterIntegerPref(
-      kMemorySaverModeState, static_cast<int>(MemorySaverModeState::kDisabled));
+      kMemorySaverModeState, static_cast<int>(MemorySaverModeState::kEnabled));
   registry->RegisterIntegerPref(
       kMemorySaverModeAggressiveness,
       static_cast<int>(MemorySaverModeAggressiveness::kMedium));
"""
# Same hunk counts (7,7) as upstream, but the context window is
# shifted two lines down: converting the kMedium context line to
# -/+ in place would leave zero trailing context, which GNU patch
# treats as an end-of-file hunk (needs --fuzz=3; the build applies
# with default fuzz and dry-runs with --fuzz=0). The two trailing
# context lines are the next pref registration in prefs.cc.
P01_NEW_PATCH = """\
--- a/components/performance_manager/user_tuning/prefs.cc
+++ b/components/performance_manager/user_tuning/prefs.cc
@@ -34,7 +34,7 @@ void RegisterLocalStatePrefs(PrefRegistr
   registry->RegisterIntegerPref(
-      kMemorySaverModeState, static_cast<int>(MemorySaverModeState::kDisabled));
+      kMemorySaverModeState, static_cast<int>(MemorySaverModeState::kEnabled));
   registry->RegisterIntegerPref(
       kMemorySaverModeAggressiveness,
-      static_cast<int>(MemorySaverModeAggressiveness::kMedium));
+      static_cast<int>(MemorySaverModeAggressiveness::kAggressive));
   registry->RegisterIntegerPref(
       kBatterySaverModeState,
"""


def hook_p01(root: pathlib.Path) -> tuple[str, str]:
    text = read_file(root, MEMORY_SAVING_PATCH)
    if text == P01_NEW_PATCH:
        return "skipped", "already aggressive (fork patch in place)"
    if "kAggressive" in text:
        return "skipped", "already fixed upstream (kAggressive present)"
    if text != P01_OLD_PATCH:
        raise Drift("memory-saving-by-default.patch differs from the "
                    "known upstream form; re-check the kMedium line")
    write_files(root, {MEMORY_SAVING_PATCH: P01_NEW_PATCH})
    return "applied", "Memory Saver default aggressiveness kAggressive"


# --- R-01: Rust opt-out read-only guard ---------------------------
RUST_OPT_OUTS = [
    "enable_rust",
    "enable_rust_png",
    "enable_rust_bmp",
    "enable_rust_ico",
    "enable_crabbyavif",
    "use_fontations",
]
RUST_ALLOCATOR_PATCH = "helium/build/fix-missing-rust-allocator-deps.patch"


def hook_r01(root: pathlib.Path) -> tuple[str, str]:
    problems = []
    flags = read_file(root, "flags.gn")
    for name in RUST_OPT_OUTS:
        if re.search(rf"^\s*{name}\s*=\s*false\b", flags, re.MULTILINE):
            problems.append(f"flags.gn sets {name}=false")
    series = read_file(root, "patches/series")
    entries = {line.strip() for line in series.splitlines()}
    if RUST_ALLOCATOR_PATCH not in entries:
        problems.append(f"patches/series no longer contains "
                        f"{RUST_ALLOCATOR_PATCH}")
    if problems:
        raise Drift("Rust guard tripped: " + "; ".join(problems) +
                    " (review upstream change; --skip-hardening R-01 "
                    "to accept it)")
    return "applied", ("read-only guard OK: no Rust opt-outs in "
                       "flags.gn, allocator-deps patch still in series")


# --- O-01: Helium Orbit component extension -----------------------
# Mirrors the uBlock component mechanism (ublock-setup-sources.patch
# + ublock-install-as-component.patch + fixups-component-setup.patch):
# assets in chromium/third_party/orbit/ are packed into a grit .pak
# (resource range 10240+; entry MUST stay near end of
# resource_ids.spec in ascending-id order -- grit assigner fails
# 'Cannot jump to unvisited' otherwise, run 49887102289), via
# ComponentLoader::AddOrbit() in AddDefaultComponents (every
# profile), allowlisted, and pinned to the toolbar by default via
# the kPinnedExtensions default (same pref uBlock uses).
#
# Extension assets live next to this script in orbit-assets/
# (fork-overlay/orbit-assets/ in helium-windows, scripts/orbit-assets/
# in the core repo) and are copied into chromium/third_party/orbit/
# at apply time. The manifest "key" is injected only into that copy;
# the source extension must not carry a key. The ID below is derived
# from the key (SHA256 of the DER public key, first 32 hex chars
# mapped 0-9a-f -> a-p); the private key was shredded after
# generation -- component extensions need no retained signing key.
ORBIT_COMPONENT_ID = "cjeaodknmicodapefahajdckpgcapkka"
ORBIT_MANIFEST_KEY = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqmUoDXvOGub8GhuU3Xms8qu/"
    "kYJPw78l17inVdALdGOTopOTJR9sUdzyIarvjjh6Wzj81f3+cHSIZozC7fH6rAoJGG89"
    "x7+cYppoURRFjeJdrDCpjhmMaIpFMLeirvusqH4do3JaJuZ5g7msz/wDz+SWMeaZpchS"
    "pySewC/+fBo3LPiplDpnVoAMO7TPL2KvUyyIb2zXsIcW37SxEAODS2LBocCVx4ENRB2N"
    "LJ8ZggnFjmpnQOVWocHqvSQ/KZp2gxuO95dc5jIfJtMm6LZW5+8Xr5T+5MRIIW0nlwdt"
    "qSanKIRqrfmee4ukYLUjkOHPbXU2KlXlVLq7aTGtI2a1XwIDAQAB"
)
ORBIT_PATCH_REL = "patches/helium/core/orbit-install-as-component.patch"
ORBIT_SERIES_ENTRY = "helium/core/orbit-install-as-component.patch"
ORBIT_SERIES_ANCHOR = "helium/core/fixups-component-setup.patch"
EXTENSION_IDS_H = "chromium/components/helium_services/extension_ids.h"
ORBIT_DIR_REL = "chromium/third_party/orbit"
ORBIT_MAX_ASSET_FILES = 90  # grit resource range is 100 IDs (10240+)

ORBIT_PATCH_TEXT = """\
--- a/chrome/browser/extensions/component_loader.h
+++ b/chrome/browser/extensions/component_loader.h
@@ -251,4 +251,5 @@
   void AddUBlock();
   void AddExtstoreFixups();
+  void AddOrbit();
 
 #if BUILDFLAG(IS_CHROMEOS)
--- a/chrome/browser/extensions/component_loader.cc
+++ b/chrome/browser/extensions/component_loader.cc
@@ -70,6 +70,7 @@
 #include "ui/accessibility/accessibility_features.h"
 #include "ui/base/l10n/l10n_util.h"
 #include "ui/base/resource/resource_bundle.h"
+#include "third_party/orbit/resources/grit/orbit_resources.h"
 #include "third_party/ublock/resources/grit/ublock_resources.h"
 #include "ui/webui/buildflags.h"
 
@@ -664,5 +665,9 @@
       base::FilePath(FILE_PATH_LITERAL("extstore_fixups")));
+}
+
+void ComponentLoader::AddOrbit() {
+  Add(IDR_ORBIT_MANIFEST_JSON, base::FilePath(FILE_PATH_LITERAL("orbit")));
 }
 
 #if BUILDFLAG(IS_CHROMEOS)
 void ComponentLoader::AddChromeApp() {
@@ -744,6 +749,7 @@
     AddWebStoreApp();
     AddUBlock();
     AddExtstoreFixups();
+    AddOrbit();
 #if BUILDFLAG(IS_CHROMEOS)
     AddChromeApp();
 #endif  // BUILDFLAG(IS_CHROMEOS)
--- a/chrome/browser/extensions/component_extensions_allowlist/allowlist.cc
+++ b/chrome/browser/extensions/component_extensions_allowlist/allowlist.cc
@@ -22,6 +22,7 @@
 #include "extensions/buildflags/buildflags.h"
 #include "extensions/common/constants.h"
 #include "printing/buildflags/buildflags.h"
+#include "third_party/orbit/resources/grit/orbit_resources.h"
 #include "third_party/ublock/resources/grit/ublock_resources.h"
 #include "ui/webui/buildflags.h"
 
@@ -54,6 +55,7 @@
       extension_misc::kPdfExtensionId,
       helium::kUBlockOriginComponentId,
       helium::kExtstoreFixupsExtensionId,
+      helium::kOrbitComponentId,
 #if BUILDFLAG(IS_CHROMEOS)
       extension_misc::kAssessmentAssistantExtensionId,
       extension_misc::kAccessibilityCommonExtensionId,
@@ -115,6 +117,7 @@
     case IDR_WEBSTORE_MANIFEST:
     case IDR_UBLOCK_MANIFEST_JSON:
     case IDR_EXTSTORE_FIXUPS_MANIFEST_JSON:
+    case IDR_ORBIT_MANIFEST_JSON:
 
 #if BUILDFLAG(IS_CHROMEOS)
     // Separate ChromeOS list, as it is quite large.
--- a/chrome/browser/extensions/BUILD.gn
+++ b/chrome/browser/extensions/BUILD.gn
@@ -649,6 +649,7 @@
     "//services/device/public/mojom",
     "//services/metrics/public/cpp:ukm_builders",
     "//storage/browser",
+    "//third_party/orbit",
     "//third_party/ublock",
     "//third_party/zlib/google:zip",
     "//ui/base/accelerators/global_accelerator_listener",
--- a/chrome/chrome_paks.gni
+++ b/chrome/chrome_paks.gni
@@ -166,6 +166,7 @@
       "$root_gen_dir/third_party/blink/public/resources/blink_resources.pak",
       "$root_gen_dir/third_party/blink/public/resources/inspector_overlay_resources.pak",
       "$root_gen_dir/third_party/blink/public/strings/permission_element_generated_strings.pak",
+      "$root_gen_dir/third_party/orbit/resources/orbit_resources.pak",
       "$root_gen_dir/third_party/ublock/resources/ublock_resources.pak",
       "$root_gen_dir/ui/resources/ui_lottie_resources.pak",
       "$root_gen_dir/ui/webui/resources/webui_resources.pak",
@@ -204,6 +205,7 @@
       "//third_party/blink/public:devtools_inspector_resources",
       "//third_party/blink/public:resources",
       "//third_party/blink/public/strings:permission_element_generated_strings",
+      "//third_party/orbit",
       "//third_party/ublock",
       "//ui/resources:ui_lottie_resources_grd",
       "//ui/webui/resources",
--- a/chrome/browser/extensions/chrome_component_extension_resource_manager.cc
+++ b/chrome/browser/extensions/chrome_component_extension_resource_manager.cc
@@ -33,6 +33,7 @@
 #include "extensions/common/extension_id.h"
 #include "pdf/buildflags.h"
 #include "ui/base/resource/resource_bundle.h"
+#include "third_party/orbit/resources/grit/orbit_resources_map.h"
 #include "third_party/ublock/resources/grit/ublock_resources_map.h"
 #include "ui/webui/buildflags.h"
 
@@ -142,6 +143,7 @@
   }
   AddComponentResourceEntries(kUblockResources);
   AddComponentResourceEntries(kExtstoreFixupsResources);
+  AddComponentResourceEntries(kOrbitResources);
 
 #if !BUILDFLAG(IS_ANDROID)
   if (base::FeatureList::IsEnabled(features::kIndigo)) {
--- a/tools/gritsettings/resource_ids.spec
+++ b/tools/gritsettings/resource_ids.spec
@@ -1814,6 +1814,11 @@
     "includes": [10140],
   },
 
+  "<(SHARED_INTERMEDIATE_DIR)/third_party/orbit/orbit_resources.grd": {
+    "META": {"sizes": {"includes": [100]}},
+    "includes": [10240],
+  },
+
   "<(SHARED_INTERMEDIATE_DIR)/THIS_IS_A_PLACEHOLDER.grd": {
     "META": {"sizes": {"includes": [800]}},
     "includes": [12000],
--- a/extensions/browser/extension_prefs.cc
+++ b/extensions/browser/extension_prefs.cc
@@ -2310,5 +2310,7 @@
   registry->RegisterDictionaryPref(pref_names::kExtensions);
   registry->RegisterListPref(pref_names::kPinnedExtensions,
-                             base::ListValue().Append(helium::kUBlockOriginComponentId),
+                             base::ListValue()
+                                 .Append(helium::kUBlockOriginComponentId)
+                                 .Append(helium::kOrbitComponentId),
                              user_prefs::PrefRegistrySyncable::SYNCABLE_PREF);
   registry->RegisterListPref(pref_names::kDeletedComponentExtensions);
"""

ORBIT_BUILD_GN = """\
# Copyright 2025 The Helium Authors
# You can use, redistribute, and/or modify this source code under
# the terms of the GPL-3.0 license that can be found in the LICENSE file.

import("//ui/webui/resources/tools/generate_grd.gni")
import("//tools/grit/grit_rule.gni")

file_list = "$target_gen_dir/files.json"
compressed_assets = "$target_gen_dir/compressed_assets.grdp"
generated_grd = "$target_gen_dir/orbit_resources.grd"

action("generate_file_list") {
    script = "generate_file_list.py"
    args = [
        rebase_path("."),
        rebase_path(file_list),
        rebase_path(compressed_assets),
        rebase_path(root_gen_dir),
    ]
    inputs = [
        "manifest.json",
        "generate_file_list.py",
        "//ui/webui/resources/tools/generate_grd.py",
    ]
    outputs = [ file_list, compressed_assets ]
}

generate_grd("orbit_grd") {
    out_grd = generated_grd

    grd_prefix = "orbit"
    resource_path_prefix = "orbit"

    manifest_files = [ file_list ]
    grdp_files = [ compressed_assets ]
    deps = [":generate_file_list"]
}

grit("orbit") {
    source = generated_grd

    # Required because the .grd is generated.
    enable_input_discovery_for_gn_analyze = false
    use_brotli = true

    output_dir = "$target_gen_dir/resources"

    outputs = [
        "grit/orbit_resources.h",
        "grit/orbit_resources_map.cc",
        "grit/orbit_resources_map.h",
        "orbit_resources.pak"
    ]

    deps = [":orbit_grd"]
}
"""

ORBIT_GENERATE_FILE_LIST = '''\
# Copyright 2025 The Helium Authors
# You can use, redistribute, and/or modify this source code under
# the terms of the GPL-3.0 license that can be found in the LICENSE file.

import json
import os
import sys
import xml.etree.ElementTree as ET
from fnmatch import fnmatchcase
from sys import argv
from pathlib import Path

sys.path.insert(0, str(Path(os.path.abspath(__file__)).parents[2] /
                       'ui/webui/resources/tools'))
import generate_grd

# Build metadata is not an extension runtime asset.
EXCLUDED_FILES = (
    'BUILD.gn',
    'README.chromium',
    'README.md',
    'generate_file_list.py',
    '*.wat',
)

orbit_src = Path(argv[1])
out_file = argv[2]

grdp_file = Path(argv[3])
root_gen_dir = Path(argv[4])
files = []
compressed_assets = ET.Element('grit-part')

for root, _, filenames in os.walk(orbit_src):
  for filename in filenames:
    path = Path(root) / filename
    relative = path.relative_to(orbit_src).as_posix()
    if any(fnmatchcase(relative, pattern) for pattern in EXCLUDED_FILES):
      continue
    if relative.startswith('assets/') and path.suffix in ('.txt', '.dat'):
      file_path = '${root_gen_dir}/' + Path(
          os.path.relpath(path, root_gen_dir)).as_posix()
      entry = ET.fromstring(generate_grd._generate_include_row(
          'orbit', relative, file_path, {}, 'orbit'))
      entry.set('compress', 'gzip')
      compressed_assets.append(entry)
    else:
      files.append(relative)

with open(out_file, 'w') as f:
  json.dump({'base_dir': orbit_src.as_posix(), 'files': files}, f)
ET.indent(compressed_assets)
ET.ElementTree(compressed_assets).write(grdp_file, encoding='utf-8',
                                       xml_declaration=True)
'''

ORBIT_README_CHROMIUM = """\
Name: Helium Orbit
Short Name: orbit
URL: https://github.com/gogibeta/helium-windows/tree/main/extensions/helium-orbit
Version: 1.1.0
License: GPL-3.0
License File: NOT_SHIPPED
Security Critical: yes
Shipped: yes

Description:
Helium Orbit extension control, installed as a component extension
in every profile by the gogibeta fork overlay (hook O-01 in
scripts/apply_fork_overlay.py). Assets are copied from
orbit-assets/ next to that script; do not edit this directory by
hand -- the overlay regenerates it and deletes stale files.
"""


def _orbit_assets() -> dict[str, bytes]:
    assets_dir = pathlib.Path(__file__).resolve().parent / "orbit-assets"
    manifest_path = assets_dir / "manifest.json"
    if not manifest_path.is_file():
        raise Drift(
            f"Orbit assets not found at {assets_dir} (expected the "
            "helium-orbit extension files next to this script in "
            "orbit-assets/); cannot install the Orbit component")
    assets: dict[str, bytes] = {}
    for path in sorted(assets_dir.rglob("*")):
        if path.is_dir():
            continue
        if path.is_symlink() or not path.is_file():
            raise Drift(f"Orbit asset {path} is not a regular file")
        rel = path.relative_to(assets_dir).as_posix()
        if rel in ("BUILD.gn", "generate_file_list.py",
                   "README.chromium"):
            raise Drift(f"Orbit asset {rel} collides with a file the "
                        "overlay generates; remove it from orbit-assets/")
        assets[rel] = path.read_bytes()
    if len(assets) > ORBIT_MAX_ASSET_FILES:
        raise Drift(f"Orbit has {len(assets)} asset files, over the "
                    f"{ORBIT_MAX_ASSET_FILES} that fit the 10240 grit "
                    "resource range; widen the range in the O-01 patch")
    try:
        manifest = json.loads(assets["manifest.json"].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise Drift(f"Orbit manifest.json is not valid JSON: {exc}")
    if "management" not in manifest.get("permissions", []):
        raise Drift("Orbit manifest.json does not declare the "
                    "\"management\" permission; it could not control "
                    "other extensions")
    if manifest.get("key") not in (None, ORBIT_MANIFEST_KEY):
        raise Drift("Orbit source manifest.json carries a \"key\" that "
                    "does not match the fork component ID; the key "
                    "must only be injected into the third_party copy")
    for rel in (manifest.get("action", {}).get("default_popup"),
                manifest.get("background", {}).get("service_worker")):
        if rel and rel not in assets:
            raise Drift(f"Orbit manifest references missing file {rel}")
    # Inject the component key into the third_party copy only.
    manifest["key"] = ORBIT_MANIFEST_KEY
    assets["manifest.json"] = (
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"
    ).encode("utf-8")
    return assets


def hook_o01(root: pathlib.Path) -> tuple[str, str]:
    assets = _orbit_assets()
    expected: dict[str, bytes] = {
        "BUILD.gn": ORBIT_BUILD_GN.encode("utf-8"),
        "generate_file_list.py": ORBIT_GENERATE_FILE_LIST.encode("utf-8"),
        "README.chromium": ORBIT_README_CHROMIUM.encode("utf-8"),
    }
    expected.update(assets)

    # Validate every anchor before writing anything (drift leaves
    # the tree untouched).
    patch_path = root / ORBIT_PATCH_REL
    patch_changed = True
    if patch_path.is_file():
        if patch_path.read_text(encoding="utf-8") == ORBIT_PATCH_TEXT:
            patch_changed = False
        else:
            raise Drift(f"{ORBIT_PATCH_REL} exists with different "
                        "content; upstream may have added its own "
                        "Orbit patch -- review before overwriting")

    series_text = read_file(root, "patches/series")
    series_lines = series_text.splitlines()
    entries = [line.strip() for line in series_lines]
    series_changed = False
    if entries.count(ORBIT_SERIES_ENTRY) > 1:
        raise Drift("orbit patch appears more than once in series")
    if ORBIT_SERIES_ENTRY not in entries:
        if ORBIT_SERIES_ANCHOR not in entries:
            raise Drift(f"series anchor {ORBIT_SERIES_ANCHOR} not "
                        "found; cannot place the Orbit patch after "
                        "the fixups component setup it builds on")
        idx = entries.index(ORBIT_SERIES_ANCHOR)
        series_lines.insert(idx + 1, ORBIT_SERIES_ENTRY)
        series_text = "\n".join(series_lines) + "\n"
        series_changed = True

    ids_text = read_file(root, EXTENSION_IDS_H)
    ids_changed = False
    if "kOrbitComponentId" in ids_text:
        if ORBIT_COMPONENT_ID not in ids_text:
            raise Drift("kOrbitComponentId exists with a different ID")
    else:
        ids_text = replace_once(
            ids_text, "\n}  // namespace helium\n",
            "\ninline constexpr char kOrbitComponentId[] =\n"
            f"    \"{ORBIT_COMPONENT_ID}\";\n"
            "\n}  // namespace helium\n",
            "extension_ids.h namespace close")
        ids_changed = True

    orbit_dir = root / ORBIT_DIR_REL
    existing: dict[str, pathlib.Path] = {}
    if orbit_dir.is_dir():
        for path in sorted(orbit_dir.rglob("*")):
            if path.is_file():
                existing[path.relative_to(orbit_dir).as_posix()] = path
    stale = sorted(set(existing) - set(expected))
    to_write = {
        rel: data for rel, data in expected.items()
        if rel not in existing or existing[rel].read_bytes() != data
    }

    if not (patch_changed or series_changed or ids_changed
            or stale or to_write):
        return "skipped", (f"already present (Orbit component "
                           f"{ORBIT_COMPONENT_ID}, {len(assets)} assets)")

    if patch_changed:
        patch_path.parent.mkdir(parents=True, exist_ok=True)
        patch_path.write_text(ORBIT_PATCH_TEXT, encoding="utf-8")
    if series_changed:
        (root / "patches" / "series").write_text(
            series_text, encoding="utf-8")
    if ids_changed:
        (root / EXTENSION_IDS_H).write_text(ids_text, encoding="utf-8")
    for rel in stale:
        existing[rel].unlink()
    for rel, data in sorted(to_write.items()):
        dest = orbit_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    if orbit_dir.is_dir():
        for path in sorted(orbit_dir.rglob("*"), reverse=True):
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
    changed = []
    if patch_changed:
        changed.append("patch file")
    if series_changed:
        changed.append("series entry")
    if ids_changed:
        changed.append("kOrbitComponentId")
    if to_write or stale:
        changed.append(f"third_party/orbit ({len(to_write)} written, "
                       f"{len(stale)} stale removed)")
    return "applied", (f"Orbit component {ORBIT_COMPONENT_ID} "
                       f"installed: {', '.join(changed)}")


HOOKS = [
    ("H-01a", hook_h01a),
    ("H-01b", hook_h01b),
    ("M-01", hook_m01),
    ("M-02", hook_m02),
    ("M-03", hook_m03),
    ("M-04", hook_m04),
    ("L-01a", hook_l01a),
    ("P-01", hook_p01),
    ("R-01", hook_r01),
    ("O-01", hook_o01),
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
    summary_file = os.environ.get("HARDENING_SUMMARY_FILE")
    if summary_file:
        pathlib.Path(summary_file).write_text(
            f"applied={applied} skipped={skipped} drifted={drifted}\n",
            encoding="utf-8")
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
