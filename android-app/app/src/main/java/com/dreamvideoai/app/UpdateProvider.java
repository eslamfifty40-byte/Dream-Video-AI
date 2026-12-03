package com.dreamvideoai.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * Serves the self-update APK downloaded into the app's PRIVATE cache
 * (cacheDir/updates/) to the Android package installer.
 *
 * The project deliberately uses no AndroidX (android.useAndroidX=false),
 * so instead of androidx FileProvider this tiny framework ContentProvider
 * hands the installer a read-only file descriptor for exactly one file:
 * the update APK in the private cache. It is not exported; the installer
 * only ever gets access through the per-URI read grant on the install
 * intent. Nothing here can reach any other file: the requested name is
 * reduced to its basename and re-checked against the updates directory.
 */
public class UpdateProvider extends ContentProvider {

    static final String AUTHORITY = "com.dreamvideoai.app.updates";
    static final String UPDATE_FILE_NAME = "DreamVideoAI-update.apk";

    static File updateFile(android.content.Context context) {
        File dir = new File(context.getCacheDir(), "updates");
        return new File(dir, UPDATE_FILE_NAME);
    }

    static Uri updateUri() {
        return Uri.parse("content://" + AUTHORITY + "/" + UPDATE_FILE_NAME);
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        if (getContext() == null) {
            throw new FileNotFoundException("no context");
        }
        String name = Uri.decode(uri.getLastPathSegment());
        if (name == null) {
            throw new FileNotFoundException("bad uri");
        }
        // Basename only — no path traversal out of the updates folder.
        name = new File(name).getName();
        File target = new File(new File(getContext().getCacheDir(), "updates"), name);
        try {
            String updatesDir = new File(getContext().getCacheDir(), "updates")
                .getCanonicalPath();
            if (!target.getCanonicalPath().startsWith(updatesDir)) {
                throw new FileNotFoundException("outside updates dir");
            }
        } catch (java.io.IOException e) {
            throw new FileNotFoundException("path check failed");
        }
        if (!target.isFile()) {
            throw new FileNotFoundException("not found: " + name);
        }
        return target;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode)
            throws FileNotFoundException {
        if (mode != null && !mode.equals("r") && !mode.equals("rb")) {
            throw new FileNotFoundException("read-only provider");
        }
        File file = resolve(uri);
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        String name = uri.getLastPathSegment();
        if (name != null && name.endsWith(".apk")) {
            return "application/vnd.android.package-archive";
        }
        String ext = MimeTypeMap.getFileExtensionFromUrl(uri.toString());
        String type = ext == null ? null
            : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return type != null ? type : "application/octet-stream";
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection,
                        String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection,
                      String[] selectionArgs) {
        return 0;
    }
}
