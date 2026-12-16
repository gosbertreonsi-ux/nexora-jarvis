export type AskModel = (question: string) => Promise<string>;

// Fixed loopback endpoint and local model. No cloud API, tools, or command execution.
const URL = 'http://127.0.0.1:11434/api/generate';
const MODEL = 'qwen2.5:3b';

export async function askOllama(question: string, fetcher: typeof fetch = fetch): Promise<string> {
  if (!question.trim() || question.length > 1000) throw new Error('Invalid question');
  const response = await fetcher(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model: MODEL,
      prompt: question,
      system: 'You are Nexora JARVIS, a local conversational assistant. Answer concisely. You have no ability to execute commands, access files, or change the computer. Do not claim to have performed actions.',
      stream: false,
      options: { num_predict: 256, num_ctx: 2048 },
      keep_alive: '2m'
    }),
  });
  if (!response.ok) throw new Error('Local Ollama failed');
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('response' in data) || typeof data.response !== 'string' || !data.response.trim()) {
    throw new Error('Invalid Ollama response');
  }
  return data.response.trim().slice(0, 4000);
}
