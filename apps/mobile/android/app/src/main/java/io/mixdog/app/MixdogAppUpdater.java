package io.mixdog.app;

import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Android self-update behind the native bridge: the APK is a GitHub Release
 * asset on `mobile-v*` tags. This class looks the release up (same selection as
 * the old JS check), downloads it with the system DownloadManager into the
 * app-specific `updates/` folder, verifies it (size, SHA-256 when GitHub
 * published one, package name, versionName/versionCode equal to the tag's,
 * higher versionCode, same signing certificates) and hands it to the system
 * package installer. The download URL only ever
 * comes from the release lookup here, never from the web page. State is
 * persisted, so a download survives process death; every change calls
 * `onChange` (the web app listens for `mixdognativeupdate`).
 *
 * Statuses: idle, checking, up-to-date, available, downloading, ready,
 * needs-permission, installing, failed (+ error network|verify|storage|install).
 */
final class MixdogAppUpdater {
  private static final String PREFS = "mixdog_app_update";
  private static final String LAST_CHECK = "last_check";
  private static final String AVAILABLE = "available";
  private static final String TARGET = "target";
  private static final String DOWNLOAD_ID = "download_id";
  private static final String DISMISSED = "dismissed_version";
  private static final String AUTO = "auto_download";
  private static final String AUTO_BLOCKED = "auto_blocked_version";

  private static final String RELEASES_API = "https://api.github.com/repos/Lahai-Roi/mixdog/releases?per_page=20";
  private static final String DOWNLOAD_PREFIX = "https://github.com/Lahai-Roi/mixdog/releases/download/";
  private static final String TAG_PREFIX = "mobile-v";
  private static final String UPDATES_DIR = "updates";
  // GitHub asked to back off (rate limit): no GitHub call before this time.
  private static final String RATE_LIMIT_UNTIL = "rate_limit_until";
  // A stored backoff further away than this is a clock jump and is ignored.
  private static final long MAX_BACKOFF_MS = 60L * 60 * 1000;
  private static final long MIN_BACKOFF_MS = 60L * 1000;
  private static final long CHECK_INTERVAL_MS = 10L * 60 * 1000;
  // Progress reaches the web app at most ~4 times a second.
  private static final long POLL_MS = 250;
  // A download that is not running (it waits for Wi-Fi) has no progress to show.
  private static final long IDLE_POLL_MS = 5_000;
  private static final int MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

  // One release lookup per process, whichever updater instance (activity
  // recreation) asked; its result goes to the newest instance.
  private static final AtomicBoolean LOOKUP_RUNNING = new AtomicBoolean(false);
  private static final AtomicReference<MixdogAppUpdater> ACTIVE = new AtomicReference<>();

  private static final ScheduledExecutorService WORK =
      Executors.newSingleThreadScheduledExecutor(
          runnable -> {
            Thread thread = new Thread(runnable, "mixdog-app-update");
            thread.setDaemon(true);
            return thread;
          });

  /** A published APK: what the release lookup found. */
  static final class Release {
    final String version;
    final String url;
    final long size; // 0 = not published
    final String digest; // lowercase sha256 hex, "" = not published

    Release(String version, String url, long size, String digest) {
      this.version = version;
      this.url = url;
      this.size = size;
      this.digest = digest;
    }

    JSONObject toJson() throws JSONException {
      return new JSONObject().put("version", version).put("url", url).put("size", size).put("digest", digest);
    }

    /** The persisted release, or null when missing or not a canonical version. */
    static Release fromJson(String json) {
      try {
        JSONObject o = new JSONObject(json);
        String version = o.getString("version");
        if (!AppUpdateVersion.isValid(version)) return null;
        return new Release(version, o.getString("url"), o.optLong("size", 0), o.optString("digest", ""));
      } catch (JSONException e) {
        return null;
      }
    }
  }

  /** GitHub refused for rate limiting; a background check skips quietly. */
  static final class RateLimited extends IOException {
    RateLimited() {
      super("rate limited");
    }
  }

  private final MainActivity activity;
  private final Context context;
  private final Runnable onChange;
  private final String installed;

  private String status = "idle";
  private String error = null;
  private Release available = null; // newest release found by the last lookup
  private Release target = null; // the release being downloaded / ready
  private long downloadId = -1;
  private long received = 0;
  private long total = 0;
  // Bumped whenever a download is (re)scheduled or dropped: a poll or
  // verification carries the number it started with and exits when it is stale.
  private long pollGeneration = 0;
  private boolean installerLaunched = false;
  private boolean closed = false;
  private boolean foreground = false;
  private boolean auto = false; // the current download was started automatically
  private boolean waiting = false; // what the page was last told of waitsForWifi
  private boolean checkedWaiting = false; // the running manual check left a download waiting for Wi-Fi
  private final Handler handler = new Handler(Looper.getMainLooper());
  private final Runnable tick = this::tick;
  // The last finished lookup: when, and "network" if it failed (cleared by a success).
  private String lastCheckError = null;
  private long lastCheckAt = 0;

  MixdogAppUpdater(MainActivity activity, Runnable onChange) {
    this.activity = activity;
    this.context = activity.getApplicationContext();
    this.onChange = onChange;
    this.installed = installedVersionName();
    SharedPreferences prefs = prefs();
    available = Release.fromJson(prefs.getString(AVAILABLE, ""));
    if (available == null || AppUpdateVersion.compare(available.version, installed) <= 0) {
      available = null;
      prefs.edit().remove(AVAILABLE).apply();
    }
    target = Release.fromJson(prefs.getString(TARGET, ""));
    downloadId = prefs.getLong(DOWNLOAD_ID, -1);
    // The update was installed (or a newer build sideloaded), or the stored
    // target is unreadable: nothing to resume.
    if (target == null
        ? downloadId >= 0 || prefs.contains(TARGET)
        : downloadId < 0 || AppUpdateVersion.compare(target.version, installed) <= 0) {
      dropDownload();
    }
    if (target != null) {
      auto = prefs.getBoolean(AUTO, false);
      status = "downloading";
      total = target.size;
    } else if (available != null) {
      status = "available";
    } else if (prefs.getLong(LAST_CHECK, 0) > 0) {
      status = "up-to-date";
    }
    ACTIVE.set(this);
    WORK.execute(this::startupCleanup);
  }

  /** Under the lock, so the retained target is whatever is current now and a
   *  `start()` in between is never wiped. */
  private synchronized void startupCleanup() {
    if (closed) return;
    cleanup(target == null ? null : target.version);
    schedulePoll();
  }

  void close() {
    ACTIVE.compareAndSet(this, null);
    synchronized (this) {
      closed = true;
      foreground = false;
      handler.removeCallbacks(tick);
    }
  }

  // ---- bridge calls ----

  synchronized JSONObject get(boolean check) throws JSONException {
    lookUpWhenDue(check);
    return state();
  }

  private void lookUpWhenDue(boolean check) {
    boolean idle =
        "idle".equals(status)
            || "up-to-date".equals(status)
            || "available".equals(status)
            || "failed".equals(status)
            || "checking".equals(status);
    // A download that is finished or waits for Wi-Fi is no reason to refuse a check the user asks for.
    boolean held = check && ("ready".equals(status) || "needs-permission".equals(status) || waitsForWifi());
    long now = System.currentTimeMillis();
    long last = prefs().getLong(LAST_CHECK, 0);
    if (held || (idle && (check || now < last || now - last >= CHECK_INTERVAL_MS))) beginLookup(check);
  }

  synchronized JSONObject start() throws JSONException {
    if (available == null || !(waitsForWifi() || "available".equals(status) || "failed".equals(status))) return state();
    startDownload(false);
    return state();
  }

  /**
   * Enqueue the download of `available` (the verified path is the same for a tap and for an automatic start). Only a
   * download the user started may use mobile data.
   */
  private void startDownload(boolean automatic) throws JSONException {
    File dir = updatesDir();
    if (dir == null) {
      failStorage(available);
      return;
    }
    dropDownload();
    try {
      DownloadManager.Request request =
          new DownloadManager.Request(Uri.parse(available.url))
              .setTitle("Freedog " + available.version)
              .setMimeType(FileSaveSessions.APK_MIME)
              .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
              .setAllowedOverMetered(!automatic)
              .setDestinationInExternalFilesDir(context, null, UPDATES_DIR + "/" + fileName(available.version));
      downloadId = downloads().enqueue(request);
    } catch (RuntimeException e) {
      failStorage(available);
      return;
    }
    target = available;
    auto = automatic;
    received = 0;
    total = target.size;
    prefs()
        .edit()
        .putString(TARGET, target.toJson().toString())
        .putLong(DOWNLOAD_ID, downloadId)
        .putBoolean(AUTO, automatic)
        .apply();
    status = "downloading";
    error = null;
    changed();
    schedulePoll();
  }

  /** Never auto-download this version again (cancelled, deleted, out of storage, or failed verification); a tap still can. */
  private void blockAuto(String version) {
    prefs().edit().putString(AUTO_BLOCKED, version).apply();
  }

  private void failStorage(Release release) {
    blockAuto(release.version);
    fail("storage");
  }

  synchronized JSONObject cancel() throws JSONException {
    if ("installing".equals(status)) return state();
    boolean busy =
        "downloading".equals(status)
            || "ready".equals(status)
            || "needs-permission".equals(status)
            || "failed".equals(status);
    if (busy) {
      Release shown = target != null ? target : available;
      if (shown != null) blockAuto(shown.version);
    }
    dropDownload();
    if (busy) {
      status = available != null ? "available" : "idle";
      error = null;
      changed();
    }
    return state();
  }

  synchronized JSONObject install() throws JSONException {
    if (!"ready".equals(status) && !"needs-permission".equals(status)) return state();
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.getPackageManager().canRequestPackageInstalls()) {
      status = "needs-permission";
      error = null;
      changed();
      Intent settings =
          new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.getPackageName()));
      activity.runOnUiThread(
          () -> {
            try {
              activity.startActivity(settings);
            } catch (ActivityNotFoundException e) {
              synchronized (this) {
                if (!closed && "needs-permission".equals(status)) fail("install");
              }
            }
          });
      return state();
    }
    status = "installing";
    error = null;
    installerLaunched = false;
    changed();
    final Release release = target;
    WORK.execute(() -> installNow(release));
    return state();
  }

  synchronized JSONObject dismiss(String version) throws JSONException {
    if (!version.isEmpty()) {
      prefs().edit().putString(DISMISSED, version).apply();
      changed();
    }
    return state();
  }

  synchronized boolean openInBrowser() {
    Release release = target != null ? target : available;
    if (release == null) return false;
    try {
      activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(release.url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
      return true;
    } catch (ActivityNotFoundException e) {
      return false;
    }
  }

  /** Delay until the next foreground check: the time left of the interval, a full interval when that makes no sense (clock moved). */
  static long nextCheckDelay(long lastCheck, long now) {
    long due = lastCheck + CHECK_INTERVAL_MS - now;
    return due > 0 && due < CHECK_INTERVAL_MS ? due : CHECK_INTERVAL_MS;
  }

  /** Foreground timer (main thread): the throttled `get(false)` check, then again when it is due. */
  private synchronized void tick() {
    if (closed || !foreground) return;
    lookUpWhenDue(false);
    handler.postDelayed(tick, nextCheckDelay(prefs().getLong(LAST_CHECK, 0), System.currentTimeMillis()));
  }

  /** The activity left the foreground: stop the timer; a running poll ends by itself. */
  synchronized void onPause() {
    foreground = false;
    handler.removeCallbacks(tick);
  }

  /** Back from the unknown-sources settings or from the system installer; also the foreground check. */
  synchronized void onResume() {
    foreground = true;
    handler.removeCallbacks(tick);
    tick();
    schedulePoll();
    if ("needs-permission".equals(status)) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.getPackageManager().canRequestPackageInstalls()) {
        status = "ready";
      }
      changed();
    } else if ("installing".equals(status) && installerLaunched) {
      // The installer closed without replacing the app (cancelled or failed).
      installerLaunched = false;
      status = "ready";
      changed();
    }
  }

  // ---- state ----

  /**
   * A download waiting for Wi-Fi is told as "available" (+ waiting): every page, an older one too, offers the
   * button that starts it over mobile data.
   */
  private synchronized JSONObject state() throws JSONException {
    boolean waits = waiting = waitsForWifi();
    JSONObject json = new JSONObject().put("status", waits ? "available" : status).put("installed", installed);
    Release shown = target != null ? target : available;
    if (shown != null) {
      json.put("version", shown.version);
      if (shown.version.equals(prefs().getString(DISMISSED, ""))) json.put("dismissed", true);
    }
    if (target != null) {
      if (auto) json.put("auto", true);
      if (waits) json.put("waiting", true);
      json.put("receivedBytes", received);
      long totalBytes = total > 0 ? total : target.size;
      if (totalBytes > 0) json.put("totalBytes", totalBytes);
    }
    if ("failed".equals(status) && error != null) json.put("error", error);
    if (lastCheckError != null) json.put("lastCheckError", lastCheckError).put("lastCheckAt", lastCheckAt);
    return json;
  }

  private void changed() {
    if (!closed) onChange.run();
  }

  private void fail(String reason) {
    status = "failed";
    error = reason;
    changed();
  }

  private SharedPreferences prefs() {
    return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
  }

  private DownloadManager downloads() {
    return (DownloadManager) context.getSystemService(Context.DOWNLOAD_SERVICE);
  }

  /**
   * An automatic download DownloadManager holds until Wi-Fi, unless the user starts it himself. Asked of the
   * download itself: one that finished on Wi-Fi is not waiting, whatever the network is now.
   */
  private boolean waitsForWifi() {
    ConnectivityManager network = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
    if (!auto || !"downloading".equals(status) || !network.isActiveNetworkMetered()) return false;
    try (Cursor cursor = downloads().query(new DownloadManager.Query().setFilterById(downloadId))) {
      if (cursor == null || !cursor.moveToFirst()) return false;
      int now = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
      return now == DownloadManager.STATUS_PENDING || now == DownloadManager.STATUS_PAUSED;
    }
  }

  private String installedVersionName() {
    try {
      String name = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
      return name == null ? "" : name;
    } catch (PackageManager.NameNotFoundException e) {
      return "";
    }
  }

  // ---- release lookup ----

  private void beginLookup(boolean manual) {
    if (manual && !"checking".equals(status)) {
      checkedWaiting = "downloading".equals(status);
      status = "checking";
      error = null;
      changed();
    }
    if (!LOOKUP_RUNNING.compareAndSet(false, true)) return;
    // The attempt counts from now: a restart mid-lookup must not fire another.
    prefs().edit().putLong(LAST_CHECK, System.currentTimeMillis()).commit();
    WORK.execute(
        () -> {
          Release found = null;
          int result = LOOKUP_OK;
          try {
            found = lookup();
          } catch (RateLimited e) {
            result = LOOKUP_RATE_LIMITED;
          } catch (Exception e) {
            result = LOOKUP_FAILED;
          }
          LOOKUP_RUNNING.set(false);
          MixdogAppUpdater latest = ACTIVE.get();
          if (latest != null) latest.finishLookup(found, result);
        });
  }

  private static final int LOOKUP_OK = 0;
  private static final int LOOKUP_FAILED = 1;
  private static final int LOOKUP_RATE_LIMITED = 2;

  private synchronized void finishLookup(Release found, int result) {
    if (closed) return;
    // "checking" over a target: a check the user asked for while its download is finished or waits for Wi-Fi.
    boolean checking = "checking".equals(status);
    if ((target != null && !checking) || "ready".equals(status) || "installing".equals(status) || "needs-permission".equals(status)) {
      return; // a download took over meanwhile
    }
    if (result == LOOKUP_RATE_LIMITED && !checking) return;
    if (result != LOOKUP_OK) {
      // A background lookup that fails keeps the status (a manual one reports
      // it) but is recorded for `state()`.
      lastCheckError = "network";
      lastCheckAt = System.currentTimeMillis();
      if (target != null) endCheckOverTarget();
      else if (checking) fail("network");
      else changed();
      return;
    }
    // A release withdrawn meanwhile: the one being downloaded stays the newest known.
    if (target != null && (found == null || AppUpdateVersion.compare(found.version, target.version) < 0)) found = target;
    boolean hadError = lastCheckError != null;
    lastCheckError = null;
    lastCheckAt = System.currentTimeMillis();
    boolean same = found == null ? available == null : available != null && available.version.equals(found.version);
    available = found;
    if (found == null) prefs().edit().remove(AVAILABLE).apply();
    else {
      try {
        prefs().edit().putString(AVAILABLE, found.toJson().toString()).apply();
      } catch (JSONException e) {
        // Not persisted: the next lookup finds it again.
      }
    }
    if (target != null) {
      if (AppUpdateVersion.compare(found.version, target.version) == 0) {
        endCheckOverTarget();
        return;
      }
      dropDownload();
    }
    String next = found == null ? "up-to-date" : "available";
    if (!same || !next.equals(status)) {
      status = next;
      error = null;
      changed();
    } else if (hadError) {
      changed();
    }
    // Download by itself; the user still taps Install. `dismissed` only hides the toast.
    if (found != null && "available".equals(status) && !found.version.equals(prefs().getString(AUTO_BLOCKED, ""))) {
      try {
        startDownload(true);
      } catch (JSONException e) {
        // Not started: the next lookup tries again.
      }
    }
  }

  /** The check found nothing newer: the download is where the check found it. */
  private void endCheckOverTarget() {
    status = checkedWaiting ? "downloading" : "ready";
    changed();
    schedulePoll();
  }

  /** GitHub directly (the foreground throttle and manual checks bound the call rate), unless GitHub asked to back off. */
  private Release lookup() throws Exception {
    long now = System.currentTimeMillis();
    if (backoffActive(prefs().getLong(RATE_LIMIT_UNTIL, 0), now)) throw new RateLimited();
    HttpURLConnection connection = (HttpURLConnection) new URL(RELEASES_API).openConnection();
    try {
      connection.setConnectTimeout(10_000);
      connection.setReadTimeout(15_000);
      connection.setRequestProperty("Accept", "application/vnd.github+json");
      connection.setRequestProperty("User-Agent", "FreedogApp/" + installed);
      int code = connection.getResponseCode();
      long until =
          backoffUntil(
              code,
              connection.getHeaderField("Retry-After"),
              connection.getHeaderField("X-RateLimit-Remaining"),
              connection.getHeaderField("X-RateLimit-Reset"),
              System.currentTimeMillis());
      if (until > 0) prefs().edit().putLong(RATE_LIMIT_UNTIL, until).apply();
      if (code != 200) {
        if (until > 0) throw new RateLimited();
        throw new IOException("HTTP " + code);
      }
      return pick(new JSONArray(readBody(connection)), installed);
    } finally {
      connection.disconnect();
    }
  }

  /** A stored backoff applies while it is in the future and not implausibly far (clock moved back). */
  static boolean backoffActive(long until, long now) {
    return until > now && until - now <= MAX_BACKOFF_MS;
  }

  /**
   * When GitHub said to stop: `Retry-After` seconds (on 403/429), or the
   * `X-RateLimit-Reset` epoch when `X-RateLimit-Remaining` is 0; bounded to
   * [MIN_BACKOFF_MS, MAX_BACKOFF_MS] from now. 0 = no backoff.
   */
  static long backoffUntil(int code, String retryAfter, String remaining, String reset, long now) {
    long wait = -1;
    if ((code == 403 || code == 429) && retryAfter != null) {
      try {
        wait = Long.parseLong(retryAfter.trim()) * 1000;
      } catch (NumberFormatException e) {
        wait = -1;
      }
    }
    if (wait < 0 && remaining != null && "0".equals(remaining.trim())) {
      try {
        wait = Long.parseLong(reset == null ? "" : reset.trim()) * 1000 - now;
      } catch (NumberFormatException e) {
        wait = MAX_BACKOFF_MS;
      }
    }
    if (wait < 0 && (code == 403 || code == 429)) wait = MIN_BACKOFF_MS;
    if (wait < 0) return 0;
    return now + Math.max(MIN_BACKOFF_MS, Math.min(MAX_BACKOFF_MS, wait));
  }

  private static String readBody(HttpURLConnection connection) throws IOException {
    try (InputStream in = connection.getInputStream()) {
      ByteArrayOutputStream body = new ByteArrayOutputStream();
      byte[] buffer = new byte[16 * 1024];
      int n;
      while ((n = in.read(buffer)) > 0) {
        body.write(buffer, 0, n);
        if (body.size() > MAX_RESPONSE_BYTES) throw new IOException("response too large");
      }
      return new String(body.toByteArray(), StandardCharsets.UTF_8);
    }
  }

  /** The newest published canonical `mobile-v*` release with an exactly named GitHub-hosted APK that is newer than the installed version. */
  static Release pick(JSONArray releases, String installedVersion) {
    Release best = null;
    for (int i = 0; i < releases.length(); i++) {
      JSONObject release = releases.optJSONObject(i);
      if (release == null || release.optBoolean("draft", false) || release.optBoolean("prerelease", false)) continue;
      String tag = release.optString("tag_name", "");
      if (!tag.startsWith(TAG_PREFIX)) continue;
      String version = tag.substring(TAG_PREFIX.length());
      if (!AppUpdateVersion.isValid(version)) continue;
      JSONObject apk = null;
      JSONArray assets = release.optJSONArray("assets");
      for (int j = 0; assets != null && j < assets.length() && apk == null; j++) {
        JSONObject asset = assets.optJSONObject(j);
        if (asset != null
            && AppUpdateVersion.isMatchingAssetUrl(
                DOWNLOAD_PREFIX,
                TAG_PREFIX,
                version,
                asset.optString("name", ""),
                asset.optString("browser_download_url", ""))) {
          apk = asset;
        }
      }
      if (apk == null) continue;
      if (AppUpdateVersion.compare(version, installedVersion) <= 0) continue;
      if (best != null && AppUpdateVersion.compare(version, best.version) <= 0) continue;
      String digest = apk.optString("digest", "");
      best =
          new Release(
              version,
              apk.optString("browser_download_url"),
              Math.max(0, apk.optLong("size", 0)),
              digest.matches("(?i)sha256:[0-9a-f]{64}") ? digest.substring(7).toLowerCase() : "");
    }
    return best;
  }

  // ---- download ----

  private static String fileName(String version) {
    return "freedog-" + version + ".apk";
  }

  /** Name of an APK enqueued before the Freedog rename; only already-persisted downloads can still use it. */
  private static String legacyFileName(String version) {
    return "mixdog-" + version + ".apk";
  }

  /** The downloaded APK for `version`: the current name, or a pre-rename download still on disk. */
  private static File downloadedFile(File dir, String version) {
    File file = new File(dir, fileName(version));
    if (file.isFile()) return file;
    File legacy = new File(dir, legacyFileName(version));
    return legacy.isFile() ? legacy : file;
  }

  private File updatesDir() {
    File base = context.getExternalFilesDir(null);
    if (base == null) return null;
    File dir = new File(base, UPDATES_DIR);
    return dir.isDirectory() || dir.mkdirs() ? dir : null;
  }

  /** Forget the download (and its file); lookup results stay. */
  private void dropDownload() {
    if (downloadId >= 0) {
      try {
        downloads().remove(downloadId);
      } catch (RuntimeException e) {
        // Already gone.
      }
    }
    downloadId = -1;
    target = null;
    auto = false;
    pollGeneration++;
    received = 0;
    total = 0;
    prefs().edit().remove(TARGET).remove(DOWNLOAD_ID).remove(AUTO).apply();
    cleanup(null);
  }

  /** Delete every APK in `updates/` except the one for `keepVersion`. */
  private void cleanup(String keepVersion) {
    File dir = updatesDir();
    File[] files = dir == null ? null : dir.listFiles();
    if (files == null) return;
    for (File file : files) {
      boolean keep =
          keepVersion != null
              && (file.getName().equals(fileName(keepVersion)) || file.getName().equals(legacyFileName(keepVersion)));
      if (!keep) file.delete();
    }
  }

  /** Start polling the current download; any earlier poll becomes stale. */
  private synchronized void schedulePoll() {
    if (closed || !"downloading".equals(status)) return;
    final long generation = ++pollGeneration;
    WORK.execute(() -> poll(generation));
  }

  /** One DownloadManager query; reschedules itself while the download runs and the app is on screen (`onResume` starts it again). */
  private void poll(long generation) {
    long id;
    synchronized (this) {
      if (closed || generation != pollGeneration || !"downloading".equals(status)) return;
      id = downloadId;
    }
    int downloadStatus = -1; // -1: the entry no longer exists
    int reason = 0;
    long got = 0;
    long all = -1;
    Cursor cursor = downloads().query(new DownloadManager.Query().setFilterById(id));
    try {
      if (cursor != null && cursor.moveToFirst()) {
        downloadStatus = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
        reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON));
        got = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
        all = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
      }
    } finally {
      if (cursor != null) cursor.close();
    }
    synchronized (this) {
      if (closed || generation != pollGeneration || !"downloading".equals(status)) return;
      if (downloadStatus == -1) {
        // Removed outside the app (system Downloads UI).
        blockAuto(target.version);
        dropDownload();
        status = available != null ? "available" : "idle";
        changed();
        return;
      }
      if (downloadStatus == DownloadManager.STATUS_FAILED) {
        Release failed = target;
        dropDownload();
        if (reason == DownloadManager.ERROR_INSUFFICIENT_SPACE
            || reason == DownloadManager.ERROR_DEVICE_NOT_FOUND
            || reason == DownloadManager.ERROR_FILE_ERROR) {
          failStorage(failed);
        } else {
          fail("network");
        }
        return;
      }
      if (all > 0) total = all;
      if (downloadStatus == DownloadManager.STATUS_SUCCESSFUL) {
        got = total > 0 ? total : got;
      }
      if (got != received) {
        received = got;
        changed();
      }
      if (downloadStatus != DownloadManager.STATUS_SUCCESSFUL) {
        if (waitsForWifi() != waiting) changed();
        if (!foreground) return;
        long wait = downloadStatus == DownloadManager.STATUS_RUNNING ? POLL_MS : IDLE_POLL_MS;
        WORK.schedule(() -> poll(generation), wait, TimeUnit.MILLISECONDS);
        return;
      }
    }
    verifyDownloaded(generation);
  }

  private void verifyDownloaded(long generation) {
    Release release;
    synchronized (this) {
      if (closed || generation != pollGeneration) return;
      release = target;
    }
    File dir = updatesDir();
    boolean ok = release != null && dir != null && verify(release, downloadedFile(dir, release.version));
    synchronized (this) {
      if (closed || generation != pollGeneration || !"downloading".equals(status)) return;
      if (ok) {
        status = "ready";
        error = null;
      } else {
        if (release != null) blockAuto(release.version);
        dropDownload();
        status = "failed";
        error = "verify";
      }
      changed();
    }
  }

  // ---- verify + install ----

  private void installNow(Release release) {
    File dir = updatesDir();
    File file = release == null || dir == null ? null : downloadedFile(dir, release.version);
    // Checked again right before install: the file sits in storage other apps
    // may write to on older releases.
    boolean ok = file != null && verify(release, file);
    synchronized (this) {
      if (closed || !"installing".equals(status)) return;
      if (!ok) {
        if (release != null) blockAuto(release.version);
        dropDownload();
        status = "failed";
        error = "verify";
        changed();
        return;
      }
    }
    Intent intent;
    try {
      Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
      intent =
          new Intent(Intent.ACTION_VIEW)
              .setDataAndType(uri, FileSaveSessions.APK_MIME)
              .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
    } catch (IllegalArgumentException e) {
      synchronized (this) {
        if (!closed && "installing".equals(status)) fail("install");
      }
      return;
    }
    final Intent launch = intent;
    activity.runOnUiThread(
        () -> {
          synchronized (this) {
            if (closed || !"installing".equals(status)) return;
            try {
              activity.startActivity(launch);
              installerLaunched = true;
            } catch (RuntimeException e) {
              fail("install");
            }
          }
        });
  }

  @SuppressWarnings("deprecation")
  private boolean verify(Release release, File file) {
    try {
      if (!file.isFile()) return false;
      if (release.size > 0 && file.length() != release.size) return false;
      if (!release.digest.isEmpty() && !release.digest.equals(sha256(file))) return false;
      PackageManager packages = context.getPackageManager();
      int flags =
          Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
              ? PackageManager.GET_SIGNING_CERTIFICATES
              : PackageManager.GET_SIGNATURES;
      PackageInfo archive = packages.getPackageArchiveInfo(file.getAbsolutePath(), flags);
      if (archive == null || !context.getPackageName().equals(archive.packageName)) return false;
      if (!release.version.equals(archive.versionName)) return false;
      long expectedCode = AppUpdateVersion.versionCode(release.version);
      long archiveCode = PackageInfoCompat.getLongVersionCode(archive);
      if (expectedCode <= 0 || archiveCode != expectedCode) return false;
      PackageInfo current = packages.getPackageInfo(context.getPackageName(), flags);
      if (archiveCode <= PackageInfoCompat.getLongVersionCode(current)) {
        return false;
      }
      Set<Signature> signers = signers(archive);
      return !signers.isEmpty() && signers.equals(signers(current));
    } catch (Exception e) {
      return false;
    }
  }

  @SuppressWarnings("deprecation")
  private static Set<Signature> signers(PackageInfo info) {
    Signature[] list = null;
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      SigningInfo signing = info.signingInfo;
      if (signing != null) list = signing.getApkContentsSigners();
    } else {
      list = info.signatures;
    }
    return list == null ? new HashSet<>() : new HashSet<>(Arrays.asList(list));
  }

  private static String sha256(File file) throws Exception {
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    try (InputStream in = new FileInputStream(file)) {
      byte[] buffer = new byte[64 * 1024];
      int n;
      while ((n = in.read(buffer)) > 0) digest.update(buffer, 0, n);
    }
    StringBuilder hex = new StringBuilder();
    for (byte b : digest.digest()) hex.append(String.format("%02x", b));
    return hex.toString();
  }
}
