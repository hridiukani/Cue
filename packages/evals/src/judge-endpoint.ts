import type { EvalConfig, JudgeProfile } from './config';
import { GroqJudgeClient } from './judge';

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The judge client for a profile: Groq (GROQ_BASE_URL + GROQ_API_KEY) or the
 * separate endpoint (JUDGE_BASE_URL + optional JUDGE_API_KEY). The model is
 * always named explicitly; for the separate endpoint it must be the one
 * JUDGE_MODEL says the endpoint serves, so a typo can't grade with something
 * else. Error messages never contain the endpoint's address.
 */
export function createJudgeClient(
  profile: JudgeProfile,
  model: string,
  config: Pick<EvalConfig, 'groqApiKey' | 'groqBaseUrl' | 'judgeEndpoint'>,
  fetchFn?: FetchFn,
): GroqJudgeClient {
  const common = {
    settings: profile.settings,
    tokenLimitParam: profile.tokenLimitParam,
    timeoutMs: profile.timeoutMs,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  };
  if (profile.endpoint === 'groq') {
    if (!config.groqApiKey) {
      throw new Error(`GROQ_API_KEY is not set, and judge profile ${profile.name} uses Groq.`);
    }
    return new GroqJudgeClient(model, {
      ...common,
      apiKey: config.groqApiKey,
      baseUrl: config.groqBaseUrl,
    });
  }
  const ep = config.judgeEndpoint;
  if (!ep) {
    throw new Error(
      `JUDGE_BASE_URL is not set, and judge profile ${profile.name} uses the separate judge endpoint (set JUDGE_BASE_URL and JUDGE_MODEL in .env).`,
    );
  }
  if (!ep.model) {
    throw new Error(
      `JUDGE_MODEL is not set: say which model the judge endpoint serves (e.g. JUDGE_MODEL=gemma3:27b).`,
    );
  }
  if (ep.model !== model) {
    throw new Error(
      `--judge-model ${model} isn't the model the judge endpoint serves (JUDGE_MODEL=${ep.model}).`,
    );
  }
  return new GroqJudgeClient(model, { ...common, apiKey: ep.apiKey, baseUrl: ep.baseUrl });
}
