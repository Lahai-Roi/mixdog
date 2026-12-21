package io.mixdog.app;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Freedog APK version scheme (pure JDK): `X.Y.Z` or `X.Y.Z<a-z>`, no leading
 * zeros, major 0..20, minor/patch 0..999, not all zero. versionCode is
 * major*100_000_000 + minor*100_000 + patch*100 + suffix (a=1 .. z=26), so the
 * order of versions and of versionCodes is the same. Shared vectors:
 * test-vectors/app-update-version.json (also used by scripts/fork-mobile-version.mjs).
 */
final class AppUpdateVersion {
  private static final Pattern CANONICAL =
      Pattern.compile("(0|[1-9][0-9]?)\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})([a-z]?)");
  private static final Pattern ASSET_NAME = Pattern.compile("[A-Za-z0-9_.-]+\\.apk");

  private AppUpdateVersion() {}

  static boolean isValid(String version) {
    return versionCode(version) > 0;
  }

  /** The Android versionCode of a canonical version, -1 when it is not one. */
  static long versionCode(String version) {
    if (version == null) return -1;
    Matcher m = CANONICAL.matcher(version);
    if (!m.matches()) return -1;
    int major = Integer.parseInt(m.group(1));
    int minor = Integer.parseInt(m.group(2));
    int patch = Integer.parseInt(m.group(3));
    if (major > 20 || (major == 0 && minor == 0 && patch == 0)) return -1;
    int suffix = m.group(4).isEmpty() ? 0 : m.group(4).charAt(0) - 'a' + 1;
    return major * 100_000_000L + minor * 100_000L + patch * 100L + suffix;
  }

  /** Canonical versions compare by versionCode; anything else (legacy, null) falls back to a numeric dotted compare and never throws. */
  static int compare(String left, String right) {
    long a = versionCode(left);
    long b = versionCode(right);
    if (a > 0 && b > 0) return Long.compare(a, b);
    String[] x = (left == null ? "" : left).split("\\.");
    String[] y = (right == null ? "" : right).split("\\.");
    for (int i = 0; i < Math.max(x.length, y.length); i++) {
      long p = i < x.length ? leadingNumber(x[i]) : 0;
      long q = i < y.length ? leadingNumber(y[i]) : 0;
      if (p != q) return p < q ? -1 : 1;
    }
    return 0;
  }

  private static long leadingNumber(String part) {
    int end = 0;
    while (end < part.length() && end < 18 && part.charAt(end) >= '0' && part.charAt(end) <= '9') end++;
    return end == 0 ? 0 : Long.parseLong(part.substring(0, end));
  }

  /** The asset is a plainly named APK at exactly `<downloadPrefix><tagPrefix><version>/<assetName>`. */
  static boolean isMatchingAssetUrl(
      String downloadPrefix, String tagPrefix, String version, String assetName, String url) {
    if (downloadPrefix == null || tagPrefix == null || assetName == null || url == null) return false;
    if (!isValid(version) || !ASSET_NAME.matcher(assetName).matches()) return false;
    return url.equals(downloadPrefix + tagPrefix + version + "/" + assetName);
  }
}
