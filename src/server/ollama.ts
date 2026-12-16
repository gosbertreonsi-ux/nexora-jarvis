import { boundHistory, type Message } from './memory';
export type AskModel = (question: string, history?: Message[]) => Promise<string>;

const URL = 'http://127.0.0.1:11434/api/chat';
const MODEL = 'qwen2.5:3b';

export async function askOllama(question: string, history: Message[] = [], fetcher: typeof fetch = fetch): Promise<string> {
  if (!question.trim() || question.length > 1000) throw new Error('Invalid question');
  const response = await fetcher(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: 'You are Nexora JARVIS, a local conversational assistant. Answer concisely. You have no ability to execute commands, access files, or change the computer. Do not claim to have performed actions.' },
        ...boundHistory(history),
        { role: 'user', content: question }
      ],
      stream: false,
      options: { num_predict: 256, num_ctx: 4096 },
      keep_alive: '2m'
    }),
  });
  if (!response.ok) throw new Error('Local Ollama failed');
  const data = await response.json() as { message?: { content?: unknown } };
  if (typeof data?.message?.content !== 'string' || !data.message.content.trim()) throw new Error('Invalid Ollama response');
  return data.message.content.trim().slice(0, 4000);
}
