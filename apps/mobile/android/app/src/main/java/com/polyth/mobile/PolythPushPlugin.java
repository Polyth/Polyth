package com.polyth.mobile;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.messaging.FirebaseMessaging;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * The Android owner of FCM registration and the sealed-content key. JS can
 * request semantic enable/disable/status/open operations; it receives the FCM
 * token only to register it with the page's own server over Polyth Link, which
 * sends through Polyth's push service. The private content key never leaves.
 */
@CapacitorPlugin(
    name = "PolythPush",
    permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public final class PolythPushPlugin extends Plugin {
    static final String ACTIVITY_CHANNEL = "polyth_activity";
    static final String ATTENTION_CHANNEL = "polyth_attention";
    /** One-off spoken clips: the channel is silent and the app plays the file,
     * because a channel per clip would pile up in system settings. */
    static final String VOICE_CHANNEL = "polyth_voice";
    /** Voice cues: approved phrases a push names as `data.sound`. Each
     * installed cue has its own channel, because a channel's sound is fixed;
     * a one-shot clip is a file only. */
    private static final String SOUND_DIRECTORY = "notification-sounds";
    private static final String SOUND_PREFIX = "polyth-cue-";
    private static final String SOUND_PATTERN = "^polyth-cue-[0-9a-f]{20}\\.wav$";
    private static final String SOUND_CHANNEL_PREFIX = "polyth_cue_";
    private static final int MAX_SOUND_BYTES = 2 * 1024 * 1024;
    private static final int MAX_SOUNDS = 64;
    private static final int MAX_SOUND_LABEL = 80;
    private static final String STORE = "polyth_native_push_secure";
    private static final String KEY_ALIAS = "polyth-native-push-v1";
    private static final String KEY_PENDING = "pending-open";
    private static final String KEY_MAPPING = "mapping/";
    private static final String KEY_SEEN = "seen-notification-ids";
    private static final String KEY_PERMISSION_REQUESTED = "notification-permission-requested";
    private static final int MAX_SEEN = 128;
    private static final int MAX_TAG_LENGTH = 128;
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();
    private static final AtomicReference<String> FOREGROUND_MAPPING = new AtomicReference<>();
    /** Raised on the page's `window` when a tap is its to claim. It carries nothing. */
    private static final String PENDING_OPEN_EVENT = "polythNativePushOpen";
    /** How long the page on screen has to claim a tap before the hub takes it. */
    private static final long LIVE_PAGE_CLAIM_MS = 3_000;
    /** The tapped notification a workspace page has claimed and not yet settled. */
    private static final AtomicReference<String> CLAIMED_OPEN = new AtomicReference<>();
    private static final AtomicReference<String> LATEST_PROVIDER_TOKEN = new AtomicReference<>();
    /** The one-shot clip playing now; the reference also keeps it from being collected. */
    private static final AtomicReference<MediaPlayer> VOICE_PLAYER = new AtomicReference<>();
    private final AtomicReference<JSONObject> permissionInput = new AtomicReference<>();

    private SecureStore secure;

    private static final class PushFailure extends Exception {
        PushFailure(String code) { super(code); }
    }

    private static boolean opaque(String value) {
        return value != null && value.matches("[A-Za-z0-9._:-]{1,160}");
    }

    private static boolean subscriptionId(String value) {
        return value != null && value.matches("sub_[A-Za-z0-9_-]{22}");
    }

    private static boolean tag(String value) {
        return value != null && value.length() <= MAX_TAG_LENGTH && value.matches("[A-Za-z0-9._:-]{1,128}");
    }

    private static boolean notificationId(String value) {
        try { UUID.fromString(value); return true; } catch (Exception ignored) { return false; }
    }

    private static boolean pushKind(String value) {
        return "completed".equals(value) || "failed".equals(value) || "question".equals(value)
            || "permission".equals(value) || "subagent".equals(value)
            || "mention".equals(value) || "message".equals(value) || "reminder".equals(value);
    }

    private boolean bundled(PluginCall call) {
        return PolythLinkOrigin.isBundledOrigin(PolythLinkOrigin.currentUrl(getBridge()));
    }

    /** The exact Polyth Link loopback proxy can invoke only this semantic
     * contract. Raw provider/identity operations are not plugin methods. */
    private boolean semanticReader(PluginCall call) {
        String url = PolythLinkOrigin.currentUrl(getBridge());
        return PolythLinkOrigin.isBundledOrigin(url) || PolythLinkPlugin.ownsCurrentProxy(getContext(), url);
    }

    private boolean requireBundled(PluginCall call) {
        if (bundled(call)) return true;
        call.reject("forbidden", "forbidden");
        return false;
    }

    private boolean requireSemanticReader(PluginCall call) {
        if (semanticReader(call)) return true;
        call.reject("forbidden", "forbidden");
        return false;
    }

    @Override public void load() {
        secure = new SecureStore(getContext());
        // Current token may have arrived before the plugin was constructed.
        String token = LATEST_PROVIDER_TOKEN.get();
        if (token != null) rotateProviderToken(getContext(), token);
    }

    @PluginMethod public void getStatus(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        JSObject result = new JSObject();
        if (!BuildConfig.POLYTH_FCM_CONFIGURED) {
            result.put("state", "unavailable"); result.put("reason", "firebase-not-configured"); call.resolve(result); return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            // Fresh Android 13+ installs are also DENIED at the framework
            // level. Keep the point-of-use Enable action reachable until the
            // app has actually asked the user once.
            if (permissionRequested(getContext())) {
                result.put("state", "denied"); result.put("reason", "permission-denied");
            } else {
                result.put("state", "disabled");
            }
            call.resolve(result); return;
        }
        try {
            JSONObject mapping = secure.foregroundMapping(FOREGROUND_MAPPING.get());
            if (mapping == null) { result.put("state", "disabled"); }
            else {
                // The current registration, re-sent on foreground so a rotated FCM token reaches the server.
                result.put("state", "enabled"); result.put("subscriptionId", mapping.optString("subscriptionId"));
                result.put("platform", "android"); result.put("providerToken", mapping.optString("providerToken"));
                // With its content key's public half, or the re-send would register the subscription without one.
                String contentPublic = mapping.optString("contentPublic", "");
                String contentAuth = mapping.optString("contentAuth", "");
                if (!contentPublic.isEmpty() && !contentAuth.isEmpty()) {
                    result.put("contentKey", new JSObject().put("p256dh", contentPublic).put("auth", contentAuth));
                }
            }
        } catch (Exception ignored) {
            result.put("state", "failed"); result.put("reason", "registration-failed");
        }
        call.resolve(result);
    }

    @PluginMethod public void enable(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        if (!BuildConfig.POLYTH_FCM_CONFIGURED) { call.reject("firebase-not-configured", "firebase-not-configured"); return; }
        JSONObject input;
        try { input = currentInput(getContext(), call.getString("accountId")); }
        catch (Exception ignored) { call.reject("push-binding-invalid", "push-binding-invalid"); return; }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            if (!permissionInput.compareAndSet(null, input)) { call.reject("push-enabling", "push-enabling"); return; }
            markPermissionRequested(getContext());
            requestPermissionForAlias("notifications", call, "notificationPermissionResult");
            return;
        }
        beginEnable(call, input);
    }

    @PermissionCallback public void notificationPermissionResult(PluginCall call) {
        JSONObject input = permissionInput.getAndSet(null);
        if (getPermissionState("notifications") != PermissionState.GRANTED) {
            call.reject("permission-denied", "permission-denied"); return;
        }
        if (input == null || !semanticReader(call) || !activeInput(getContext(), input)) {
            call.reject("push-binding-invalid", "push-binding-invalid"); return;
        }
        beginEnable(call, input);
    }

    private void beginEnable(PluginCall call, JSONObject input) {
        ensureChannels(getContext());
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            if (!task.isSuccessful() || task.getResult() == null || task.getResult().isEmpty()) {
                call.reject("push-unavailable", "push-unavailable"); return;
            }
            final String providerToken = task.getResult();
            EXECUTOR.execute(() -> {
                try {
                    if (!activeInput(getContext(), input)) throw new PushFailure("push-binding-invalid");
                    // Filed locally under a device-made id; the page registers it with its server.
                    byte[] id = new byte[16];
                    new SecureRandom().nextBytes(id);
                    JSONObject mapping = new JSONObject(input.toString())
                        .put("subscriptionId", "sub_" + Base64.encodeToString(id, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING))
                        .put("providerToken", providerToken);
                    JSObject result = new JSObject();
                    result.put("subscriptionId", mapping.getString("subscriptionId"));
                    result.put("platform", "android");
                    result.put("providerToken", providerToken);
                    // Sealed content key: lives and dies with this mapping. A
                    // generation failure only means generic notification text.
                    try {
                        PolythSealedPush.ContentKey contentKey = PolythSealedPush.generate();
                        mapping.put("contentPrivate", PolythSealedPush.base64Url(contentKey.pkcs8Private));
                        mapping.put("contentPublic", PolythSealedPush.base64Url(contentKey.publicPoint));
                        mapping.put("contentAuth", PolythSealedPush.base64Url(contentKey.auth));
                        result.put("contentKey", new JSObject()
                            .put("p256dh", PolythSealedPush.base64Url(contentKey.publicPoint))
                            .put("auth", PolythSealedPush.base64Url(contentKey.auth)));
                    } catch (Exception ignored) {
                        mapping.remove("contentPrivate"); mapping.remove("contentPublic"); mapping.remove("contentAuth");
                    }
                    String subscription = mapping.getString("subscriptionId");
                    secure.put(KEY_MAPPING + subscription, mapping);
                    // Explicit re-enable replaces this connection/account's
                    // prior mapping; the server keeps one registration per device.
                    for (JSONObject prior : secure.mappings()) {
                        if (subscription.equals(prior.optString("subscriptionId"))
                            || !mapping.getString("connectionId").equals(prior.optString("connectionId"))
                            || !mapping.getString("accountId").equals(prior.optString("accountId"))) continue;
                        secure.remove(KEY_MAPPING + prior.getString("subscriptionId"));
                    }
                    call.resolve(result);
                } catch (Exception ignored) { call.reject("push-registration-failed", "push-registration-failed"); }
            });
        });
    }

    @PluginMethod public void disable(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        String accountId = call.getString("accountId");
        if (!opaque(accountId)) { call.reject("push-binding-invalid", "push-binding-invalid"); return; }
        JSONObject input;
        try { input = currentInput(getContext(), accountId); }
        catch (Exception ignored) { call.reject("push-disable-failed", "push-disable-failed"); return; }
        EXECUTOR.execute(() -> {
            try {
                if (!activeInput(getContext(), input)) throw new PushFailure("push-binding-invalid");
                // The page unregisters with its server; this forgets the local mapping.
                JSONObject mapping = secure.currentMapping(input);
                if (mapping != null) secure.remove(KEY_MAPPING + mapping.getString("subscriptionId"));
                call.resolve(new JSObject().put("ok", true));
            } catch (Exception ignored) { call.reject("push-disable-failed", "push-disable-failed"); }
        });
    }

    @PluginMethod public void consumePendingOpen(PluginCall call) {
        // Only the bundled Connection Hub may consume cross-server routing.
        // Loopback server content can manage its own semantic push state, but
        // cannot race the hub and discard or inspect another server's tap.
        if (!requireBundled(call)) return;
        try {
            JSONObject pending = secure.take(KEY_PENDING);
            JSObject result = new JSObject();
            if (pending != null) {
                result.put("connectionId", pending.optString("connectionId"));
                result.put("accountId", pending.optString("accountId"));
                result.put("notificationId", pending.optString("notificationId"));
                String actionId = pending.optString("actionId");
                if (PolythSealedPush.actionId(actionId)) result.put("actionId", actionId);
            }
            call.resolve(result);
        } catch (Exception ignored) { call.resolve(new JSObject()); }
    }

    /** The workspace page of the tapped notification's own server reads the id
     * where it is, with no trip through the hub. Only the id leaves, and only
     * to the exact active proxy of the connection the tap belongs to, for the
     * account it names: any other page gets nothing and cannot discard the
     * tap, which stays for the hub. The tap stays stored until the page
     * settles it, so a page that is loaded again meanwhile can ask once more. */
    @PluginMethod public void claimPendingOpen(PluginCall call) {
        String accountId = call.getString("accountId");
        if (!opaque(accountId)) { call.reject("push-binding-invalid", "push-binding-invalid"); return; }
        JSObject result = new JSObject();
        try {
            JSONObject pending = secure.get(KEY_PENDING);
            if (pending != null && livePageServes(getContext(), getBridge(), pending.optString("connectionId"))
                && accountId.equals(pending.optString("accountId")) && notificationId(pending.optString("notificationId"))) {
                String id = pending.optString("notificationId").toLowerCase(java.util.Locale.ROOT);
                CLAIMED_OPEN.set(id);
                result.put("notificationId", id);
                String actionId = pending.optString("actionId");
                if (PolythSealedPush.actionId(actionId)) result.put("actionId", actionId);
            }
        } catch (Exception ignored) { }
        call.resolve(result);
    }

    /** The page is done with the tap it claimed (its chat is open, or the
     * server refused the row). Only that tap is forgotten: one stored since,
     * or one this page was never handed, stays. */
    @PluginMethod public void settlePendingOpen(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        String id = call.getString("notificationId");
        if (!notificationId(id)) { call.reject("push-binding-invalid", "push-binding-invalid"); return; }
        String settled = id.toLowerCase(java.util.Locale.ROOT);
        try {
            if (CLAIMED_OPEN.compareAndSet(settled, null)) {
                JSONObject pending = secure.get(KEY_PENDING);
                if (pending != null && settled.equals(pending.optString("notificationId"))) secure.remove(KEY_PENDING);
            }
        } catch (Exception ignored) { }
        call.resolve();
    }

    @PluginMethod public void setForeground(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        String accountId = call.getString("accountId");
        if (!opaque(accountId)) { call.reject("push-binding-invalid", "push-binding-invalid"); return; }
        JSONObject input;
        try { input = currentInput(getContext(), accountId); }
        catch (Exception ignored) { call.reject("host-identity-unavailable", "host-identity-unavailable"); return; }
        EXECUTOR.execute(() -> {
            try {
                if (!activeInput(getContext(), input)) throw new PushFailure("host-identity-unavailable");
                String key = input.getString("connectionId") + "\0" + accountId;
                if (call.getBoolean("active", false)) FOREGROUND_MAPPING.set(key);
                else FOREGROUND_MAPPING.compareAndSet(key, null);
                call.resolve();
            } catch (Exception ignored) { call.reject("host-identity-unavailable", "host-identity-unavailable"); }
        });
    }

    @PluginMethod public void getSounds(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        EXECUTOR.execute(() -> call.resolve(new JSObject().put("supported", true).put("sounds", installedSounds(getContext()))));
    }

    /** Makes the installed clips exactly the listed ones: new clips are written,
     * listed ones are kept, every other `polyth-cue-*` file is deleted, and so
     * is every cue channel not named by a listed cue (a `oneShot` entry gets
     * none). The whole list is validated before anything changes. */
    @PluginMethod public void setSounds(PluginCall call) {
        if (!requireSemanticReader(call)) return;
        JSArray entries = call.getArray("sounds");
        if (entries == null || entries.length() > MAX_SOUNDS) { call.reject("push-sound-invalid", "push-sound-invalid"); return; }
        EXECUTOR.execute(() -> {
            try {
                // One entry per name; a clip shared by two kinds is attention if either is.
                Map<String, SoundEntry> listed = new LinkedHashMap<>();
                for (int index = 0; index < entries.length(); index++) {
                    JSONObject entry = entries.getJSONObject(index);
                    String name = entry.optString("name");
                    if (!soundName(name)) throw new PushFailure("push-sound-invalid");
                    SoundEntry sound = listed.get(name);
                    if (sound == null) { sound = new SoundEntry(); listed.put(name, sound); }
                    sound.attention |= entry.optBoolean("attention", false);
                    sound.cue |= !entry.optBoolean("oneShot", false);
                    String label = entry.optString("label").trim();
                    if (sound.label == null && !label.isEmpty()) sound.label = label.substring(0, Math.min(label.length(), MAX_SOUND_LABEL));
                    if (entry.has("data")) sound.clip = soundClip(entry.getString("data"));
                }
                Context context = getContext();
                File directory = soundDirectory(context);
                if (!directory.isDirectory() && !directory.mkdirs()) throw new PushFailure("push-sound-failed");
                for (Map.Entry<String, SoundEntry> item : listed.entrySet()) {
                    File target = new File(directory, item.getKey());
                    if (item.getValue().clip != null && !target.isFile()) writeSound(directory, target, item.getValue().clip);
                    if (item.getValue().cue && target.isFile()) installSoundChannel(context, target, item.getValue());
                }
                Set<String> cues = new java.util.HashSet<>();
                for (Map.Entry<String, SoundEntry> item : listed.entrySet()) if (item.getValue().cue) cues.add(item.getKey());
                removeStaleSounds(context, listed.keySet(), cues);
                call.resolve(new JSObject().put("sounds", installedSounds(context)));
            } catch (PushFailure failure) {
                call.reject(failure.getMessage(), failure.getMessage());
            } catch (Exception ignored) { call.reject("push-sound-failed", "push-sound-failed"); }
        });
    }

    private static final class SoundEntry {
        boolean attention;
        /** Listed at least once as a cue, not only as a one-shot. */
        boolean cue;
        String label;
        byte[] clip;
    }

    private static boolean soundName(String value) {
        return value != null && value.matches(SOUND_PATTERN);
    }

    /** `polyth_cue_<20hex>` for a valid cue name. */
    private static String soundChannelId(String name) {
        return SOUND_CHANNEL_PREFIX + name.substring(SOUND_PREFIX.length(), name.length() - ".wav".length());
    }

    /** A decoded RIFF/WAVE clip within the size limit. */
    private static byte[] soundClip(String encoded) throws PushFailure {
        if (encoded.length() > (MAX_SOUND_BYTES + 2) / 3 * 4) throw new PushFailure("push-sound-invalid");
        byte[] clip;
        try { clip = Base64.decode(encoded, Base64.DEFAULT); }
        catch (IllegalArgumentException ignored) { throw new PushFailure("push-sound-invalid"); }
        if (clip.length < 12 || clip.length > MAX_SOUND_BYTES
            || !"RIFF".equals(new String(clip, 0, 4, StandardCharsets.US_ASCII))
            || !"WAVE".equals(new String(clip, 8, 4, StandardCharsets.US_ASCII))) throw new PushFailure("push-sound-invalid");
        return clip;
    }

    private static File soundDirectory(Context context) {
        return new File(context.getFilesDir(), SOUND_DIRECTORY);
    }

    private static JSArray installedSounds(Context context) {
        JSArray sounds = new JSArray();
        String[] files = soundDirectory(context).list();
        if (files == null) return sounds;
        java.util.Arrays.sort(files);
        for (String file : files) if (soundName(file)) sounds.put(file);
        return sounds;
    }

    private static void writeSound(File directory, File target, byte[] clip) throws Exception {
        File temporary = File.createTempFile(SOUND_PREFIX, ".tmp", directory);
        try {
            try (FileOutputStream output = new FileOutputStream(temporary)) {
                output.write(clip);
                output.getFD().sync();
            }
            if (!temporary.renameTo(target)) throw new PushFailure("push-sound-failed");
        } finally { temporary.delete(); }
    }

    /** The clip's content URI, readable by the system UI that plays it. The
     * grant ends at reboot, so it is renewed on every sync and every push. */
    private static Uri soundUri(Context context, File file) {
        Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
        context.grantUriPermission("com.android.systemui", uri, android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return uri;
    }

    private static void installSoundChannel(Context context, File file, SoundEntry sound) {
        Uri uri = soundUri(context, file);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(soundChannelId(file.getName()),
            sound.label != null ? sound.label : "Polyth voice",
            sound.attention ? NotificationManager.IMPORTANCE_HIGH : NotificationManager.IMPORTANCE_DEFAULT);
        channel.setSound(uri, new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        channel.enableVibration(true);
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    private static void removeStaleSounds(Context context, Set<String> keep, Set<String> cues) {
        File[] files = soundDirectory(context).listFiles();
        if (files != null) {
            for (File file : files) {
                if (file.getName().startsWith(SOUND_PREFIX) && !keep.contains(file.getName())) file.delete();
            }
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        Set<String> channels = new java.util.HashSet<>();
        for (String name : cues) channels.add(soundChannelId(name));
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (NotificationChannel channel : manager.getNotificationChannels()) {
            if (channel.getId().startsWith(SOUND_CHANNEL_PREFIX) && !channels.contains(channel.getId())) {
                manager.deleteNotificationChannel(channel.getId());
            }
        }
    }

    /** Pull identities from the saved Polyth Link secret, never caller input.
     * `connectionId` is the pinned host endpoint id in the Link contract. */
    private static JSONObject currentInput(Context context, String accountId) throws Exception {
        String connectionId = context.getSharedPreferences("polyth_link_state", Context.MODE_PRIVATE).getString("last_connection_id", null);
        if (!opaque(connectionId) || !opaque(accountId)) throw new PushFailure("host-identity-unavailable");
        if (!PolythLinkRust.isAvailable()) throw new PushFailure("host-identity-unavailable");
        byte[] secret = LinkIdentityStore.load(context, connectionId);
        if (secret == null) throw new PushFailure("host-identity-unavailable");
        try {
            String deviceId = PolythLinkRust.identityEndpointId(secret);
            if (!opaque(deviceId)) throw new PushFailure("host-identity-unavailable");
            return new JSONObject().put("connectionId", connectionId).put("hostEndpointId", connectionId).put("deviceEndpointId", deviceId).put("accountId", accountId);
        } finally { java.util.Arrays.fill(secret, (byte) 0); }
    }

    private static boolean activeInput(Context context, JSONObject input) {
        return input.optString("connectionId").equals(
            context.getSharedPreferences("polyth_link_state", Context.MODE_PRIVATE).getString("last_connection_id", null)
        );
    }

    static void onProviderToken(Context context, String providerToken) {
        if (providerToken == null || providerToken.isEmpty()) return;
        LATEST_PROVIDER_TOKEN.set(providerToken);
        rotateProviderToken(context, providerToken);
    }

    private static void rotateProviderToken(Context context, String providerToken) {
        EXECUTOR.execute(() -> {
            try {
                // Kept locally; the page re-registers it with its server on the next foreground.
                SecureStore store = new SecureStore(context);
                for (JSONObject mapping : store.mappings()) {
                    if (providerToken.equals(mapping.optString("providerToken"))) continue;
                    store.put(KEY_MAPPING + mapping.getString("subscriptionId"), mapping.put("providerToken", providerToken));
                }
            } catch (Exception ignored) { }
        });
    }

    static void receiveMessage(Context context, Map<String, String> data) {
        try {
            if (!"1".equals(data.get("version")) || !subscriptionId(data.get("subscriptionId"))
                || !notificationId(data.get("notificationId")) || !pushKind(data.get("kind")) || !tag(data.get("tag"))) return;
            SecureStore store = new SecureStore(context);
            JSONObject mapping = store.get(KEY_MAPPING + data.get("subscriptionId"));
            if (mapping == null) return;
            // Receipt is not an open. The only durable navigation state is
            // written by recordTap after a user taps the system notification.
            if ((mapping.getString("connectionId") + "\0" + mapping.getString("accountId")).equals(FOREGROUND_MAPPING.get())) return;
            ensureChannels(context);
            String kind = data.get("kind");
            // A person waiting on a reply is attention, like a question; so is
            // a reminder the person asked for.
            String channel = ("failed".equals(kind) || "question".equals(kind) || "permission".equals(kind)
                || "mention".equals(kind) || "message".equals(kind) || "reminder".equals(kind)) ? ATTENTION_CHANNEL : ACTIVITY_CHANNEL;
            String title = "Polyth";
            String body;
            switch (data.get("kind")) {
                case "completed": body = "A task completed"; break;
                case "failed": body = "A task needs attention"; break;
                case "question": body = "A task has a question"; break;
                case "permission": body = "A task needs permission"; break;
                case "mention": body = "Someone mentioned you"; break;
                case "message": body = "New message"; break;
                case "reminder": body = "You have a reminder"; break;
                default: body = "A delegated task changed";
            }
            String sealed = data.get("sealed");
            List<PolythSealedPush.Action> actions = new ArrayList<>();
            if (sealed != null && !sealed.isEmpty()) {
                PolythSealedPush.Content opened = openSealed(mapping, sealed);
                if (opened != null) { title = opened.title; body = opened.body; actions = opened.actions; }
            }
            android.content.Intent intent = new android.content.Intent(context, MainActivity.class)
                .putExtra("polyth.nativePushOpen", true)
                .putExtra("polyth.nativePush.version", "1")
                .putExtra("polyth.nativePush.subscriptionId", data.get("subscriptionId"))
                .putExtra("polyth.nativePush.notificationId", data.get("notificationId"))
                .putExtra("polyth.nativePush.kind", data.get("kind"))
                .putExtra("polyth.nativePush.tag", data.get("tag"))
                .addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP | android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP);
            android.app.PendingIntent tap = android.app.PendingIntent.getActivity(context, data.get("notificationId").hashCode(), intent, android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            // A voice cue installed on this phone replaces the kind's channel.
            Uri cue = installedCue(context, data.get("sound"));
            if (cue != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) channel = soundChannelId(data.get("sound"));
            // A one-shot clip has no channel: a silent one, and the app plays it.
            File voice = cue == null ? installedOneShot(context, data.get("sound")) : null;
            if (voice != null) channel = VOICE_CHANNEL;
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channel)
                .setSmallIcon(com.polyth.mobile.R.drawable.ic_stat_polyth).setContentTitle(title).setContentText(body).setAutoCancel(true).setContentIntent(tap);
            // Every button opens the app: Android has no process-independent
            // authenticated request path, so a "background" button is an
            // "open" one here and the page performs the action.
            for (PolythSealedPush.Action action : actions) {
                android.content.Intent actionIntent = new android.content.Intent(intent)
                    .putExtra("polyth.nativePush.actionId", action.id);
                android.app.PendingIntent press = android.app.PendingIntent.getActivity(
                    context, (data.get("notificationId") + "\0" + action.id).hashCode(), actionIntent,
                    android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
                builder.addAction(0, action.title, press);
            }
            // Before channels (Android 7) the notification carries the sound.
            if (cue != null && Build.VERSION.SDK_INT < Build.VERSION_CODES.O) builder.setSound(cue);
            manager.notify(data.get("tag"), data.get("notificationId").hashCode(), builder.build());
            // After the notification, so playback can never cost it.
            if (voice != null) playVoice(context, voice);
        } catch (Exception ignored) { }
    }

    /** The URI of the named cue when its file (and, from Android 8, its
     * channel) is installed; otherwise null, and the kind's channel is used.
     * A cue never costs the notification: any failure is null too. */
    private static Uri installedCue(Context context, String name) {
        try {
            if (!soundName(name)) return null;
            File file = new File(soundDirectory(context), name);
            if (!file.isFile()) return null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && context.getSystemService(NotificationManager.class).getNotificationChannel(soundChannelId(name)) == null) return null;
            return soundUri(context, file);
        } catch (Exception ignored) { return null; }
    }

    /** The named one-shot clip: from Android 8, an installed file with no cue
     * channel. Older systems play any installed clip as a cue. Any failure is
     * null, and the kind's channel is used. */
    private static File installedOneShot(Context context, String name) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !soundName(name)) return null;
            File file = new File(soundDirectory(context), name);
            if (!file.isFile()
                || context.getSystemService(NotificationManager.class).getNotificationChannel(soundChannelId(name)) != null) return null;
            return file;
        } catch (Exception ignored) { return null; }
    }

    /** Whether the phone would make a sound for the voice channel now: no Do Not
     * Disturb, ringer on, and the person has not silenced or blocked it. */
    private static boolean voiceAudible(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(VOICE_CHANNEL);
        return manager.getCurrentInterruptionFilter() == NotificationManager.INTERRUPTION_FILTER_ALL
            && context.getSystemService(AudioManager.class).getRingerMode() == AudioManager.RINGER_MODE_NORMAL
            && manager.areNotificationsEnabled()
            && channel != null && channel.getImportance() >= NotificationManager.IMPORTANCE_DEFAULT;
    }

    /** Plays a one-shot clip once, replacing one still playing. */
    private static void playVoice(Context context, File file) {
        MediaPlayer player = null;
        try {
            if (!voiceAudible(context)) return;
            player = new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build());
            player.setDataSource(file.getAbsolutePath());
            player.setOnCompletionListener(PolythPushPlugin::releaseVoice);
            player.setOnErrorListener((failed, what, extra) -> { releaseVoice(failed); return true; });
            player.prepare();
            MediaPlayer previous = VOICE_PLAYER.getAndSet(player);
            if (previous != null) previous.release();
            player.start();
        } catch (Exception ignored) {
            if (player != null) releaseVoice(player);
        }
    }

    private static void releaseVoice(MediaPlayer player) {
        VOICE_PLAYER.compareAndSet(player, null);
        player.release();
    }

    /** Sealed text for this mapping's device key, or null (generic text). */
    private static PolythSealedPush.Content openSealed(JSONObject mapping, String sealed) {
        try {
            byte[] privateKey = PolythSealedPush.base64UrlDecode(mapping.optString("contentPrivate"));
            byte[] publicKey = PolythSealedPush.base64UrlDecode(mapping.optString("contentPublic"));
            byte[] auth = PolythSealedPush.base64UrlDecode(mapping.optString("contentAuth"));
            if (privateKey == null || publicKey == null || auth == null) return null;
            return PolythSealedPush.openContent(sealed, privateKey, publicKey, auth);
        } catch (Exception ignored) { return null; }
    }

    /** Validated local notification tap (or the matching FCM tray extras).
     * Provider receipt alone never writes KEY_PENDING. */
    static boolean recordTap(Context context, android.content.Intent intent) {
        try {
            String prefix = intent.getBooleanExtra("polyth.nativePushOpen", false) ? "polyth.nativePush." : "";
            String version = intent.getStringExtra(prefix + "version");
            String subscription = intent.getStringExtra(prefix + "subscriptionId");
            String id = intent.getStringExtra(prefix + "notificationId");
            String kind = intent.getStringExtra(prefix + "kind");
            String payloadTag = intent.getStringExtra(prefix + "tag");
            if (!"1".equals(version) || !subscriptionId(subscription) || !notificationId(id) || !pushKind(kind) || !tag(payloadTag)) return false;
            // Only a pressed notification button carries an action; an older stored entry has none.
            String actionId = prefix.isEmpty() ? null : intent.getStringExtra(prefix + "actionId");
            boolean pressed = PolythSealedPush.actionId(actionId);
            // Auto-cancel covers only a tap on the notification itself: a pressed
            // button would leave it, buttons and all, in the shade. Cleared before
            // the seen check, so pressing a leftover one again still removes it.
            if (pressed) {
                NotificationManager manager = context.getSystemService(NotificationManager.class);
                if (manager != null) manager.cancel(payloadTag, id.hashCode());
            }
            SecureStore store = new SecureStore(context);
            JSONObject mapping = store.get(KEY_MAPPING + subscription);
            if (mapping == null || seen(context, id)) return false;
            JSONObject pending = new JSONObject()
                .put("connectionId", mapping.getString("connectionId"))
                .put("accountId", mapping.getString("accountId"))
                .put("notificationId", id.toLowerCase(java.util.Locale.ROOT));
            if (pressed) pending.put("actionId", actionId);
            store.put(KEY_PENDING, pending);
            CLAIMED_OPEN.set(null);
            return true;
        } catch (Exception ignored) { return false; }
    }

    /** A tap for the server whose workspace page is on screen is offered to
     * that page, which claims the id and opens the chat in place. Replacing a
     * live page with the hub cost a reconnect and a second full page load to
     * arrive at the same chat. False when the page on screen is not that
     * server's; a page that does not claim in time goes to the hub after all. */
    static boolean offerPendingOpenToLivePage(Context context, Bridge bridge, Runnable returnToHub) {
        try {
            JSONObject pending = new SecureStore(context).get(KEY_PENDING);
            if (pending == null || !livePageServes(context, bridge, pending.optString("connectionId"))) return false;
            String id = pending.optString("notificationId");
            bridge.triggerWindowJSEvent(PENDING_OPEN_EVENT);
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                try {
                    if (id.equals(CLAIMED_OPEN.get())) return;
                    JSONObject still = new SecureStore(context).get(KEY_PENDING);
                    if (still != null && id.equals(still.optString("notificationId"))) returnToHub.run();
                } catch (Exception ignored) { returnToHub.run(); }
            }, LIVE_PAGE_CLAIM_MS);
            return true;
        } catch (Exception ignored) { return false; }
    }

    private static boolean livePageServes(Context context, Bridge bridge, String connectionId) {
        return opaque(connectionId)
            && PolythLinkPlugin.ownsCurrentProxy(context, PolythLinkOrigin.currentUrl(bridge))
            && connectionId.equals(context.getSharedPreferences("polyth_link_state", Context.MODE_PRIVATE).getString("last_connection_id", null));
    }

    /** Called by the native Link forget path, before its identity is erased.
     * It never visits mappings for any other saved connection. */
    static void forgetConnection(Context context, String connectionId) {
        if (!opaque(connectionId)) return;
        EXECUTOR.execute(() -> {
            try {
                SecureStore store = new SecureStore(context);
                for (JSONObject mapping : store.mappings()) {
                    if (!connectionId.equals(mapping.optString("connectionId"))) continue;
                    store.remove(KEY_MAPPING + mapping.getString("subscriptionId"));
                    FOREGROUND_MAPPING.compareAndSet(connectionId + "\0" + mapping.optString("accountId"), null);
                }
                JSONObject pending = store.get(KEY_PENDING);
                if (pending != null && connectionId.equals(pending.optString("connectionId"))) store.remove(KEY_PENDING);
            } catch (Exception ignored) { }
        });
    }

    private static boolean seen(Context context, String id) {
        SharedPreferences prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        LinkedHashSet<String> ids = new LinkedHashSet<>(prefs.getStringSet(KEY_SEEN, java.util.Collections.emptySet()));
        if (!ids.add(id)) return true;
        while (ids.size() > MAX_SEEN) ids.remove(ids.iterator().next());
        prefs.edit().putStringSet(KEY_SEEN, ids).apply();
        return false;
    }

    private static boolean permissionRequested(Context context) {
        return context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getBoolean(KEY_PERMISSION_REQUESTED, false);
    }

    private static void markPermissionRequested(Context context) {
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().putBoolean(KEY_PERMISSION_REQUESTED, true).apply();
    }

    static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(ACTIVITY_CHANNEL, "Polyth activity", NotificationManager.IMPORTANCE_DEFAULT));
        manager.createNotificationChannel(new NotificationChannel(ATTENTION_CHANNEL, "Polyth needs attention", NotificationManager.IMPORTANCE_HIGH));
        NotificationChannel voice = new NotificationChannel(VOICE_CHANNEL, "Polyth voice reminders", NotificationManager.IMPORTANCE_HIGH);
        voice.setSound(null, null);
        voice.enableVibration(true);
        manager.createNotificationChannel(voice);
    }

    /** Small Keystore-backed record store; regular web storage never sees it. */
    private static final class SecureStore {
        private final SharedPreferences prefs;
        SecureStore(Context context) { prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE); }
        private SecretKey key() throws Exception {
            KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null);
            if (keys.containsAlias(KEY_ALIAS)) return (SecretKey) keys.getKey(KEY_ALIAS, null);
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return generator.generateKey();
        }
        void put(String name, JSONObject value) throws Exception {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key());
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            byte[] iv = cipher.getIV(); byte[] encrypted = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
            byte[] packed = new byte[1 + iv.length + encrypted.length]; packed[0] = (byte) iv.length;
            System.arraycopy(iv, 0, packed, 1, iv.length); System.arraycopy(encrypted, 0, packed, 1 + iv.length, encrypted.length);
            if (!prefs.edit().putString(name, android.util.Base64.encodeToString(packed, android.util.Base64.NO_WRAP)).commit()) {
                throw new PushFailure("push-storage-failed");
            }
        }
        JSONObject get(String name) throws Exception {
            String raw = prefs.getString(name, null); if (raw == null) return null;
            byte[] packed = android.util.Base64.decode(raw, android.util.Base64.NO_WRAP); int ivLength = packed[0] & 0xff;
            if (ivLength < 12 || packed.length <= 1 + ivLength) return null;
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, java.util.Arrays.copyOfRange(packed, 1, 1 + ivLength)));
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            return new JSONObject(new String(cipher.doFinal(java.util.Arrays.copyOfRange(packed, 1 + ivLength, packed.length)), StandardCharsets.UTF_8));
        }
        JSONObject take(String name) throws Exception { JSONObject value = get(name); remove(name); return value; }
        void remove(String name) { prefs.edit().remove(name).apply(); }
        List<JSONObject> mappings() throws Exception {
            List<JSONObject> result = new ArrayList<>(); for (String name : prefs.getAll().keySet()) if (name.startsWith(KEY_MAPPING)) { JSONObject item = get(name); if (item != null) result.add(item); } return result;
        }
        JSONObject foregroundMapping(String key) throws Exception {
            if (key == null) return null;
            for (JSONObject item : mappings()) if ((item.optString("connectionId") + "\0" + item.optString("accountId")).equals(key)) return item;
            return null;
        }
        JSONObject currentMapping(JSONObject current) throws Exception {
            for (JSONObject item : mappings()) if (item.getString("connectionId").equals(current.getString("connectionId"))
                && item.getString("accountId").equals(current.getString("accountId"))) return item;
            return null;
        }
    }

    /** Reads the existing Polyth Link Keystore record. This is deliberately
     * local to native code; the decrypted endpoint secret is immediately zeroed. */
    private static final class LinkIdentityStore {
        private static final String PREFS = "polyth_link_secure";
        private static final String PREFIX = "polyth-link-";
        static byte[] load(Context context, String hostId) throws Exception {
            String encoded = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(hostId, null);
            if (encoded == null) return null;
            byte[] packed = android.util.Base64.decode(encoded, android.util.Base64.NO_WRAP);
            try {
                if (packed.length < 2) return null;
                int ivLength = packed[0] & 0xff;
                if (ivLength < 12 || packed.length <= 1 + ivLength) return null;
                String alias = PREFIX + android.util.Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(hostId.getBytes(StandardCharsets.UTF_8)), android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING);
                KeyStore keys = KeyStore.getInstance("AndroidKeyStore"); keys.load(null);
                SecretKey key = (SecretKey) keys.getKey(alias, null);
                if (key == null) return null;
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, java.util.Arrays.copyOfRange(packed, 1, 1 + ivLength)));
                return cipher.doFinal(java.util.Arrays.copyOfRange(packed, 1 + ivLength, packed.length));
            } finally { java.util.Arrays.fill(packed, (byte) 0); }
        }
    }
}
