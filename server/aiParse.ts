/**
 * AI čtení harmonogramu a sylabů.
 * Bez jakéhokoli klíče funguje zdarma přes OVHcloud AI Endpoints (servery v EU,
 * data se neukládají). Volitelně Claude (Anthropic), ChatGPT (OpenAI) nebo Gemini
 * (Google) – poskytovatel se pozná podle klíče. Klíč: hlavička `x-ai-key` (vlastní
 * klíč studenta), jinak env `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` nebo
 * `GEMINI_API_KEY` (správce). `FREE_AI=off` bezplatnou AI vypne.
 * Výstup je strukturovaný JSON validovaný schématem.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { HttpError, assertSameOrigin, clientIp, errorResponse, json, methodNotAllowed, readJsonBody } from './http.js';
import { accountConfig, verifyUser } from './supabase.js';

const MODEL = 'claude-opus-5-5';
const MAX_TEXT_CHARS = 30_000;

const ExtractedItem = z.object({
  title: z.string().describe('Krátký český název položky bez dat, jak je uveden v textu.'),
  category: z.enum(['semester', 'teaching', 'exam-period', 'enrollment', 'holiday', 'deadline', 'assessment', 'event']),
  start: z.string().nullable().describe('YYYY-MM-DD nebo YYYY-MM-DDTHH:MM (místní pražský čas); null u složek hodnocení bez data.'),
  end: z.string().nullable().describe('Konec rozsahu (včetně), stejný formát; jinak null.'),
  is_deadline: z.boolean(),
  weight_percent: z.number().nullable().describe('Váha v hodnocení v procentech, pokud je uvedena.'),
  target: z.enum(['milestone', 'requirement']),
  requirement_type: z.enum(['assignment', 'test', 'presentation', 'exam', 'attendance', 'other']).nullable(),
  source_line: z.string(),
});

const ExtractionResult = z.object({ items: z.array(ExtractedItem) });

export type AiExtractionResult = z.infer<typeof ExtractionResult>;

interface AiParseBody {
  text?: unknown;
  mode?: unknown;
  academicYearStart?: unknown;
  today?: unknown;
}

function systemPrompt(mode: 'harmonogram' | 'syllabus', ayStart: number, today: string): string {
  return [
    'Z textu, který vložil student české vysoké školy, vytáhni všechny termíny.',
    mode === 'harmonogram'
      ? 'Text je harmonogram akademického roku fakulty (zápis, výuka, zkouškové, volné dny, mezní termíny).'
      : 'Text je sylabus, podmínky zakončení předmětu nebo stránka kurzu v Moodlu. Kromě termínů vrať i každou hodnocenou složku (test, seminární práce, prezentace, esej, docházka, zkouška) – i když nemá datum. Stejnou složku vrať jen jednou (s vahou i termínem, pokud jsou uvedené kdekoli v textu).',
    `Dnes je ${today}. Akademický rok je ${ayStart}/${ayStart + 1}: září až prosinec patří do roku ${ayStart}, leden až srpen do roku ${ayStart + 1}, pokud text neříká jinak. Rozsahy vždy běží dopředu v čase.`,
    'Pravidla pro pole:',
    '- start/end: ISO datum YYYY-MM-DD, s časem YYYY-MM-DDTHH:MM. Konec rozsahu je včetně.',
    '- category: semester | teaching (výuka) | exam-period (zkouškové) | enrollment (zápis, škrtání) | holiday (prázdniny, děkanský/rektorský den, svátek) | deadline (mezní termín, odevzdání) | assessment (test, zápočet, zkouška, prezentace) | event.',
    '- is_deadline: true pro „do <datum>“, „nejpozději“, „mezní termín“ a termíny odevzdání.',
    '- target: "requirement" pro hodnocené složky předmětu ze sylabu, jinak "milestone". requirement_type vyplň jen u requirement.',
    '- title: krátký český název (2–6 slov), např. „Seminární práce“, „Průběžný test“, „Skupinová prezentace“ – nikdy celá věta.',
    '- weight_percent: jen podíl složky na výsledné známce. Hranice jako „alespoň 60 %“, „vyšší než 50 %“ nebo „max. 20 % absencí“ nejsou váhy (null).',
    '- source_line: původní věta nebo řádek textu (u složek i s podmínkami, např. rozsah práce).',
    'Nevymýšlej položky, které v textu nejsou. Témata jednotlivých přednášek vynech, pokud nejde o test nebo odevzdání.',
  ].join('\n');
}

export type AiProvider = 'anthropic' | 'openai' | 'gemini' | 'ovh';

/** Poskytovatel podle tvaru klíče: sk-ant-… Claude, AIza… Gemini, sk-… ChatGPT. */
export function providerForKey(key: string): Exclude<AiProvider, 'ovh'> | null {
  const k = key.trim();
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('sk-')) return 'openai';
  return null;
}

/** Jaká AI je na serveru: klíč správce, jinak bezplatná AI z OVHcloud (bez klíče). */
export function serverAiProvider(): AiProvider | null {
  if (process.env.ANTHROPIC_API_KEY?.trim()) return 'anthropic';
  if (process.env.OPENAI_API_KEY?.trim()) return 'openai';
  if (process.env.GEMINI_API_KEY?.trim()) return 'gemini';
  if (process.env.FREE_AI?.trim().toLowerCase() === 'off') return null;
  return 'ovh';
}

/** Ochrana sdíleného klíče správce: nejvýš N dotazů za hodinu na uživatele / adresu. */
const usage = new Map<string, number[]>();
function allow(id: string, perHour: number): boolean {
  const now = Date.now();
  const list = (usage.get(id) ?? []).filter((t) => now - t < 3_600_000);
  if (list.length >= perHour) return false;
  list.push(now);
  usage.set(id, list);
  if (usage.size > 5000) usage.clear();
  return true;
}

function resolveKey(request: Request): { provider: AiProvider; key: string; shared: boolean } | null {
  const own = (request.headers.get('x-ai-key') ?? request.headers.get('x-anthropic-key') ?? '').trim();
  if (own) {
    const provider = providerForKey(own);
    if (!provider) throw new HttpError(400, 'unknown_ai_key', 'Tenhle klíč nepoznávám. Funguje klíč od Claude (sk-ant-…), ChatGPT (sk-…) nebo Gemini (AIza…).');
    return { provider, key: own, shared: false };
  }
  const provider = serverAiProvider();
  if (!provider) return null;
  if (provider === 'ovh') return { provider, key: '', shared: true };
  const env = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : provider === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY';
  return { provider, key: process.env[env]!.trim(), shared: true };
}

/** JSON Schema výstupu (pro OpenAI a Gemini; Claude používá zod přímo). */
const ITEM_PROPS = {
  title: { type: 'string' },
  category: { type: 'string', enum: ['semester', 'teaching', 'exam-period', 'enrollment', 'holiday', 'deadline', 'assessment', 'event'] },
  start: { type: ['string', 'null'] },
  end: { type: ['string', 'null'] },
  is_deadline: { type: 'boolean' },
  weight_percent: { type: ['number', 'null'] },
  target: { type: 'string', enum: ['milestone', 'requirement'] },
  requirement_type: { type: ['string', 'null'], enum: ['assignment', 'test', 'presentation', 'exam', 'attendance', 'other', null] },
  source_line: { type: 'string' },
} as const;
const REQUIRED = Object.keys(ITEM_PROPS);

const OPENAI_MODELS = [...new Set([process.env.OPENAI_MODEL?.trim(), 'gpt-5-mini', 'gpt-4.1-mini'].filter((m): m is string => Boolean(m && /^[\w.-]{3,60}$/.test(m))))];

async function callOpenAi(key: string, system: string, text: string): Promise<unknown> {
  for (let i = 0; i < OPENAI_MODELS.length; i++) {
    try {
      return await callOpenAiModel(key, system, text, OPENAI_MODELS[i]);
    } catch (error) {
      // Neznámý model (starý účet / ukončený model) → zkusit další.
      if (error instanceof HttpError && error.code === 'ai_model_missing' && i < OPENAI_MODELS.length - 1) continue;
      throw error;
    }
  }
  throw new HttpError(502, 'ai_api_error', 'ChatGPT teď neodpovídá.');
}

async function callOpenAiModel(key: string, system: string, text: string, model: string): Promise<unknown> {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(55_000),
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: `<text>\n${text}\n</text>` },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'extraction',
          strict: true,
          schema: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: REQUIRED, properties: ITEM_PROPS } } } },
        },
      },
    }),
  });
  if (response.status === 401) throw new HttpError(401, 'invalid_ai_key', 'ChatGPT (OpenAI) odmítlo klíč.');
  if (response.status === 404 || response.status === 400) {
    const body = await response.text();
    if (/model/i.test(body) && /(not exist|not found|does not have access|unsupported)/i.test(body)) throw new HttpError(404, 'ai_model_missing', 'Model není dostupný.');
    throw new HttpError(400, 'ai_bad_request', 'ChatGPT požadavek odmítlo.');
  }
  if (response.status === 429) throw new HttpError(429, 'ai_rate_limited', 'ChatGPT je teď přetížené nebo je vyčerpaný kredit.');
  if (!response.ok) throw new HttpError(502, 'ai_api_error', `Chyba ChatGPT (HTTP ${response.status}).`);
  const data = (await response.json()) as { choices?: { message?: { content?: string; refusal?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new HttpError(422, 'ai_refused', 'AI tento text nezpracovalo.');
  return JSON.parse(content);
}

/** Gemini má zjednodušené schéma (OpenAPI): nullable místo typu null. */
function geminiSchema() {
  const props: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(ITEM_PROPS)) {
    const v = raw as { type: string | readonly string[]; enum?: readonly (string | null)[] };
    const types: string[] = typeof v.type === 'string' ? [v.type] : [...v.type];
    const type = types.find((t) => t !== 'null')!.toUpperCase();
    const out: Record<string, unknown> = { type, nullable: types.includes('null') };
    if (v.enum) out.enum = v.enum.filter((x) => x !== null);
    props[k] = out;
  }
  return { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: props, required: REQUIRED } } }, required: ['items'] };
}

/**
 * Gemini: nejnovější model s bezplatnou úrovní; když je přetížený, vyčerpaný
 * nebo ho Google ukončí, zkusí se další. Správce může model určit v GEMINI_MODEL.
 */
const GEMINI_MODELS = [...new Set([process.env.GEMINI_MODEL?.trim(), 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'].filter((m): m is string => Boolean(m && /^[\w.-]{3,60}$/.test(m))))];

async function callGemini(key: string, system: string, text: string): Promise<unknown> {
  let lastStatus = 0;
  for (const model of GEMINI_MODELS) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(55_000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: `<text>\n${text}\n</text>` }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: geminiSchema() },
      }),
    });
    lastStatus = response.status;
    if (response.status === 400 || response.status === 403) {
      const body = await response.text();
      if (/API key|API_KEY|PERMISSION_DENIED/i.test(body)) throw new HttpError(401, 'invalid_ai_key', 'Gemini odmítlo klíč.');
      if (/not found|not supported|deprecated/i.test(body)) continue; // model už není k dispozici → další
      throw new HttpError(400, 'ai_bad_request', 'Gemini požadavek odmítlo.');
    }
    // Model neexistuje, je přetížený nebo je vyčerpaná kvóta → zkusit další model.
    if (response.status === 404 || response.status === 429 || response.status >= 500) continue;
    if (!response.ok) throw new HttpError(502, 'ai_api_error', `Chyba Gemini (HTTP ${response.status}).`);
    const data = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const content = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('');
    if (!content) throw new HttpError(422, 'ai_refused', 'AI tento text nezpracovalo.');
    return JSON.parse(content);
  }
  if (lastStatus === 429) throw new HttpError(429, 'ai_rate_limited', 'Bezplatná AI je teď vytížená nebo je vyčerpaný denní limit. Zkuste to později.');
  throw new HttpError(502, 'ai_api_error', `Gemini teď neodpovídá (HTTP ${lastStatus}).`);
}

/**
 * OVHcloud AI Endpoints: OpenAI-kompatibilní rozhraní, bez klíče zdarma
 * (2 dotazy za minutu na model a adresu), servery ve Francii, data se neukládají.
 * Když je model vytížený (429) nebo nedostupný, zkusí se další.
 */
const OVH_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions';
const OVH_MODELS = [...new Set([process.env.FREE_AI_MODEL?.trim(), 'Meta-Llama-3_3-70B-Instruct', 'Mistral-Small-3.2-24B-Instruct-2506', 'Qwen3.6-27B'].filter((m): m is string => Boolean(m && /^[\w.-]{3,80}$/.test(m))))];

async function callOvh(system: string, text: string): Promise<unknown> {
  let lastStatus = 0;
  const started = Date.now();
  for (const model of OVH_MODELS) {
    // Vercel funkce má limit 60 s – na další model zbývá čas jen chvíli po začátku.
    const left = 56_000 - (Date.now() - started);
    if (left < 8_000) break;
    let response: Response;
    try {
      response = await fetch(OVH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(left),
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 6000,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `<text>\n${text}\n</text>` },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'extraction',
              strict: true,
              schema: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: REQUIRED, properties: ITEM_PROPS } } } },
            },
          },
        }),
      });
    } catch {
      lastStatus = 504;
      continue;
    }
    lastStatus = response.status;
    if (response.status === 429 || response.status === 404 || response.status >= 500) continue;
    if (!response.ok) throw new HttpError(502, 'ai_api_error', `Bezplatná AI požadavek odmítla (HTTP ${response.status}).`);
    const data = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (!content) continue;
    if (choice?.finish_reason === 'length') throw new HttpError(422, 'ai_truncated', 'Text je na bezplatnou AI moc dlouhý – vložte jen část s termíny.');
    return JSON.parse(content);
  }
  if (lastStatus === 429) throw new HttpError(429, 'ai_rate_limited', 'Bezplatná AI je teď vytížená. Zkuste to za minutu – mezitím platí výsledek bez AI.');
  throw new HttpError(502, 'ai_api_error', 'Bezplatná AI teď neodpovídá. Výsledek bez AI zůstává.');
}

async function callClaude(key: string, system: string, text: string): Promise<{ items: AiExtractionResult['items']; model: string }> {
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 55_000 });
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(ExtractionResult) },
    system,
    messages: [{ role: 'user', content: `<text>\n${text}\n</text>` }],
  });
  if (response.stop_reason === 'refusal') throw new HttpError(422, 'ai_refused', 'AI tento text nezpracovalo. Použij výsledek lokálního parseru.');
  if (response.stop_reason === 'max_tokens') throw new HttpError(422, 'ai_truncated', 'Výstup AI byl příliš dlouhý – zkuste vložit kratší část textu.');
  if (!response.parsed_output) throw new HttpError(502, 'ai_unparseable', 'AI vrátilo nečitelnou odpověď.');
  return { items: response.parsed_output.items, model: response.model };
}

export async function handleAiParse(request: Request): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed(['POST']);
  try {
    assertSameOrigin(request);
    const resolved = resolveKey(request);
    if (!resolved) {
      throw new HttpError(401, 'missing_ai_key', 'AI není nastavená – vložte vlastní klíč (Claude, ChatGPT nebo Gemini). Lokální parser funguje i bez něj.');
    }
    if (resolved.shared) {
      // Sdílená AI: klíč správce jen pro přihlášené (když jsou účty zapnuté), bezplatná AI i bez účtu.
      // Vždy s hodinovým limitem, ať ji nikdo nezneužije na úkor ostatních.
      const user = accountConfig() ? await verifyUser(request).catch(() => null) : null;
      if (resolved.provider !== 'ovh' && accountConfig() && !user) throw new HttpError(401, 'login_required', 'AI zdarma je pro přihlášené – přihlaste se ke svému účtu.');
      const who = user?.id ?? clientIp(request);
      const limit = user ? 40 : resolved.provider === 'ovh' ? 15 : 10;
      if (!allow(who, limit)) throw new HttpError(429, 'ai_rate_limited', 'Na tuto hodinu je limit AI vyčerpaný. Zkuste to později.');
    }
    const body = await readJsonBody<AiParseBody>(request, 120_000);
    if (typeof body.text !== 'string' || body.text.trim().length < 5) {
      throw new HttpError(400, 'missing_text', 'Vložte text harmonogramu nebo sylabu.');
    }
    if (body.text.length > MAX_TEXT_CHARS) {
      throw new HttpError(413, 'text_too_long', `Text je příliš dlouhý (max. ${MAX_TEXT_CHARS} znaků) – vložte jen část s termíny.`);
    }
    const mode = body.mode === 'syllabus' ? 'syllabus' : 'harmonogram';
    const ayStart = Number.isInteger(body.academicYearStart) ? Number(body.academicYearStart) : new Date().getFullYear();
    const today = typeof body.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : new Date().toISOString().slice(0, 10);
    const system = systemPrompt(mode, ayStart, today);

    if (resolved.provider === 'anthropic') {
      const out = await callClaude(resolved.key, system, body.text);
      return json({ ...out, provider: 'anthropic' });
    }
    const raw = resolved.provider === 'ovh' ? await callOvh(system, body.text) : resolved.provider === 'openai' ? await callOpenAi(resolved.key, system, body.text) : await callGemini(resolved.key, system, body.text);
    const parsed = ExtractionResult.safeParse(raw);
    if (!parsed.success) throw new HttpError(502, 'ai_unparseable', 'AI vrátilo odpověď v nečekaném tvaru.');
    return json({ items: parsed.data.items, provider: resolved.provider });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      return json({ error: 'invalid_ai_key', message: 'Claude (Anthropic) odmítl klíč.' }, 401);
    }
    if (error instanceof Anthropic.RateLimitError) {
      return json({ error: 'ai_rate_limited', message: 'AI je teď přetížené nebo je vyčerpaný limit. Zkuste to později.' }, 429);
    }
    if (error instanceof Anthropic.BadRequestError) {
      return json({ error: 'ai_bad_request', message: `Požadavek na AI byl odmítnut: ${error.message}` }, 400);
    }
    if (error instanceof Anthropic.APIError) {
      return json({ error: 'ai_api_error', message: `Chyba AI služby (${error.status ?? 'síť'}).` }, 502);
    }
    if (error instanceof SyntaxError) {
      return json({ error: 'ai_unparseable', message: 'AI vrátilo nečitelnou odpověď.' }, 502);
    }
    return errorResponse(error);
  }
}
