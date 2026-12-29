import type { PersistedConfig } from "../../../persisted-config.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { WyomingSttConfig } from "./stt.js";
import type { WyomingTtsConfig } from "./tts.js";

export interface WyomingSpeechProviderConfig {
  dictationStt?: Partial<WyomingSttConfig>;
  stt?: Partial<WyomingSttConfig>;
  tts?: Partial<WyomingTtsConfig>;
}

type Features = NonNullable<PersistedConfig["features"]>;
type SttSite = NonNullable<NonNullable<Features["dictation"]>["stt"]>;
type TtsSite = NonNullable<NonNullable<Features["voiceMode"]>["tts"]>;

function firstString(...values: (string | undefined)[]): string | undefined {
  return values.map((value) => value?.trim()).find((value) => Boolean(value));
}

function resolveStt(
  site: SttSite | undefined,
  env: NodeJS.ProcessEnv,
): Partial<WyomingSttConfig> | undefined {
  const config = site?.provider === "wyoming" ? site : undefined;
  const uri = firstString(config?.uri, env.WYOMING_STT_URI);
  const language = firstString(env.PASEO_DICTATION_LANGUAGE, config?.language);
  // No default address: an unconfigured provider must fail visibly rather than silently
  // falling back to another engine.
  return {
    ...(uri ? { uri } : {}),
    ...(language ? { language } : {}),
  };
}

function resolveTts(
  site: TtsSite | undefined,
  env: NodeJS.ProcessEnv,
): Partial<WyomingTtsConfig> | undefined {
  const config = site?.provider === "wyoming" ? site : undefined;
  const uri = firstString(config?.uri, env.WYOMING_TTS_URI);
  const voice = firstString(config?.voice);
  // No default address: an unconfigured provider must fail visibly rather than silently
  // falling back to another engine.
  return {
    ...(uri ? { uri } : {}),
    ...(voice ? { voice } : {}),
  };
}

export function resolveWyomingSpeechConfig(params: {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  providers: RequestedSpeechProviders;
}): WyomingSpeechProviderConfig | undefined {
  const { env, persisted } = params;
  const dictationStt = resolveStt(persisted.features?.dictation?.stt, env);
  const stt = resolveStt(persisted.features?.voiceMode?.stt, env);
  const tts = resolveTts(persisted.features?.voiceMode?.tts, env);
  if (!dictationStt && !stt && !tts) return undefined;
  return {
    ...(dictationStt ? { dictationStt } : {}),
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
  };
}
