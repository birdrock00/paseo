import type { Logger } from "pino";

import type { SpeechToTextProvider } from "../../speech-provider.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { SpeechServices } from "../openai/runtime.js";
import type { WyomingSpeechProviderConfig } from "./config.js";
import { WyomingSTT, type WyomingSttConfig } from "./stt.js";
import { WyomingTTS } from "./tts.js";

/**
 * Builds the Wyoming speech services for whichever feature selected it.
 *
 * A provider selection with no address configured is reported, not silently replaced: the
 * feature stays unavailable so the user sees why instead of dictating to a different engine
 * than the one they chose.
 */
export function validateWyomingSpeechRequirements(params: {
  providers: RequestedSpeechProviders;
  wyomingConfig: WyomingSpeechProviderConfig | undefined;
  logger: Logger;
}): void {
  const { providers, wyomingConfig, logger } = params;
  const missing: string[] = [];
  if (
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "wyoming" &&
    !wyomingConfig?.dictationStt?.uri
  ) {
    missing.push("dictation.stt");
  }
  if (
    providers.voiceStt.enabled !== false &&
    providers.voiceStt.provider === "wyoming" &&
    !wyomingConfig?.stt?.uri
  ) {
    missing.push("voice.stt");
  }
  if (
    providers.voiceTts.enabled !== false &&
    providers.voiceTts.provider === "wyoming" &&
    !wyomingConfig?.tts?.uri
  ) {
    missing.push("voice.tts");
  }
  if (missing.length > 0) {
    logger.warn(
      { missing },
      "Invalid speech configuration: Wyoming speech-to-text selected but no server address is set — speech features will be unavailable until one is configured",
    );
  }
}

export function initializeWyomingSpeechServices(params: {
  providers: RequestedSpeechProviders;
  wyomingConfig: WyomingSpeechProviderConfig | undefined;
  existing: SpeechServices;
  logger: Logger;
}): SpeechServices {
  const { providers, wyomingConfig, existing, logger } = params;
  let sttService = existing.sttService;
  let ttsService = existing.ttsService;
  let dictationSttService = existing.dictationSttService;

  const create = (
    site: Partial<WyomingSttConfig> | undefined,
    feature: "dictation" | "voiceMode",
  ): SpeechToTextProvider | null => {
    if (!site?.uri) return null;
    logger.info({ feature }, "Wyoming speech-to-text provider initialized");
    return new WyomingSTT(
      { uri: site.uri, ...(site.language ? { language: site.language } : {}) },
      logger,
    );
  };

  const needsDictation =
    !dictationSttService &&
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "wyoming";
  if (needsDictation) {
    dictationSttService = create(wyomingConfig?.dictationStt, "dictation");
  }

  const needsStt =
    !sttService &&
    providers.voiceStt.enabled !== false &&
    providers.voiceStt.provider === "wyoming";
  if (needsStt) {
    sttService = create(wyomingConfig?.stt, "voiceMode");
  }

  const needsTts =
    !ttsService &&
    providers.voiceTts.enabled !== false &&
    providers.voiceTts.provider === "wyoming";
  if (needsTts && wyomingConfig?.tts?.uri) {
    logger.info({ feature: "voiceMode" }, "Wyoming text-to-speech provider initialized");
    ttsService = new WyomingTTS(
      { uri: wyomingConfig.tts.uri, ...(wyomingConfig.tts.voice ? { voice: wyomingConfig.tts.voice } : {}) },
      logger,
    );
  }

  return {
    turnDetectionService: existing.turnDetectionService,
    sttService,
    ttsService,
    dictationSttService,
  };
}
