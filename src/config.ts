import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : null));

const num = (def: number) => z.coerce.number().positive().default(def);
const int = (def: number) => z.coerce.number().int().positive().default(def);

const schema = z.object({
  CRM_BASE_URL: z
    .string()
    .url()
    .default('https://demo.eu.espocrm.com/')
    .transform((u) => (u.endsWith('/') ? u : `${u}/`)),
  ANTHROPIC_API_KEY: z.string({ error: 'ANTHROPIC_API_KEY is required' }).min(1, 'ANTHROPIC_API_KEY is required'),
  DEEPGRAM_API_KEY: optionalString,
  CLAUDE_MODEL: z.string().default('claude-haiku-5-5'),
  CLAUDE_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
  ACCESS_TOKEN: optionalString,
  PORT: z.coerce.number().int().min(0).max(65535).default(8080), // 0 = any free port (tests)
  DATA_DIR: z.string().default('./data'),
  BUDGET_DAILY_USD: num(1),
  BUDGET_TOTAL_USD: num(5),
  MAX_SESSIONS: int(3),
  IDLE_TIMEOUT_MS: int(180_000),
  HARD_CAP_MS: int(600_000),
  PER_IP_DAILY: int(5),
  MAX_REQUESTS_PER_SESSION: int(30),
  MAX_TOOL_CALLS_PER_REQUEST: int(20),
  TTS_VOICE: z.string().default('aura-2-thalia-en'),
  RECORDING_URL: optionalString,
});

export type Config = {
  crmBaseUrl: string;
  anthropicApiKey: string;
  deepgramApiKey: string | null;
  claudeModel: string;
  claudeEffort: 'low' | 'medium' | 'high';
  accessToken: string | null;
  port: number;
  dataDir: string;
  budgetDailyUsd: number;
  budgetTotalUsd: number;
  maxSessions: number;
  idleTimeoutMs: number;
  hardCapMs: number;
  perIpDaily: number;
  maxRequestsPerSession: number;
  maxToolCallsPerRequest: number;
  ttsVoice: string;
  recordingUrl: string | null;
};

/** Reads settings from the environment. Empty strings count as unset. Throws on the first invalid setting. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  if (!cleaned.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is required');
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`Invalid setting ${issue.path.join('.')}: ${issue.message}`);
  }
  const e = parsed.data;
  return {
    crmBaseUrl: e.CRM_BASE_URL,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    deepgramApiKey: e.DEEPGRAM_API_KEY,
    claudeModel: e.CLAUDE_MODEL,
    claudeEffort: e.CLAUDE_EFFORT,
    accessToken: e.ACCESS_TOKEN,
    port: e.PORT,
    dataDir: e.DATA_DIR,
    budgetDailyUsd: e.BUDGET_DAILY_USD,
    budgetTotalUsd: e.BUDGET_TOTAL_USD,
    maxSessions: e.MAX_SESSIONS,
    idleTimeoutMs: e.IDLE_TIMEOUT_MS,
    hardCapMs: e.HARD_CAP_MS,
    perIpDaily: e.PER_IP_DAILY,
    maxRequestsPerSession: e.MAX_REQUESTS_PER_SESSION,
    maxToolCallsPerRequest: e.MAX_TOOL_CALLS_PER_REQUEST,
    ttsVoice: e.TTS_VOICE,
    recordingUrl: e.RECORDING_URL,
  };
}
