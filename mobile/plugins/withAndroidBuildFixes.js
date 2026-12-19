const fs = require('node:fs');
const path = require('node:path');
const { withGradleProperties, withDangerousMod } = require('expo/config-plugins');

function patchExpoSherpaOnnxKotlin(projectRoot) {
  const candidates = [
    path.join(projectRoot, 'node_modules/expo-sherpa-onnx/android/src/main/java/expo/modules/sherpaonnx/ExpoSherpaOnnxModule.kt'),
    path.join(projectRoot, '../node_modules/expo-sherpa-onnx/android/src/main/java/expo/modules/sherpaonnx/ExpoSherpaOnnxModule.kt'),
  ];
  const ktPath = candidates.find((p) => fs.existsSync(p));
  if (!ktPath) return;

  let src = fs.readFileSync(ktPath, 'utf8');
  if (src.includes('registerAsrAndTts()')) return;

  src = src.replace(
    'import expo.modules.kotlin.modules.ModuleDefinition\n',
    'import expo.modules.kotlin.modules.ModuleDefinition\nimport expo.modules.kotlin.modules.ModuleDefinitionBuilder\n',
  );

  const replacements = [
    [
      '      } else {\n        dir.listFiles()?.map { it.name } ?: emptyList()\n      }\n    }\n\n    // =========================================================================\n    // Offline ASR\n    // =========================================================================',
      '      } else {\n        dir.listFiles()?.map { it.name } ?: emptyList()\n      }\n    }\n\n    registerAsrAndTts()\n    registerVadAndKws()\n    registerSpeakerAndDiarization()\n    registerSlidAudioAndPunctuation()\n    registerDenoiserPipelineAndUtils()\n  }\n\n  private fun ModuleDefinitionBuilder.registerAsrAndTts() {\n    // =========================================================================\n    // Offline ASR\n    // =========================================================================',
    ],
    [
      '      Log.i(TAG, "=== offlineTtsGenerateStreaming DONE ===")\n    }\n\n    // =========================================================================\n    // Voice Activity Detection (VAD)\n    // =========================================================================',
      '      Log.i(TAG, "=== offlineTtsGenerateStreaming DONE ===")\n    }\n  }\n\n  private fun ModuleDefinitionBuilder.registerVadAndKws() {\n    // =========================================================================\n    // Voice Activity Detection (VAD)\n    // =========================================================================',
    ],
    [
      '      val spotter = keywordSpotters.remove(spotterHandle)\n      if (spotter != null) {\n        try { spotter.release() } catch (e: Exception) {\n          Log.e(TAG, "  KWS release() threw: ${e.message}", e)\n        }\n      }\n    }\n\n    // =========================================================================\n    // Speaker Embedding Extractor\n    // =========================================================================',
      '      val spotter = keywordSpotters.remove(spotterHandle)\n      if (spotter != null) {\n        try { spotter.release() } catch (e: Exception) {\n          Log.e(TAG, "  KWS release() threw: ${e.message}", e)\n        }\n      }\n    }\n  }\n\n  private fun ModuleDefinitionBuilder.registerSpeakerAndDiarization() {\n    // =========================================================================\n    // Speaker Embedding Extractor\n    // =========================================================================',
    ],
    [
      '      val diarization = diarizationEngines.remove(handle)\n      if (diarization != null) {\n        try { diarization.release() } catch (e: Exception) {\n          Log.e(TAG, "  OfflineSpeakerDiarization release() threw: ${e.message}", e)\n        }\n      }\n    }\n\n    // =========================================================================\n    // Spoken Language Identification\n    // =========================================================================',
      '      val diarization = diarizationEngines.remove(handle)\n      if (diarization != null) {\n        try { diarization.release() } catch (e: Exception) {\n          Log.e(TAG, "  OfflineSpeakerDiarization release() threw: ${e.message}", e)\n        }\n      }\n    }\n  }\n\n  private fun ModuleDefinitionBuilder.registerSlidAudioAndPunctuation() {\n    // =========================================================================\n    // Spoken Language Identification\n    // =========================================================================',
    ],
    [
      '      val punct = onlinePunctuationEngines.remove(handle)\n      if (punct != null) {\n        try { punct.release() } catch (e: Exception) {\n          Log.e(TAG, "  OnlinePunctuation release() threw: ${e.message}", e)\n        }\n      }\n    }\n\n    // =========================================================================\n    // Speech Denoising (Offline + Online)\n    // =========================================================================',
      '      val punct = onlinePunctuationEngines.remove(handle)\n      if (punct != null) {\n        try { punct.release() } catch (e: Exception) {\n          Log.e(TAG, "  OnlinePunctuation release() threw: ${e.message}", e)\n        }\n      }\n    }\n  }\n\n  private fun ModuleDefinitionBuilder.registerDenoiserPipelineAndUtils() {\n    // =========================================================================\n    // Speech Denoising (Offline + Online)\n    // =========================================================================',
    ],
  ];

  for (const [target, replacement] of replacements) {
    if (!src.includes(target)) return;
    src = src.replace(target, replacement);
  }
  fs.writeFileSync(ktPath, src, 'utf8');
}

module.exports = function withAndroidBuildFixes(config) {
  config = withGradleProperties(config, (mod) => {
    const idx = mod.modResults.findIndex((item) => item.type === 'property' && item.key === 'org.gradle.jvmargs');
    const prop = {
      type: 'property',
      key: 'org.gradle.jvmargs',
      value: '-Xmx4096m -XX:MaxMetaspaceSize=1024m',
    };
    if (idx >= 0) mod.modResults[idx] = prop;
    else mod.modResults.push(prop);
    return mod;
  });

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      patchExpoSherpaOnnxKotlin(mod.modRequest.projectRoot);
      return mod;
    },
  ]);

  return config;
};
