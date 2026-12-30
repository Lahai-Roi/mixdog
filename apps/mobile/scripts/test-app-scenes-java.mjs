// Runs MainActivity, MixdogReconnect and MixdogAppUpdater as they are against a
// stand-in for the Android classes they touch, with javac + java: scenes that
// need the activity's or the download's life cycle, not a device.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './require-jdk.mjs';

const app = join(dirname(dirname(fileURLToPath(import.meta.url))), 'android/app/src/main/java/io/mixdog/app');
const REAL = [
  'MainActivity',
  'MixdogReconnect',
  'MixdogAppUpdater',
  'ReconnectState',
  'NetworkSwitchTracker',
  'OriginPolicy',
  'NavigationPolicy',
  'WebViewInsets',
  'AppUpdateVersion',
  'FileSaveSessions',
];

/** Declaration of each stand-in, by its full name. */
const FAKES = {
  'org.json.JSONException': 'class JSONException extends Exception { public JSONException(String m) { super(m); } }',
  'org.json.JSONObject': String.raw`class JSONObject {
  final Map<String, Object> m = new LinkedHashMap<>();
  public JSONObject() {}
  public JSONObject(String s) throws JSONException {
    Object o = s.isEmpty() ? null : new Parser(s).value();
    if (!(o instanceof JSONObject)) throw new JSONException("not an object");
    m.putAll(((JSONObject) o).m);
  }
  public JSONObject put(String k, Object v) { m.put(k, v); return this; }
  public JSONObject put(String k, long v) { m.put(k, v); return this; }
  public JSONObject put(String k, boolean v) { m.put(k, v); return this; }
  public String getString(String k) throws JSONException {
    if (!m.containsKey(k)) throw new JSONException(k);
    return String.valueOf(m.get(k));
  }
  public String optString(String k) { return optString(k, ""); }
  public String optString(String k, String d) { return m.containsKey(k) ? String.valueOf(m.get(k)) : d; }
  public long optLong(String k, long d) { return m.containsKey(k) ? ((Number) m.get(k)).longValue() : d; }
  public boolean optBoolean(String k, boolean d) { return m.containsKey(k) ? (Boolean) m.get(k) : d; }
  public JSONArray optJSONArray(String k) { return (JSONArray) m.get(k); }
  static String text(Object o) { return o instanceof String ? "\"" + o + "\"" : String.valueOf(o); }
  public String toString() {
    StringJoiner out = new StringJoiner(",", "{", "}");
    m.forEach((k, v) -> out.add(text(k) + ":" + text(v)));
    return out.toString();
  }
  /** Enough JSON for what these classes store and read: no escapes, whole numbers. */
  static final class Parser {
    final String s;
    int i;
    Parser(String s) { this.s = s; }
    Object value() {
      char c = s.charAt(i++);
      if (c == '"') { int from = i; i = s.indexOf('"', i) + 1; return s.substring(from, i - 1); }
      if (c == '{') {
        JSONObject o = new JSONObject();
        while (s.charAt(i) != '}') { String k = (String) value(); i++; o.m.put(k, value()); if (s.charAt(i) == ',') i++; }
        i++;
        return o;
      }
      if (c == '[') {
        JSONArray a = new JSONArray();
        while (s.charAt(i) != ']') { a.items.add(value()); if (s.charAt(i) == ',') i++; }
        i++;
        return a;
      }
      int from = i - 1;
      while (i < s.length() && ",]}".indexOf(s.charAt(i)) < 0) i++;
      String word = s.substring(from, i);
      return word.equals("true") ? Boolean.TRUE : word.equals("false") ? Boolean.FALSE : (Object) Long.valueOf(word);
    }
  }
}`,
  'org.json.JSONArray': `class JSONArray {
  final List<Object> items = new ArrayList<>();
  JSONArray() {}
  public JSONArray(String s) throws JSONException { items.addAll(((JSONArray) new JSONObject.Parser(s).value()).items); }
  public int length() { return items.size(); }
  public JSONObject optJSONObject(int i) { return (JSONObject) items.get(i); }
}`,
  'android.net.Uri': `class Uri {
  final String s;
  Uri(String s) { this.s = s; }
  public static Uri parse(String s) { return new Uri(s); }
  public static String encode(String s) { return s == null ? "" : java.net.URLEncoder.encode(s, java.nio.charset.StandardCharsets.UTF_8); }
  public String toString() { return s; }
}`,
  'android.net.Network': 'class Network { public long getNetworkHandle() { return 1; } }',
  'android.net.NetworkCapabilities': `class NetworkCapabilities {
  public static final int TRANSPORT_CELLULAR = 0, TRANSPORT_WIFI = 1, TRANSPORT_ETHERNET = 3, TRANSPORT_VPN = 4;
  public static final int NET_CAPABILITY_INTERNET = 12, NET_CAPABILITY_VALIDATED = 16;
  public boolean hasTransport(int t) { return t == TRANSPORT_WIFI; }
  public boolean hasCapability(int c) { return true; }
}`,
  'android.net.NetworkRequest': `class NetworkRequest {
  public static class Builder { public Builder addCapability(int c) { return this; } public NetworkRequest build() { return new NetworkRequest(); } }
}`,
  'android.net.ConnectivityManager': `class ConnectivityManager {
  public static volatile boolean metered;
  public static class NetworkCallback {
    public void onAvailable(Network n) {}
    public void onCapabilitiesChanged(Network n, NetworkCapabilities c) {}
    public void onLost(Network n) {}
  }
  public boolean isActiveNetworkMetered() { return metered; }
  public NetworkCapabilities getNetworkCapabilities(Network n) { return new NetworkCapabilities(); }
  public void registerDefaultNetworkCallback(NetworkCallback c) {}
  public void registerNetworkCallback(NetworkRequest r, NetworkCallback c) {}
  public void unregisterNetworkCallback(NetworkCallback c) {}
}`,
  'android.os.Looper': 'class Looper { public static Looper getMainLooper() { return null; } }',
  'android.os.Handler': `class Handler {
  public Handler(Looper l) {}
  public boolean post(Runnable r) { r.run(); return true; }
  public boolean postDelayed(Runnable r, long d) { return true; }
  public void removeCallbacks(Runnable r) {}
}`,
  'android.os.Bundle': 'class Bundle {}',
  'android.os.PowerManager': 'class PowerManager { public boolean isInteractive() { return true; } }',
  'android.os.Build': `class Build {
  public static class VERSION { public static int SDK_INT = 34; }
  public static class VERSION_CODES { public static final int N = 24, O = 26, P = 28, VANILLA_ICE_CREAM = 35; }
}`,
  'android.provider.Settings':
    'class Settings { public static final String ACTION_MANAGE_UNKNOWN_APP_SOURCES = "sources"; }',
  'android.content.ActivityNotFoundException': 'class ActivityNotFoundException extends RuntimeException {}',
  'android.content.Intent': `class Intent {
  public static final String ACTION_VIEW = "view";
  public static final int FLAG_ACTIVITY_NEW_TASK = 1, FLAG_GRANT_READ_URI_PERMISSION = 2, FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY = 4;
  final Map<String, Object> extras = new HashMap<>();
  String action;
  android.net.Uri data;
  int flags;
  public Intent(Context c, Class<?> target) {}
  public Intent(String action) { this.action = action; }
  public Intent(String action, android.net.Uri data) { this.action = action; this.data = data; }
  public String getAction() { return action; }
  public android.net.Uri getData() { return data; }
  public int getFlags() { return flags; }
  public Intent addFlags(int f) { flags |= f; return this; }
  public Intent setDataAndType(android.net.Uri u, String t) { data = u; return this; }
  public Intent putExtra(String k, Object v) { extras.put(k, v); return this; }
  public String getStringExtra(String k) { return (String) extras.get(k); }
  public int getIntExtra(String k, int d) { return extras.containsKey(k) ? (Integer) extras.get(k) : d; }
  public void removeExtra(String k) { extras.remove(k); }
}`,
  'android.content.SharedPreferences': `class SharedPreferences {
  final Map<String, Object> m = new java.util.concurrent.ConcurrentHashMap<>();
  @SuppressWarnings("unchecked") private <T> T get(String k, T d) { return (T) m.getOrDefault(k, d); }
  public String getString(String k, String d) { return get(k, d); }
  public long getLong(String k, long d) { return get(k, d); }
  public boolean getBoolean(String k, boolean d) { return get(k, d); }
  public boolean contains(String k) { return m.containsKey(k); }
  public Editor edit() { return new Editor(); }
  public class Editor {
    public Editor putString(String k, String v) { m.put(k, v); return this; }
    public Editor putLong(String k, long v) { m.put(k, v); return this; }
    public Editor putBoolean(String k, boolean v) { m.put(k, v); return this; }
    public Editor remove(String k) { m.remove(k); return this; }
    public void apply() {}
    public boolean commit() { return true; }
  }
}`,
  'android.content.Context': `class Context {
  public static final String DOWNLOAD_SERVICE = "download", CONNECTIVITY_SERVICE = "connectivity";
  public static final int MODE_PRIVATE = 0;
  public static java.io.File files;
  static final SharedPreferences prefs = new SharedPreferences();
  static final android.app.DownloadManager downloads = new android.app.DownloadManager();
  public Context getApplicationContext() { return this; }
  public String getPackageName() { return "io.mixdog.app"; }
  public Object getSystemService(String n) { return n.equals(DOWNLOAD_SERVICE) ? downloads : new android.net.ConnectivityManager(); }
  public <T> T getSystemService(Class<T> c) {
    try { return c.getDeclaredConstructor().newInstance(); } catch (ReflectiveOperationException e) { throw new RuntimeException(e); }
  }
  public java.io.File getExternalFilesDir(String t) { return files; }
  public android.content.pm.PackageManager getPackageManager() { return new android.content.pm.PackageManager(); }
  public SharedPreferences getSharedPreferences(String n, int mode) { return prefs; }
  public Context createConfigurationContext(android.content.res.Configuration c) { return this; }
  public void startActivity(Intent i) {}
}`,
  'android.content.res.Configuration': 'class Configuration {}',
  'android.content.pm.Signature': 'class Signature {}',
  'android.content.pm.SigningInfo': `class SigningInfo {
  static final Signature OURS = new Signature();
  public Signature[] getApkContentsSigners() { return new Signature[] {OURS}; }
}`,
  'android.content.pm.PackageInfo': `class PackageInfo {
  public String packageName = "io.mixdog.app", versionName;
  public Signature[] signatures;
  public SigningInfo signingInfo = new SigningInfo();
}`,
  'android.content.pm.PackageManager': String.raw`class PackageManager {
  public static final int GET_SIGNING_CERTIFICATES = 1, GET_SIGNATURES = 2;
  public static class NameNotFoundException extends Exception {}
  static PackageInfo of(String version) { PackageInfo i = new PackageInfo(); i.versionName = version; return i; }
  public PackageInfo getPackageInfo(String n, int f) throws NameNotFoundException { return of("1.0.0"); }
  public PackageInfo getPackageArchiveInfo(String path, int f) { return of(path.replaceAll(".*freedog-|[.]apk$", "")); }
  public boolean canRequestPackageInstalls() { return true; }
}`,
  'android.database.Cursor': `interface Cursor extends java.io.Closeable {
  boolean moveToFirst();
  int getInt(int i);
  long getLong(int i);
  int getColumnIndexOrThrow(String n);
  void close();
}`,
  'android.app.NotificationManager': 'class NotificationManager { public void cancel(int id) {} }',
  'android.app.DownloadManager': String.raw`class DownloadManager {
  public static final int STATUS_PENDING = 1, STATUS_RUNNING = 2, STATUS_PAUSED = 4, STATUS_SUCCESSFUL = 8, STATUS_FAILED = 16;
  public static final int ERROR_FILE_ERROR = 1001, ERROR_INSUFFICIENT_SPACE = 1006, ERROR_DEVICE_NOT_FOUND = 1007;
  public static final String COLUMN_STATUS = "0", COLUMN_REASON = "1", COLUMN_BYTES_DOWNLOADED_SO_FAR = "2", COLUMN_TOTAL_SIZE_BYTES = "3";
  /** One download as the system keeps it: it runs while the network is one it may use, and stays as it is once finished. */
  static final class Entry {
    final boolean metered;
    volatile boolean finished;
    Entry(boolean metered) { this.metered = metered; }
    int status() {
      if (finished) return STATUS_SUCCESSFUL;
      return metered || !android.net.ConnectivityManager.metered ? STATUS_RUNNING : STATUS_PAUSED;
    }
  }
  static final Map<Long, Entry> entries = new java.util.concurrent.ConcurrentHashMap<>();
  public static void finishAll() { entries.values().forEach(e -> e.finished = true); }
  public static final java.util.concurrent.atomic.AtomicInteger queries = new java.util.concurrent.atomic.AtomicInteger();
  /** Each request: its version, and whether it may use mobile data. */
  public static final List<String> requests = new java.util.concurrent.CopyOnWriteArrayList<>();
  public static class Request {
    public static final int VISIBILITY_VISIBLE = 0;
    boolean metered = true;
    String file;
    public Request(android.net.Uri u) {}
    public Request setTitle(CharSequence t) { return this; }
    public Request setMimeType(String t) { return this; }
    public Request setNotificationVisibility(int v) { return this; }
    public Request setAllowedOverMetered(boolean b) { metered = b; return this; }
    public Request setDestinationInExternalFilesDir(android.content.Context c, String t, String p) { file = p; return this; }
  }
  public static class Query { long id; public Query setFilterById(long... ids) { id = ids[0]; return this; } }
  public long enqueue(Request r) {
    try { java.nio.file.Files.write(new java.io.File(android.content.Context.files, r.file).toPath(), new byte[] {1}); }
    catch (java.io.IOException e) { throw new RuntimeException(e); }
    requests.add(r.file.replaceAll(".*freedog-|[.]apk$", "") + (r.metered ? " any network" : " wifi"));
    entries.put((long) requests.size(), new Entry(r.metered));
    return requests.size();
  }
  public int remove(long... ids) { return entries.remove(ids[0]) == null ? 0 : 1; }
  public android.database.Cursor query(Query q) {
    queries.incrementAndGet();
    Entry entry = entries.get(q.id);
    return new android.database.Cursor() {
      public boolean moveToFirst() { return entry != null; }
      public int getInt(int i) { return i == 0 ? entry.status() : 0; }
      public long getLong(int i) { return i == 3 ? 1 : 0; }
      public int getColumnIndexOrThrow(String n) { return Integer.parseInt(n); }
      public void close() {}
    };
  }
}`,
  'android.app.Activity': `class Activity extends android.content.Context {
  private android.content.Intent intent;
  public final List<Boolean> toBack = new ArrayList<>();
  public android.content.Intent getIntent() { return intent; }
  public void setIntent(android.content.Intent i) { intent = i; }
  @SuppressWarnings("unchecked") public <T extends android.view.View> T findViewById(int id) { return null; }
  public android.view.Window getWindow() { return null; }
  public boolean isChangingConfigurations() { return false; }
  public boolean moveTaskToBack(boolean b) { return toBack.add(b); }
  public void runOnUiThread(Runnable r) { r.run(); }
  public void addContentView(android.view.View v, android.view.ViewGroup.LayoutParams p) {}
  public void onConfigurationChanged(android.content.res.Configuration c) {}
  protected void onNewIntent(android.content.Intent i) {}
  public void onResume() {}
  public void onPause() {}
  public void onStop() {}
  public void onDestroy() {}
  public void onTrimMemory(int l) {}
  public void onLowMemory() {}
  public void onRequestPermissionsResult(int c, String[] p, int[] r) {}
}`,
  'android.graphics.Color': `class Color {
  public static int parseColor(String s) { return 0; }
  public static int red(int c) { return 0; }
  public static int green(int c) { return 0; }
  public static int blue(int c) { return 0; }
}`,
  'android.view.View': `class View {
  public static final int VISIBLE = 0, GONE = 8;
  public int visibility;
  public Object getParent() { return null; }
  public void setBackgroundColor(int c) {}
  public void setVisibility(int v) { visibility = v; }
  public ViewGroup.LayoutParams getLayoutParams() { return null; }
  public void setLayoutParams(ViewGroup.LayoutParams p) {}
}`,
  'android.view.ViewGroup': `class ViewGroup extends View {
  public static class LayoutParams { public static final int MATCH_PARENT = -1; public LayoutParams(int w, int h) {} }
  public static class MarginLayoutParams extends LayoutParams {
    public int leftMargin, topMargin, rightMargin, bottomMargin;
    public MarginLayoutParams(int w, int h) { super(w, h); }
    public void setMargins(int l, int t, int r, int b) {}
  }
}`,
  'android.view.Window': `class Window {
  public void setStatusBarColor(int c) {}
  public void setNavigationBarColor(int c) {}
  public View getDecorView() { return null; }
}`,
  'android.view.LayoutInflater': `class LayoutInflater {
  public static LayoutInflater from(android.content.Context c) { return new LayoutInflater(); }
  public View inflate(int id, ViewGroup g) { return new View(); }
}`,
  'android.webkit.WebViewClient': 'class WebViewClient {}',
  'android.webkit.DownloadListener': 'interface DownloadListener {}',
  'android.webkit.CookieManager': `class CookieManager {
  private static final CookieManager INSTANCE = new CookieManager();
  public static CookieManager getInstance() { return INSTANCE; }
  public void flush() {}
}`,
  'android.webkit.WebHistoryItem': `class WebHistoryItem {
  private final String url;
  public WebHistoryItem(String u) { this.url = u; }
  public String getUrl() { return url; }
}`,
  'android.webkit.WebBackForwardList': `class WebBackForwardList {
  private final WebHistoryItem current;
  public WebBackForwardList(String u) { this.current = u == null ? null : new WebHistoryItem(u); }
  public WebHistoryItem getCurrentItem() { return current; }
}`,
  'android.webkit.WebView': `class WebView extends android.view.View {
  public final List<String> loads = new ArrayList<>();
  public String url;
  public String getUrl() { return url; }
  public WebBackForwardList copyBackForwardList() { return new WebBackForwardList(url); }
  public void loadUrl(String u) { url = u; loads.add(u); }
  public boolean canGoBack() { return false; }
  public boolean canGoBackOrForward(int n) { return false; }
  public void goBack() {}
  public void goBackOrForward(int n) {}
  public void setDownloadListener(DownloadListener l) {}
  public void evaluateJavascript(String s, java.util.function.Consumer<String> result) {}
}`,
  'androidx.activity.OnBackPressedCallback':
    'abstract class OnBackPressedCallback { public OnBackPressedCallback(boolean on) {} public abstract void handleOnBackPressed(); }',
  'androidx.activity.OnBackPressedDispatcher':
    'class OnBackPressedDispatcher { public void addCallback(Object owner, OnBackPressedCallback c) {} }',
  'androidx.core.content.ContextCompat':
    'class ContextCompat { public static int getColor(android.content.Context c, int id) { return 0; } }',
  'androidx.core.content.FileProvider':
    'class FileProvider { public static android.net.Uri getUriForFile(android.content.Context c, String a, java.io.File f) { return android.net.Uri.parse("file"); } }',
  'androidx.core.content.pm.PackageInfoCompat':
    'class PackageInfoCompat { public static long getLongVersionCode(android.content.pm.PackageInfo i) { return io.mixdog.app.Scenes.versionCode(i.versionName); } }',
  'androidx.core.graphics.Insets': 'class Insets { public int left, top, right, bottom; }',
  'androidx.core.view.ViewCompat': `class ViewCompat {
  public interface OnApply { WindowInsetsCompat apply(android.view.View v, WindowInsetsCompat i); }
  public static void setOnApplyWindowInsetsListener(android.view.View v, OnApply l) {}
  public static void requestApplyInsets(android.view.View v) {}
}`,
  'androidx.core.view.WindowInsetsCompat': `class WindowInsetsCompat {
  public static final WindowInsetsCompat CONSUMED = null;
  public static class Type { public static int systemBars() { return 1; } public static int displayCutout() { return 2; } public static int ime() { return 4; } }
  public androidx.core.graphics.Insets getInsets(int t) { return null; }
}`,
  'androidx.core.view.WindowCompat':
    'class WindowCompat { public static WindowInsetsControllerCompat getInsetsController(android.view.Window w, android.view.View v) { return null; } }',
  'androidx.core.view.WindowInsetsControllerCompat':
    'class WindowInsetsControllerCompat { public void setAppearanceLightStatusBars(boolean b) {} public void setAppearanceLightNavigationBars(boolean b) {} }',
  'androidx.webkit.WebViewFeature': `class WebViewFeature {
  public static final String WEB_MESSAGE_LISTENER = "listener";
  public static boolean isFeatureSupported(String f) { return false; }
}`,
  'androidx.webkit.WebViewCompat': `class WebViewCompat {
  public interface Message { String getData(); }
  public interface Listener { void on(android.webkit.WebView v, Message m, android.net.Uri origin, boolean main, Object reply); }
  public static void addWebMessageListener(android.webkit.WebView v, String n, Set<String> origins, Listener l) {}
}`,
  'com.getcapacitor.android.R': 'class R { public static class id { public static final int webview = 1; } }',
  'com.getcapacitor.Bridge': `class Bridge {
  public final android.webkit.WebView webView = new android.webkit.WebView();
  public android.webkit.WebView getWebView() { return webView; }
  public String getLocalUrl() { return "https://localhost"; }
  public void setWebViewClient(android.webkit.WebViewClient c) {}
}`,
  'com.getcapacitor.BridgeActivity': `class BridgeActivity extends android.app.Activity {
  private Bridge bridge;
  /** The links Capacitor's App plugin was handed. */
  public final List<String> links = new ArrayList<>();
  public Bridge getBridge() { return bridge; }
  protected void onCreate(android.os.Bundle saved) { load(); }
  protected void load() {
    bridge = new Bridge();
    bridge.webView.loadUrl("https://localhost");
    onNewIntent(getIntent());
  }
  protected void onNewIntent(android.content.Intent i) {
    if (android.content.Intent.ACTION_VIEW.equals(i.getAction()) && i.getData() != null) links.add(i.getData().toString());
  }
  public androidx.activity.OnBackPressedDispatcher getOnBackPressedDispatcher() { return new androidx.activity.OnBackPressedDispatcher(); }
}`,
  'io.mixdog.app.R': `class R {
  public static class color { public static final int mixdogBand = 1, mixdogWebViewSurface = 2, mixdogWebViewBand = 3; }
  public static class layout { public static final int mixdog_reconnect = 1; }
}`,
  'io.mixdog.app.MixdogOrigins':
    'class MixdogOrigins { static Set<String> saved(android.content.Context c) { return Collections.singleton("https://relay.example.com"); } }',
  'io.mixdog.app.MixdogDownloads':
    'class MixdogDownloads implements android.webkit.DownloadListener { MixdogDownloads(MainActivity a) {} }',
  'io.mixdog.app.MixdogWebViewClient':
    'class MixdogWebViewClient extends android.webkit.WebViewClient { static MixdogReconnect reconnect; MixdogWebViewClient(MainActivity a, com.getcapacitor.Bridge b, MixdogReconnect r) { reconnect = r; } }',
  'io.mixdog.app.MixdogNativeHost': `class MixdogNativeHost {
  static final int PERMISSION_REQUEST = 1;
  MixdogNativeHost(MainActivity a) {}
  static void notifyWeb() {}
  void register(android.webkit.WebView v) {}
  void onNetworkChanged() {}
  void onResume() {}
  void onPause() {}
  void onBackground() {}
  void onTrimMemory(int l) {}
  void onLowMemory() {}
  void onDestroy() {}
  void onPermissionResult() {}
}`,
  'io.mixdog.app.MixdogNotifications': `class MixdogNotifications {
  static final String EXTRA_ACTION = "action", EXTRA_ACTION_ID = "id", EXTRA_HOST = "host", EXTRA_SESSION = "session";
  static final String EXTRA_APPROVAL = "approval", EXTRA_NOTIFICATION_ID = "notification";
  static void ensureChannel(android.content.Context c) {}
}`,
  'io.mixdog.app.MixdogPushStore': `class MixdogPushStore {
  static final List<String> actions = new ArrayList<>();
  static void addAction(android.content.Context c, String id, String action, String session, String approval, String host) { actions.add(action); }
}`,
};

const SCENES = String.raw`class Scenes {
  static int failures = 0;
  static void eq(Object actual, Object expected, String label) {
    if (!Objects.equals(actual, expected)) { failures++; System.out.println("FAIL " + label + ": " + actual + " != " + expected); }
  }
  public static long versionCode(String version) { return AppUpdateVersion.versionCode(version); }

  static final String PC = "https://relay.example.com/d/abc/", PICKER = "https://localhost/?manage=1", LINK = "mixdog://pair?link=x";
  static Intent link() { return new Intent(Intent.ACTION_VIEW, Uri.parse(LINK)); }
  static Intent allow() {
    return new Intent("allow").putExtra(MixdogNotifications.EXTRA_ACTION, "allow").putExtra(MixdogNotifications.EXTRA_SESSION, "s1");
  }
  static MainActivity launched(Intent intent, android.os.Bundle saved) {
    MainActivity activity = new MainActivity();
    activity.setIntent(intent);
    activity.onCreate(saved);
    activity.onResume();
    return activity;
  }
  /** The app in the background on a PC's page, then a pairing link tapped elsewhere: what is loaded for it. */
  static List<String> linkOver(boolean failing) {
    MainActivity activity = launched(new Intent("main"), null);
    android.webkit.WebView page = activity.getBridge().getWebView();
    page.loadUrl(PC);
    MixdogReconnect reconnect = MixdogWebViewClient.reconnect;
    reconnect.onPageStarted(PC);
    if (failing) reconnect.onLoadError(PC, -2);
    else reconnect.onPageFinished(PC);
    activity.onPause();
    page.loads.clear();
    activity.onNewIntent(link());
    activity.onResume();
    eq(activity.links, Arrays.asList(LINK), "Capacitor has the link");
    return page.loads;
  }
  static void activityScenes() {
    String pickerFromPc = PICKER + "&from=" + Uri.encode(PC);
    eq(linkOver(false), Arrays.asList(pickerFromPc), "a pairing link over an open PC page shows the pairing screen");
    eq(linkOver(true), Arrays.asList(pickerFromPc), "a pairing link over a failing PC page is not taken back by its reload");
    MainActivity started = launched(link(), null);
    eq(started.getBridge().getWebView().loads, Arrays.asList("https://localhost"), "a link that starts the app stays on the bundled screen");
    MainActivity onPicker = launched(new Intent("main"), null);
    onPicker.onNewIntent(link());
    eq(onPicker.getBridge().getWebView().loads, Arrays.asList("https://localhost"), "a link on the bundled screen loads nothing");

    launched(allow(), null);
    eq(MixdogPushStore.actions, Arrays.asList("allow"), "Allow that starts the app is taken");
    launched(allow(), new android.os.Bundle());
    launched(allow().addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY), null);
    eq(MixdogPushStore.actions, Arrays.asList("allow"), "a restored activity or one reopened from Recents takes it no second time");
    eq(launched(link(), new android.os.Bundle()).links, new ArrayList<String>(), "nor an old pairing link");
  }

  static volatile String latest = "1.0.1";
  static volatile int lookups;
  static URLConnection github(URL url) {
    return new HttpURLConnection(url) {
      public void connect() {}
      public void disconnect() {}
      public boolean usingProxy() { return false; }
      public int getResponseCode() { lookups++; return latest == null ? 500 : 200; }
      public InputStream getInputStream() {
        String tag = "mobile-v" + latest, name = "Freedog-" + latest + ".apk";
        String asset = "{\"name\":\"" + name + "\",\"size\":1,\"browser_download_url\":\"https://github.com/Lahai-Roi/mixdog/releases/download/" + tag + "/" + name + "\"}";
        return new ByteArrayInputStream(("[{\"tag_name\":\"" + tag + "\",\"assets\":[" + asset + "]}]").getBytes());
      }
    };
  }
  static String told(MixdogAppUpdater updater) throws Exception {
    JSONObject state = updater.get(false);
    return state.optString("status") + " " + state.optString("version") + (state.optBoolean("waiting", false) ? " waiting" : "");
  }
  static void until(Callable<Boolean> done, String label) throws Exception {
    long limit = System.nanoTime() + 10_000_000_000L;
    while (!done.call()) {
      if (System.nanoTime() > limit) { eq("never", "in time", label); return; }
      Thread.sleep(5);
    }
  }
  static void toldBecomes(MixdogAppUpdater updater, String expected, String label) throws Exception {
    long limit = System.nanoTime() + 3_000_000_000L;
    while (!told(updater).equals(expected) && System.nanoTime() < limit) Thread.sleep(5);
    eq(told(updater), expected, label);
  }
  static void requests(String label, String... expected) { eq(DownloadManager.requests, Arrays.asList(expected), label); }

  static void updaterScenes() throws Exception {
    ConnectivityManager.metered = true;
    java.util.concurrent.atomic.AtomicInteger changes = new java.util.concurrent.atomic.AtomicInteger();
    MixdogAppUpdater updater = new MixdogAppUpdater(new MainActivity(), changes::incrementAndGet);
    updater.onResume();
    toldBecomes(updater, "available 1.0.1 waiting", "a download held for Wi-Fi is told as an update to start");
    requests("the automatic download never asks for mobile data", "1.0.1 wifi");

    int asked = lookups;
    updater.get(true);
    until(() -> lookups > asked, "a check asked for while it waits reaches GitHub");
    toldBecomes(updater, "available 1.0.1 waiting", "nothing newer: it goes on waiting");
    requests("and is not fetched again", "1.0.1 wifi");

    // Wi-Fi arrives before the next poll, the user taps, and it is gone again: the page hears of it.
    ConnectivityManager.metered = false;
    eq(updater.start().optString("status"), "downloading", "with Wi-Fi there the tap finds it downloading");
    ConnectivityManager.metered = true;
    int heard = changes.get();
    updater.onPause();
    updater.onResume();
    until(() -> changes.get() > heard, "the page is told that it waits again");
    eq(told(updater), "available 1.0.1 waiting", "and offers it again");
    requests("nothing was thrown away meanwhile", "1.0.1 wifi");

    // It finished on Wi-Fi between two polls.
    DownloadManager.finishAll();
    updater.start();
    requests("a finished download is not thrown away for one over mobile data", "1.0.1 wifi");
    updater.onPause();
    updater.onResume();
    toldBecomes(updater, "ready 1.0.1", "it is ready to install");

    int before = lookups;
    updater.get(false);
    eq(lookups, before, "a background check leaves a finished download alone");
    updater.get(true);
    until(() -> lookups > before, "a check asked for with a download ready reaches GitHub");
    toldBecomes(updater, "ready 1.0.1", "nothing newer: still ready to install");
    latest = null;
    updater.get(true);
    until(() -> updater.get(false).optString("lastCheckError").equals("network"), "a failed check says so");
    toldBecomes(updater, "ready 1.0.1", "and keeps the download");

    latest = "1.0.2";
    updater.get(true);
    toldBecomes(updater, "available 1.0.2 waiting", "a newer release replaces the older download");
    requests("again for Wi-Fi only", "1.0.1 wifi", "1.0.2 wifi");
    updater.start();
    requests("the user's own start may use mobile data", "1.0.1 wifi", "1.0.2 wifi", "1.0.2 any network");
    eq(told(updater), "downloading 1.0.2", "and is told as a download");

    updater.onPause();
    Thread.sleep(400);
    int polls = DownloadManager.queries.get();
    Thread.sleep(700);
    eq(DownloadManager.queries.get(), polls, "nothing polls in the background");
  }

  public static void main(String[] args) throws Exception {
    Context.files = new File(args[0]);
    URL.setURLStreamHandlerFactory(protocol -> protocol.equals("https") ? new URLStreamHandler() {
      protected URLConnection openConnection(URL url) { return github(url); }
    } : null);
    activityScenes();
    updaterScenes();
    if (failures > 0) System.exit(1);
    System.out.println("activity intents + app updater scenes (java): ok");
    System.exit(0);
  }
}`;

const dir = mkdtempSync(join(tmpdir(), 'mixdog-scenes-'));
try {
  const sources = [];
  const add = (name, body, imports = '') => {
    const at = name.lastIndexOf('.');
    const file = join(dir, 'src', ...name.split('.')) + '.java';
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `package ${name.slice(0, at)};\nimport java.util.*;\n${imports}public ${body}\n`);
    sources.push(file);
  };
  for (const [name, body] of Object.entries(FAKES)) add(name, body);
  add(
    'io.mixdog.app.Scenes',
    SCENES,
    'import java.io.*;\nimport java.net.*;\nimport java.util.concurrent.Callable;\nimport org.json.*;\n' +
      'import android.app.DownloadManager;\nimport android.content.*;\nimport android.net.*;\n'
  );
  for (const name of REAL) {
    const file = join(dir, 'src/io/mixdog/app', `${name}.java`);
    cpSync(join(app, `${name}.java`), file);
    sources.push(file);
  }
  const files = join(dir, 'files');
  mkdirSync(files);
  execFileSync('javac', ['-encoding', 'UTF-8', '-Xlint:-options', '-d', join(dir, 'out'), ...sources], {
    stdio: 'inherit',
  });
  execFileSync('java', ['-cp', join(dir, 'out'), 'io.mixdog.app.Scenes', files], { stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
