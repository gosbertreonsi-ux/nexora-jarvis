export type PlanStep = {
  id: number;
  title: string;
  description: string;
  successCriteria: string;
  status: 'pending';
};
export type Plan = { goal: string; status: 'draft'; steps: PlanStep[]; executionEnabled: false };
export type PlanModel = (goal: string) => Promise<unknown>;

function boundedText(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid plan text');
  return value.trim();
}

export function validatePlan(value: unknown, goal: string): Plan {
  if (!value || typeof value !== 'object' || !('steps' in value) || !Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 6) throw new Error('Invalid plan steps');
  const steps = value.steps.map((step: unknown, index: number): PlanStep => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error('Invalid step');
    const s = step as Record<string, unknown>;
    // Only descriptive text survives validation. Never preserve tools, commands or model-supplied execution flags.
    return { id: index + 1, title: boundedText(s.title, 100), description: boundedText(s.description, 400), successCriteria: boundedText(s.successCriteria, 200), status: 'pending' };
  });
  return { goal: boundedText(goal, 1000), status: 'draft', steps, executionEnabled: false };
}

export async function planWithOllama(goal: string, fetcher: typeof fetch = fetch): Promise<unknown> {
  boundedText(goal, 1000);
  const response = await fetcher('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model: 'qwen2.5:3b',
      messages: [
        { role: 'system', content: 'Create a safe, practical, human-reviewable draft plan with 1 to 6 ordered steps. Each step has title, description and successCriteria. Use concise descriptions. Do not claim any step has been completed. Do not provide executable scripts or shell commands. Return only JSON.' },
        { role: 'user', content: goal }
      ],
      format: {
        type: 'object', required: ['steps'], additionalProperties: false,
        properties: { steps: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'object', additionalProperties: false, required: ['title', 'description', 'successCriteria'], properties: { title: { type: 'string', maxLength: 100 }, description: { type: 'string', maxLength: 400 }, successCriteria: { type: 'string', maxLength: 200 } } } } }
      },
      stream: false,
      options: { num_ctx: 4096, num_predict: 768, temperature: 0.2 },
      keep_alive: '2m'
    })
  });
  if (!response.ok) throw new Error('Local planner failed');
  const data = await response.json() as { message?: { content?: unknown } };
  if (typeof data?.message?.content !== 'string' || data.message.content.length > 16000) throw new Error('Invalid planner response');
  return JSON.parse(data.message.content);
}
