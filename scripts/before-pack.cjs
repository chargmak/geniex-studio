/**
 * electron-builder beforePack hook.
 *
 * When the build runs on Windows on ARM, 7-Zip compresses the arm64 PE files (GenieX Studio.exe, ffmpeg.dll,
 * libEGL.dll, …) with its ARM64 branch filter. The NSIS installer extracts app-arm64.7z with nsis7z, which does
 * not know that filter and silently skips those files, so v0.5.0 installed without its exe ("Missing Shortcut").
 * Forcing a filter nsis7z understands keeps every file extractable. electron-builder reads this variable when it
 * builds the archive, which happens after this hook, in the same process. An explicit value from the shell wins.
 */
module.exports = async function beforePack() {
  if (!process.env.ELECTRON_BUILDER_7Z_FILTER) process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ'
}
