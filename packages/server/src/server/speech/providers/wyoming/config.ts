import type { PersistedConfig } from "../../../persisted-config.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { WyomingSttConfig } from "./stt.js";

export interface WyomingSpeechProviderConfig {
  dictationStt?: Partial<WyomingSttConfig>;
  stt?: Partial<WyomingSttConfig>;
}

type Features = NonNullable<PersistedConfig["features"]>;
type SttSite = NonNullable<NonNullable<Features["dictation"]>["stt"]>;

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

export function resolveWyomingSpeechConfig(params: {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  providers: RequestedSpeechProviders;
}): WyomingSpeechProviderConfig | undefined {
  const { env, persisted } = params;
  const dictationStt = resolveStt(persisted.features?.dictation?.stt, env);
  const stt = resolveStt(persisted.features?.voiceMode?.stt, env);
  if (!dictationStt && !stt) return undefined;
  return {
    ...(dictationStt ? { dictationStt } : {}),
    ...(stt ? { stt } : {}),
  };
}
