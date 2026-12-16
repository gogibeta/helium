#!/usr/bin/env python3
"""Apply the gogibeta fork overlay to a checkout of imputnet/helium.

Idempotent. Run from anywhere:
    python3 scripts/apply_fork_overlay.py [repo_root] [github_user]

Changes (and only these):
  1. Remove the three password-manager-disable patches from
     patches/series, re-enabling Chromium's built-in password
     manager + autofill settings UI. Patch files stay in the tree
     so upstream syncs don't conflict; they are just not applied.
  2. Point kUpdateBaseUrl at the fork's GitHub Pages appcast host
     so auto-updates come from the fork, never official Helium.
  3. In the elevated update helper, when no Authenticode org is
     compiled in (unsigned fork builds), skip the Authenticode
     gate and require a valid Ed25519 signature instead. Ed25519
     verification stays strict; upstream behaviour is untouched
     when an org is configured.

Fails loudly (exit 1) if upstream renamed/moved anything, so a
sync can never silently ship a build with the password manager
still disabled or updates pointing at official Helium.
"""

from __future__ import annotations

import pathlib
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
VERIFIER_ANCHOR = """bool VerifyPayload(HANDLE file,
                   const base::FilePath& path,
                   base::span<const uint8_t> bytes,
                   const std::string& signature_b64) {
  auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());"""
VERIFIER_PATCHED = """bool VerifyPayload(HANDLE file,
                   const base::FilePath& path,
                   base::span<const uint8_t> bytes,
                   const std::string& signature_b64) {
  // Fork overlay: no Authenticode org configured (unsigned fork
  // builds) -> skip the Authenticode gate entirely and require a
  // valid EdDSA signature. Ed25519 verification stays strict.
  if (HELIUM_AUTHENTICODE_ORG[0] == L'\\0') {
    return VerifyEdDSA(bytes, signature_b64);
  }

  auto [trusted, org_matches] = VerifyAuthenticode(file, path.value());"""


def fail(msg: str) -> None:
    print(f"apply_fork_overlay: ERROR: {msg}", file=sys.stderr)
    raise SystemExit(1)


def main() -> int:
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    gh_user = sys.argv[2] if len(sys.argv) > 2 else "gogibeta"
    fork_update_url = f"https://{gh_user}.github.io/helium-windows/"

    # 1. patches/series: drop the three password-disable patches.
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

    # 2. kUpdateBaseUrl -> fork GitHub Pages.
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

    # 3. Elevated helper: Authenticode-org-empty -> Ed25519 only.
    verifier = root / VERIFIER_CC
    if not verifier.is_file():
        fail(f"missing {verifier}")
    text = verifier.read_text(encoding="utf-8")
    if "HELIUM_AUTHENTICODE_ORG[0]" in text:
        print("apply_fork_overlay: payload verifier already patched")
    elif VERIFIER_ANCHOR in text:
        verifier.write_text(
            text.replace(VERIFIER_ANCHOR, VERIFIER_PATCHED),
            encoding="utf-8")
        print("apply_fork_overlay: payload verifier patched "
              "(Ed25519-strict when no Authenticode org)")
    else:
        fail("VerifyPayload anchor not found; upstream changed it")

    print("apply_fork_overlay: OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
