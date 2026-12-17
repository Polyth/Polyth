// Voice cues on the phone: static pins for the Swift and Java owners, which no
// Node test can execute.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { NOTIFICATION_SOUND_NAME } from "../../../packages/contracts/src/index.ts";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const ios = () => read("../ios/App/App/AppDelegate.swift");
const android = () => read("../android/app/src/main/java/com/polyth/mobile/PolythPushPlugin.java");

/** The source between two markers, so a pin cannot match another method. */
function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return source.slice(start, end);
}

test("both platforms validate names with the contract's pattern", async () => {
  const literal = NOTIFICATION_SOUND_NAME.source.replaceAll("\\", "\\\\");
  const [swift, java] = await Promise.all([ios(), android()]);
  assert.ok(swift.includes(`soundPattern = "${literal}"`));
  assert.ok(java.includes(`SOUND_PATTERN = "${literal}"`));
  assert.match(swift, /range\(of: Self\.soundPattern, options: \.regularExpression\) == value\.startIndex\.\.<value\.endIndex/);
  assert.match(java, /value != null && value\.matches\(SOUND_PATTERN\)/);
});

test("the bridge declares both methods", async () => {
  const [bridge, swift, java] = await Promise.all([read("../src/nativePush.ts"), ios(), android()]);
  for (const name of ["getSounds", "setSounds"]) {
    assert.match(bridge, new RegExp(`${name}\\(`));
    assert.ok(swift.includes(`CAPPluginMethod(name: "${name}", returnType: CAPPluginReturnPromise)`));
    assert.ok(java.includes(`@PluginMethod public void ${name}(PluginCall call) {\n        if (!requireSemanticReader(call)) return;`));
  }
});

test("iOS keeps checked clips in Library/Sounds and deletes the others", async () => {
  const source = between(await ios(), "@objc func getSounds", "func providerToken");
  assert.equal(source.match(/guard requireSemanticReader\(call\) else \{ return \}/g)?.length, 2);
  assert.match(source, /for: \.libraryDirectory[\s\S]*appendingPathComponent\("Sounds", isDirectory: true\)/);
  assert.match(source, /clip\.count <= Self\.maxSoundBytes/);
  assert.match(source, /"RIFF"\.utf8[\s\S]*"WAVE"\.utf8/);
  assert.match(source, /options: \[\.atomic, \.completeFileProtectionUntilFirstUserAuthentication\]/);
  assert.match(source, /file\.hasPrefix\(Self\.soundPrefix\) && !listed\.contains\(file\)/);
  // The whole list is checked before the disk is touched.
  assert.ok(source.indexOf("self.soundClip(encoded)") < source.indexOf("createDirectory"));
  assert.match(await ios(), /maxSoundBytes = 2 \* 1024 \* 1024/);
});

test("the iOS service extension keeps the push's sound", async () => {
  const source = await read("../ios/App/NotificationService/NotificationService.swift");
  assert.match(source, /request\.content\.mutableCopy\(\) as\? UNMutableNotificationContent/);
  assert.doesNotMatch(source, /\.sound\b|UNMutableNotificationContent\(\)/);
});

test("Android installs one channel per clip, readable by the system UI", async () => {
  const [java, paths] = await Promise.all([android(), read("../android/app/src/main/res/xml/file_paths.xml")]);
  assert.match(paths, /<files-path name="notification_sounds" path="notification-sounds\/" \/>/);
  assert.match(java, /SOUND_DIRECTORY = "notification-sounds"/);
  assert.match(java, /SOUND_CHANNEL_PREFIX = "polyth_cue_"/);
  assert.match(java, /MAX_SOUND_BYTES = 2 \* 1024 \* 1024/);
  assert.match(java, /new File\(context\.getFilesDir\(\), SOUND_DIRECTORY\)/);
  assert.match(java, /"RIFF"\.equals[\s\S]*?"WAVE"\.equals/);
  assert.match(java, /createTempFile\(SOUND_PREFIX, "\.tmp", directory\)[\s\S]*?getFD\(\)\.sync\(\)[\s\S]*?temporary\.renameTo\(target\)/);
  assert.match(java, /getUriForFile\(context, context\.getPackageName\(\) \+ "\.fileprovider", file\)/);
  assert.match(java, /grantUriPermission\("com\.android\.systemui", uri, android\.content\.Intent\.FLAG_GRANT_READ_URI_PERMISSION\)/);
  const channel = between(java, "private static void installSoundChannel", "private static void removeStaleSounds");
  assert.match(channel, /SDK_INT < Build\.VERSION_CODES\.O\) return;/);
  assert.match(channel, /sound\.attention \? NotificationManager\.IMPORTANCE_HIGH : NotificationManager\.IMPORTANCE_DEFAULT/);
  assert.match(channel, /USAGE_NOTIFICATION[\s\S]*CONTENT_TYPE_SONIFICATION/);
  assert.match(channel, /enableVibration\(true\)/);
});

test("Android removes stale clips and their channels only", async () => {
  const stale = between(await android(), "private static void removeStaleSounds", "/** Pull identities");
  assert.match(stale, /startsWith\(SOUND_PREFIX\) && !keep\.contains\(file\.getName\(\)\)\) file\.delete\(\)/);
  // Only a listed cue keeps a channel; a clip that is now a one-shot loses it.
  assert.match(stale, /for \(String name : cues\) channels\.add\(soundChannelId\(name\)\);/);
  assert.match(stale, /SDK_INT < Build\.VERSION_CODES\.O\) return;/);
  assert.match(stale, /startsWith\(SOUND_CHANNEL_PREFIX\) && !channels\.contains\(channel\.getId\(\)\)[\s\S]*deleteNotificationChannel/);
});

test("Android posts on a cue channel only for an installed data sound", async () => {
  const java = await android();
  const receive = between(java, "static void receiveMessage", "private static Uri installedCue");
  assert.match(receive, /installedCue\(context, data\.get\("sound"\)\)/);
  assert.match(receive, /\? ATTENTION_CHANNEL : ACTIVITY_CHANNEL;/);
  assert.match(receive, /if \(cue != null && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.O\) channel = soundChannelId\(data\.get\("sound"\)\);/);
  const cue = between(java, "private static Uri installedCue", "private static PolythSealedPush.Content openSealed");
  assert.match(cue, /if \(!soundName\(name\)\) return null;/);
  assert.match(cue, /if \(!file\.isFile\(\)\) return null;/);
  assert.match(cue, /getNotificationChannel\(soundChannelId\(name\)\) == null\) return null;/);
  assert.match(cue, /catch \(Exception ignored\) \{ return null; \}/);
});

test("both platforms take 64 sounds, and the bridge can mark a one-shot", async () => {
  const [bridge, swift, java] = await Promise.all([read("../src/nativePush.ts"), ios(), android()]);
  assert.match(bridge, /oneShot\?: boolean;/);
  assert.match(swift, /maxSounds = 64\b/);
  assert.match(swift, /entries\.count <= Self\.maxSounds/);
  assert.match(java, /MAX_SOUNDS = 64;/);
  assert.match(java, /entries\.length\(\) > MAX_SOUNDS/);
});

test("both platforms accept the reminder kind", async () => {
  const [swift, java] = await Promise.all([ios(), android()]);
  assert.match(between(swift, "private func payloadKind", "private func tag"), /case [^\n]*"reminder": return true/);
  assert.match(between(java, "private static boolean pushKind", "private boolean bundled"), /"reminder"\.equals\(value\)/);
  const receive = between(java, "static void receiveMessage", "private static Uri installedCue");
  assert.match(receive, /"reminder"\.equals\(kind\)\) \? ATTENTION_CHANNEL : ACTIVITY_CHANNEL;/);
  assert.match(receive, /case "reminder": body = "[^"]+"; break;/);
});

test("Android gives a one-shot a file but no channel", async () => {
  const set = between(await android(), "@PluginMethod public void setSounds", "private static final class SoundEntry");
  assert.match(set, /sound\.cue \|= !entry\.optBoolean\("oneShot", false\);/);
  assert.match(set, /if \(item\.getValue\(\)\.cue && target\.isFile\(\)\) installSoundChannel/);
  assert.match(set, /removeStaleSounds\(context, listed\.keySet\(\), cues\);/);
});

test("Android posts an installed one-shot on the silent voice channel and plays it after", async () => {
  const java = await android();
  const channels = between(java, "static void ensureChannels", "private static final class SecureStore");
  assert.match(java, /VOICE_CHANNEL = "polyth_voice"/);
  assert.match(channels, /new NotificationChannel\(VOICE_CHANNEL, "[^"]+", NotificationManager\.IMPORTANCE_HIGH\)/);
  assert.match(channels, /voice\.setSound\(null, null\);\s*voice\.enableVibration\(true\);/);
  const receive = between(java, "static void receiveMessage", "private static Uri installedCue");
  assert.match(receive, /File voice = cue == null \? installedOneShot\(context, data\.get\("sound"\)\) : null;/);
  assert.match(receive, /if \(voice != null\) channel = VOICE_CHANNEL;/);
  assert.ok(receive.indexOf("manager.notify(") < receive.indexOf("playVoice(context, voice)"));
  const found = between(java, "private static File installedOneShot", "private static boolean voiceAudible");
  assert.match(found, /!soundName\(name\)\) return null;/);
  assert.match(found, /!file\.isFile\(\)[\s\S]*getNotificationChannel\(soundChannelId\(name\)\) != null\) return null;/);
  assert.match(found, /catch \(Exception ignored\) \{ return null; \}/);
});

test("Android plays a one-shot only when the phone would ring, and releases the player", async () => {
  const java = await android();
  const audible = between(java, "private static boolean voiceAudible", "private static void playVoice");
  assert.match(audible, /getCurrentInterruptionFilter\(\) == NotificationManager\.INTERRUPTION_FILTER_ALL/);
  assert.match(audible, /getRingerMode\(\) == AudioManager\.RINGER_MODE_NORMAL/);
  assert.match(audible, /areNotificationsEnabled\(\)/);
  const play = between(java, "private static void playVoice", "private static PolythSealedPush.Content openSealed");
  assert.match(play, /try \{\s*if \(!voiceAudible\(context\)\) return;/);
  assert.match(play, /USAGE_NOTIFICATION_EVENT[\s\S]*CONTENT_TYPE_SPEECH/);
  assert.match(play, /setOnCompletionListener\(PolythPushPlugin::releaseVoice\)/);
  assert.match(play, /setOnErrorListener\(\(failed, what, extra\) -> \{ releaseVoice\(failed\); return true; \}\)/);
  assert.match(play, /catch \(Exception ignored\) \{\s*if \(player != null\) releaseVoice\(player\);/);
  assert.match(play, /private static void releaseVoice\(MediaPlayer player\) \{[\s\S]*player\.release\(\);/);
});
