package io.mixdog.app;

import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Pair;
import android.webkit.MimeTypeMap;
import android.webkit.WebView;
import androidx.core.view.ContentInfoCompat;
import androidx.core.view.ViewCompat;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;
/**
 * Images, sounds and videos the user hands the page from outside it: the one a keyboard offers from
 * the clipboard, a drop, and the clipboard's image on the page's own request. Each reaches the page
 * as a `mixdognativeimage` window event (shared/native-app.ts `NativeImageEvent`), which the
 * composer attaches like a chosen file. Text goes on to the WebView untouched.
 */
final class MixdogImagePaste {
  static final String EVENT = "mixdognativeimage";
  /** Images and every sound and video type of the composer's table (shared/media-formats.ts). */
  private static final String[] TYPES = {
    "image/*",
    "audio/*",
    "video/*",
    "application/ogg",
    "application/mp4",
    "application/x-matroska"
  };

  /**
   * One byte over the largest file the composer takes (MAX_PROMPT_FILE_BYTES): it refuses the file
   * in its own words, and no more of it is held in memory.
   */
  private static final int READ_LIMIT_BYTES = 20 * 1024 * 1024 + 1;

  private static final int MAX_CLIP_IMAGES = 10;
  private static final int MAX_QUEUED_IMAGES = 16;
  private static final int DOWNSCALE_TRIGGER_BYTES = 1536 * 1024;
  private static final int MAX_DIMENSION = 2048;
  private static final int JPEG_QUALITY = 85;

  /** Asked right before a script runs: false once the page it was meant for is gone. */
  interface DeliveryGuard {
    boolean allow();
  }

  /** Runs a script in the page (MixdogNativeHost.evaluate). */
  interface Page {
    void evaluate(String script, DeliveryGuard guard);
  }
  private static final class PreparedImage {
    final byte[] bytes;
    final String mimeType;

    PreparedImage(byte[] bytes, String mimeType) {
      this.bytes = bytes;
      this.mimeType = mimeType;
    }
  }

  private final MainActivity activity;
  private final Page page;
  private final ExecutorService reader =
      Executors.newSingleThreadExecutor(
          runnable -> new Thread(runnable, "mixdog-image-paste"));
  private final AtomicLong generation = new AtomicLong(0);
  private final AtomicInteger pending = new AtomicInteger(0);
  private volatile boolean closed;

  MixdogImagePaste(MainActivity activity, Page page) {
    this.activity = activity;
    this.page = page;
  }
  void attach(WebView webView) {
    ViewCompat.setOnReceiveContentListener(
        webView,
        TYPES,
        (view, payload) -> {
          Pair<ContentInfoCompat, ContentInfoCompat> split =
              payload.partition(item -> item.getUri() != null);
          if (split.first != null) deliver(split.first.getClip());
          return split.second;
        });
  }

  void reset() {
    generation.incrementAndGet();
  }

  void close() {
    closed = true;
    generation.incrementAndGet();
    reader.shutdown();
  }
  /** Whether the clipboard holds an image. Reads its description alone: nothing is pasted. */
  boolean clipboardHasImage() {
    ClipboardManager clipboard = activity.getSystemService(ClipboardManager.class);
    ClipDescription description = clipboard == null ? null : clipboard.getPrimaryClipDescription();
    return description != null && description.hasMimeType("image/*");
  }

  /** The clipboard's files of `TYPES` go to the page; false when it holds none. */
  boolean pasteClipboard() {
    ClipboardManager clipboard = activity.getSystemService(ClipboardManager.class);
    ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
    return clip != null && deliver(clip);
  }

  /**
   * Each file of `clip` is opened here, while the grant that came with it holds, and read off the
   * UI thread. False when none of its items is one of `TYPES` that opens.
   */
  private boolean deliver(ClipData clip) {
    if (closed) return false;
    long gen = generation.get();
    ContentResolver resolver = activity.getContentResolver();
    boolean any = false;
    int queued = 0;
    for (int i = 0; i < clip.getItemCount() && queued < MAX_CLIP_IMAGES; i++) {
      if (closed || generation.get() != gen) break;
      Uri uri = clip.getItemAt(i).getUri();
      if (uri == null) continue;
      String type;
      InputStream stream;
      try {
        type = resolver.getType(uri);
        if (type == null || !taken(type)) continue;
        if (pending.get() >= MAX_QUEUED_IMAGES) break;
        stream = resolver.openInputStream(uri);
      } catch (Exception e) {
        continue;
      }
      if (stream == null) continue;
      if (closed || generation.get() != gen) {
        closeQuietly(stream);
        break;
      }
      if (pending.incrementAndGet() > MAX_QUEUED_IMAGES) {
        pending.decrementAndGet();
        closeQuietly(stream);
        break;
      }
      boolean handedOff = false;
      try {
        String name = type.startsWith("image/") ? null : mediaName(resolver, uri, type);
        reader.execute(
            () -> {
              try {
                send(stream, name, type, gen);
              } finally {
                pending.decrementAndGet();
              }
            });
        handedOff = true;
        any = true;
        queued++;
      } catch (RejectedExecutionException ignored) {
        pending.decrementAndGet();
      } finally {
        if (!handedOff) closeQuietly(stream);
      }
    }
    return any;
  }

  private static boolean taken(String type) {
    for (String entry : TYPES) if (ClipDescription.compareMimeTypes(type, entry)) return true;
    return false;
  }

  /** The name a sound or video has where it comes from; a nameless one is named by type. */
  private static String mediaName(ContentResolver resolver, Uri uri, String type) {
    String[] columns = {OpenableColumns.DISPLAY_NAME};
    try (Cursor row = resolver.query(uri, columns, null, null, null)) {
      if (row != null && row.moveToFirst() && !row.isNull(0)) return row.getString(0);
    } catch (Exception ignored) {
      // Its provider names no file.
    }
    String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(type);
    return extension == null ? "media" : "media." + extension;
  }

  /** `name` is null for an image, which is named by the type it is sent as. */
  private void send(InputStream stream, String name, String type, long gen) {
    try (InputStream in = stream) {
      if (closed || generation.get() != gen) return;
      byte[] raw = readBounded(in, gen);
      if (raw == null || raw.length == 0 || closed || generation.get() != gen) return;

      PreparedImage prepared = name == null ? prepareImage(raw, type) : new PreparedImage(raw, type);
      raw = null;
      if (closed || generation.get() != gen) return;

      String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(prepared.mimeType);
      String image = "image." + (extension == null ? "png" : extension);
      JSONObject detail =
          new JSONObject()
              .put("name", name == null ? image : name)
              .put("type", prepared.mimeType)
              .put("data", Base64.encodeToString(prepared.bytes, Base64.NO_WRAP));
      if (closed || generation.get() != gen) return;
      page.evaluate(
          "window.dispatchEvent(new CustomEvent('" + EVENT + "',{detail:" + detail + "}))",
          () -> !closed && generation.get() == gen);
    } catch (Exception ignored) {
      // The file could not be read: nothing is attached.
    }
  }

  /** What `in` holds, up to READ_LIMIT_BYTES of it; null once the page it is for is gone. */
  private byte[] readBounded(InputStream in, long gen) throws IOException {
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    byte[] block = new byte[64 * 1024];
    int left = READ_LIMIT_BYTES;
    int read;
    while (left > 0 && (read = in.read(block, 0, Math.min(block.length, left))) != -1) {
      if (closed || generation.get() != gen) return null;
      bytes.write(block, 0, read);
      left -= read;
    }
    return bytes.toByteArray();
  }

  private static PreparedImage prepareImage(byte[] raw, String originalType) {
    String mime = normalizeMime(originalType);
    // One cut at the read limit is not whole: the composer refuses it by its size.
    if (raw.length >= READ_LIMIT_BYTES || !isStaticRasterCandidate(mime, raw)) {
      return new PreparedImage(raw, originalType);
    }
    int orientation =
        ("image/jpeg".equals(mime) || "image/jpg".equals(mime)) ? readJpegExifOrientation(raw) : 1;
    BitmapFactory.Options bounds = new BitmapFactory.Options();
    bounds.inJustDecodeBounds = true;
    BitmapFactory.decodeByteArray(raw, 0, raw.length, bounds);
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      return new PreparedImage(raw, originalType);
    }
    boolean swapped = orientation >= 5 && orientation <= 8;
    int logicalWidth = swapped ? bounds.outHeight : bounds.outWidth;
    int logicalHeight = swapped ? bounds.outWidth : bounds.outHeight;
    boolean tooLargeBytes = raw.length > DOWNSCALE_TRIGGER_BYTES;
    boolean tooLargeDims = logicalWidth > MAX_DIMENSION || logicalHeight > MAX_DIMENSION;
    if (!tooLargeBytes && !tooLargeDims) {
      return new PreparedImage(raw, originalType);
    }

    int sampleSize = 1;
    while ((logicalWidth / sampleSize) > MAX_DIMENSION
        || (logicalHeight / sampleSize) > MAX_DIMENSION) {
      sampleSize *= 2;
    }

    BitmapFactory.Options decodeOptions = new BitmapFactory.Options();
    decodeOptions.inSampleSize = sampleSize;
    Bitmap bitmap = null;
    Bitmap oriented = null;
    try {
      bitmap = BitmapFactory.decodeByteArray(raw, 0, raw.length, decodeOptions);
      if (bitmap == null) {
        return new PreparedImage(raw, originalType);
      }
      oriented = applyExifOrientation(bitmap, orientation);
      if (oriented != bitmap) {
        bitmap.recycle();
        bitmap = null;
      }
      boolean keepAlpha =
          oriented.hasAlpha() && !("image/jpeg".equals(mime) || "image/jpg".equals(mime));
      Bitmap.CompressFormat format =
          keepAlpha ? Bitmap.CompressFormat.PNG : Bitmap.CompressFormat.JPEG;
      String outMime = keepAlpha ? "image/png" : "image/jpeg";
      int quality = keepAlpha ? 100 : JPEG_QUALITY;

      ByteArrayOutputStream encoded = new ByteArrayOutputStream();
      if (!oriented.compress(format, quality, encoded)) {
        return new PreparedImage(raw, originalType);
      }
      byte[] outBytes = encoded.toByteArray();
      if (!tooLargeDims && outBytes.length >= raw.length) {
        return new PreparedImage(raw, originalType);
      }
      return new PreparedImage(outBytes, outMime);
    } finally {
      if (oriented != null && oriented != bitmap) oriented.recycle();
      if (bitmap != null) bitmap.recycle();
    }
  }

  private static Bitmap applyExifOrientation(Bitmap bitmap, int orientation) {
    if (orientation <= 1 || orientation > 8) return bitmap;
    Matrix matrix = new Matrix();
    switch (orientation) {
      case 2:
        matrix.setScale(-1f, 1f);
        break;
      case 3:
        matrix.setRotate(180f);
        break;
      case 4:
        matrix.setScale(1f, -1f);
        break;
      case 5:
        matrix.setRotate(90f);
        matrix.postScale(-1f, 1f);
        break;
      case 6:
        matrix.setRotate(90f);
        break;
      case 7:
        matrix.setRotate(-90f);
        matrix.postScale(-1f, 1f);
        break;
      case 8:
        matrix.setRotate(-90f);
        break;
      default:
        return bitmap;
    }
    Bitmap transformed =
        Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
    return transformed == null ? bitmap : transformed;
  }

  private static int readJpegExifOrientation(byte[] data) {
    if (data.length < 4 || (data[0] & 0xFF) != 0xFF || (data[1] & 0xFF) != 0xD8) return 1;
    int offset = 2;
    while (offset < data.length) {
      if ((data[offset] & 0xFF) != 0xFF) break;
      while (offset < data.length && (data[offset] & 0xFF) == 0xFF) offset++;
      if (offset >= data.length) break;
      int marker = data[offset++] & 0xFF;
      if (marker == 0xD9 || marker == 0xDA) break; // EOI or SOS
      if (marker == 0x00 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
      if (offset + 2 > data.length) break;
      int segmentLength = readUInt16(data, offset, false);
      if (segmentLength < 2 || offset + segmentLength > data.length) break;
      if (marker == 0xE1 && segmentLength >= 16) {
        int payloadStart = offset + 2;
        int payloadEnd = offset + segmentLength;
        if (data[payloadStart] == 'E'
            && data[payloadStart + 1] == 'x'
            && data[payloadStart + 2] == 'i'
            && data[payloadStart + 3] == 'f'
            && data[payloadStart + 4] == 0
            && data[payloadStart + 5] == 0) {
          int orientation = parseTiffOrientation(data, payloadStart + 6, payloadEnd);
          if (orientation >= 1 && orientation <= 8) return orientation;
        }
      }
      offset += segmentLength;
    }
    return 1;
  }

  private static int parseTiffOrientation(byte[] data, int tiffStart, int tiffEnd) {
    if (tiffStart + 8 > tiffEnd) return 1;
    boolean littleEndian;
    if (data[tiffStart] == 'I' && data[tiffStart + 1] == 'I') littleEndian = true;
    else if (data[tiffStart] == 'M' && data[tiffStart + 1] == 'M') littleEndian = false;
    else return 1;
    if (readUInt16(data, tiffStart + 2, littleEndian) != 42) return 1;
    long ifdOffset = readUInt32(data, tiffStart + 4, littleEndian);
    if (ifdOffset < 8 || tiffStart + ifdOffset + 2 > tiffEnd) return 1;
    int ifdStart = (int) (tiffStart + ifdOffset);
    int entryCount = readUInt16(data, ifdStart, littleEndian);
    for (int i = 0; i < entryCount; i++) {
      int entry = ifdStart + 2 + i * 12;
      if (entry + 12 > tiffEnd) break;
      int tag = readUInt16(data, entry, littleEndian);
      if (tag == 0x0112) {
        int type = readUInt16(data, entry + 2, littleEndian);
        long count = readUInt32(data, entry + 4, littleEndian);
        if (type == 3 && count == 1) {
          int orientation = readUInt16(data, entry + 8, littleEndian);
          return orientation >= 1 && orientation <= 8 ? orientation : 1;
        }
        return 1;
      }
    }
    return 1;
  }

  private static int readUInt16(byte[] data, int offset, boolean littleEndian) {
    int b0 = data[offset] & 0xFF;
    int b1 = data[offset + 1] & 0xFF;
    return littleEndian ? (b0 | (b1 << 8)) : ((b0 << 8) | b1);
  }

  private static long readUInt32(byte[] data, int offset, boolean littleEndian) {
    long b0 = data[offset] & 0xFFL;
    long b1 = data[offset + 1] & 0xFFL;
    long b2 = data[offset + 2] & 0xFFL;
    long b3 = data[offset + 3] & 0xFFL;
    return littleEndian
        ? (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24))
        : ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3);
  }

  private static String normalizeMime(String type) {
    int semi = type.indexOf(';');
    String base = semi >= 0 ? type.substring(0, semi) : type;
    return base.trim().toLowerCase(Locale.ROOT);
  }

  private static boolean isStaticRasterCandidate(String mime, byte[] raw) {
    if ("image/jpeg".equals(mime) || "image/jpg".equals(mime)) {
      return true;
    }
    if ("image/png".equals(mime)) {
      return !isAnimatedPng(raw);
    }
    return "image/webp".equals(mime) && !isAnimatedWebp(raw);
  }

  private static boolean isAnimatedPng(byte[] data) {
    if (data.length < 8) return false;
    if ((data[0] & 0xFF) != 0x89
        || data[1] != 0x50
        || data[2] != 0x4E
        || data[3] != 0x47
        || data[4] != 0x0D
        || data[5] != 0x0A
        || data[6] != 0x1A
        || data[7] != 0x0A) {
      return false;
    }
    int offset = 8;
    while (offset + 12 <= data.length) {
      long chunkLen = readUInt32(data, offset, false);
      if (data[offset + 4] == 'a'
          && data[offset + 5] == 'c'
          && data[offset + 6] == 'T'
          && data[offset + 7] == 'L') {
        return true;
      }
      if ((data[offset + 4] == 'I'
              && data[offset + 5] == 'D'
              && data[offset + 6] == 'A'
              && data[offset + 7] == 'T')
          || (data[offset + 4] == 'I'
              && data[offset + 5] == 'E'
              && data[offset + 6] == 'N'
              && data[offset + 7] == 'D')) {
        return false;
      }
      long next = offset + 12L + chunkLen;
      if (next <= offset || next > data.length) return false;
      offset = (int) next;
    }
    return false;
  }
  private static boolean isAnimatedWebp(byte[] data) {
    if (data.length < 21) return false;
    if (data[0] != 'R' || data[1] != 'I' || data[2] != 'F' || data[3] != 'F') return false;
    if (data[8] != 'W' || data[9] != 'E' || data[10] != 'B' || data[11] != 'P') return false;
    if (data[12] == 'V' && data[13] == 'P' && data[14] == '8' && data[15] == 'X') {
      return (data[20] & 0x02) != 0;
    }
    return false;
  }

  private static void closeQuietly(InputStream stream) {
    try {
      stream.close();
    } catch (IOException ignored) {
      // Ignore close failures on skipped streams.
    }
  }
}
