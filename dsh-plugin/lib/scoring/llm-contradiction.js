const PROMPT = `You are a precise fact-checker. Given an EXISTING claim and a NEW claim about the same subject, determine if they CONTRADICT each other.

Rules:
- "contradict" = the new claim explicitly negates or invalidates the existing claim (the old value is now wrong, dead, removed, replaced with explicit mention of the change)
- "update" = the new claim supersedes the existing one (version upgrade, migration, newer value — the old value was correct at the time but is now outdated)
- "neutral" = the claims are about different aspects or coexist (different ports for different purposes, different tools for different tasks)

Respond in EXACTLY this JSON format: {"verdict": "contradict" | "update" | "neutral", "confidence": 0.0-1.0, "reason": "one sentence"}`;
export async function checkContradiction(existing, newClaim, cfg) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 10_000);
    try {
        const resp = await fetch(`${cfg.url}/chat/completions`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
            },
            body: JSON.stringify({
                model: cfg.model,
                temperature: 0,
                max_tokens: 120,
                messages: [
                    { role: 'system', content: PROMPT },
                    { role: 'user', content: `EXISTING: ${existing}\nNEW: ${newClaim}` },
                ],
            }),
            signal: controller.signal,
        });
        if (!resp.ok)
            throw new Error(`LLM API ${resp.status}: ${await resp.text()}`);
        const data = (await resp.json());
        const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
        const jsonMatch = raw.match(/\{[^}]+\}/);
        if (jsonMatch === null)
            throw new Error(`unparseable LLM response: ${raw.slice(0, 100)}`);
        const parsed = JSON.parse(jsonMatch[0]);
        return {
            contradicts: parsed.verdict === 'contradict',
            confidence: typeof parsed.confidence === 'number' ? Math.min(1, Math.max(0, parsed.confidence)) : 0.5,
            reason: parsed.reason,
        };
    }
    finally {
        clearTimeout(timer);
    }
}
/** 批量检测(顺序调用,保持 API 礼貌) */
export async function checkContradictions(pairs, cfg) {
    const results = [];
    for (const p of pairs) {
        results.push(await checkContradiction(p.existing, p.newClaim, cfg));
    }
    return results;
}
