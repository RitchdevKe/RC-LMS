import type { CreditScorecardOutput } from './creditScoringEngine.js';

const model = 'openai/gpt-oss-120b';
const promptVersion = 'credit-explanation-v1';
type Audience = 'officer' | 'borrower';

// The model can select findings. Only local policy results supply text, values and references.
export async function explainCredit(scorecard: CreditScorecardOutput, audience: Audience, limitKes?: number) {
  const factors = scorecard.category_scores.flatMap(category => category.factors);
  const byCode = new Map(factors.map(f => [f.code, f]));
  let selected = [...factors].sort((a, b) =>
    (a.points ?? -1) / a.maxPoints - (b.points ?? -1) / b.maxPoints
  ).slice(0, 3).map(f => f.code);
  let provider = 'Policy summary';
  const key = process.env.GROQ_API_KEY;
  if (key) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model, reasoning_effort: 'low', max_completion_tokens: 700,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Select the three distinct scorecard factor codes most informative to the stated audience. For an officer prioritize risk and important countervailing strengths. For a borrower prioritize missing evidence and actionable weaknesses. Return JSON with only a codes array of three supplied codes. Do not decide credit.' },
            { role: 'user', content: JSON.stringify({ audience, decision: scorecard.decision_status,
              factors: factors.map(({code, label, status, points, maxPoints}) => ({code, label, status, points, maxPoints})) }) },
          ],
        }),
      });
      if (response.ok) {
        const payload = await response.json();
        const { codes } = JSON.parse(payload.choices[0].message.content);
        if (Array.isArray(codes) && codes.length === 3 && new Set(codes).size === 3 && codes.every(code => byCode.has(code))) {
          selected = codes;
          provider = 'Groq';
        }
      }
    } catch {
      // Provider failures must not prevent an assessment from being saved.
    }
  }
  const paragraphs = [audience === 'officer'
    ? 'The recorded policy decision is ' + scorecard.decision_status.toLowerCase().replaceAll('_', ' ') + '.'
    : 'Your assessed borrowing limit is KES ' + (limitKes ?? 0).toLocaleString('en-KE') + '.'];
  if (scorecard.is_provisional) paragraphs.push('This assessment is provisional.');
  if (!scorecard.financial_metrics.reconciled_within_tolerance)
    paragraphs.push('Statement balances could not be reconciled. Supply the opening balance and the running balance for each transaction.');
  if (scorecard.category_scores.find(c => c.category === 4)?.factors.every(f => f.points === null))
    paragraphs.push('Verified bureau findings are missing. A reviewer must record the bureau reference and findings.');
  for (const stop of scorecard.reason_codes.hard_stop_flags) paragraphs.push(stop.replace(/^[A-Z_]+:\s*/, ''));
  for (const code of selected) {
    const f = byCode.get(code)!;
    paragraphs.push(f.label + ': ' + f.thresholdMet + ' [factor ' + code + '].');
  }
  return { provider, model: provider === 'Groq' ? model : null, promptVersion, factorCodes: selected, text: paragraphs.join(' ') };
}
